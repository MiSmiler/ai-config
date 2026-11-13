import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionCommandContext, ExtensionContext, ExtensionRuntime, ExtensionToolContext, LoadExtensionsResult } from "@earendil-works/pi-coding-agent";

const host = process.env.PI_TEAM_TEST_HOST;
const extensionDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("Pi loader and tools complete a blocking leader-worker round trip", {
  skip: !host && "Set PI_TEAM_TEST_HOST to the installed Pi package directory.",
  timeout: 15000,
}, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-team-extension-test-"));
  const directory = join(root, "agent");
  const extensionCopy = join(root, "extension");
  await mkdir(directory);
  await mkdir(join(extensionCopy, "role-prompts"), { recursive: true });
  await Promise.all(["index.ts", "connection.ts", "role-prompts/leader.md", "role-prompts/worker.md"].map((file) =>
    copyFile(join(extensionDirectory, file), join(extensionCopy, file)),
  ));
  const leaderPromptText = (await readFile(join(extensionCopy, "role-prompts/leader.md"), "utf8")).trim();
  const workerPromptText = (await readFile(join(extensionCopy, "role-prompts/worker.md"), "utf8")).trim();
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = directory;
  t.after(async () => {
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    await rm(root, { recursive: true, force: true });
  });
  const loader = await import(pathToFileURL(join(host!, "dist/core/extensions/loader.js")).href) as {
    discoverAndLoadExtensions(paths: string[], cwd: string, agentDir: string): Promise<LoadExtensionsResult>;
  };

  async function instance(name: string) {
    const loaded = await loader.discoverAndLoadExtensions([extensionCopy], directory, directory);
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.extensions.length, 1);
    const extension = loaded.extensions[0];
    const messages: Array<{ message: Parameters<ExtensionRuntime["sendMessage"]>[0]; options: unknown }> = [];
    const notifications: string[] = [];
    const state = { idle: true, pending: false, active: ["read", "bash"], status: undefined as string | undefined };
    const runtime = loaded.runtime;
    runtime.getActiveTools = () => state.active;
    runtime.setActiveTools = (names) => { state.active = [...names]; };
    runtime.sendMessage = (message, options) => {
      messages.push({ message, options });
      state.idle = false;
    };
    const ctx = {
      hasUI: true,
      mode: "tui",
      cwd: `/projects/${name}`,
      isIdle: () => state.idle,
      hasPendingMessages: () => state.pending,
      sessionManager: {
        getSessionName: () => assert.fail("Team must not read session names for display."),
        getSessionId: () => assert.fail("Team must not read session IDs for display."),
      },
      ui: {
        notify: (text: string) => notifications.push(text),
        setStatus: (_key: string, value: string | undefined) => { state.status = value; },
      },
    } as unknown as ExtensionCommandContext & ExtensionToolContext;
    async function emit(name: string, event: unknown) {
      for (const handler of extension.handlers.get(name) ?? []) {
        await (handler as (event: unknown, ctx: ExtensionContext) => unknown)(event, ctx);
      }
    }
    t.after(() => emit("session_shutdown", { reason: "quit" }));
    async function command(name: string) {
      await extension.commands.get(name)!.handler("", ctx);
    }
    return { extension, messages, notifications, state, ctx, emit, command };
  }

  const leader = await instance("leader");
  let worker = await instance("worker");
  assert.deepEqual(await readdir(directory), []);
  await leader.emit("session_start", { reason: "startup" });
  await worker.emit("session_start", { reason: "startup" });
  assert.deepEqual(leader.state.active, ["read", "bash"]);
  assert.deepEqual(worker.state.active, ["read", "bash"]);
  assert.deepEqual([...leader.extension.commands.keys()].sort(), ["team:disconnect", "team:leader", "team:worker"]);
  assert.deepEqual(await readdir(directory), []);
  leader.state.idle = false;
  await leader.command("team:leader");
  assert.match(leader.notifications.at(-1)!, /become idle/);
  leader.state.idle = true;
  worker.state.pending = true;
  await worker.command("team:worker");
  assert.match(worker.notifications.at(-1)!, /become idle/);
  worker.state.pending = false;

  await leader.command("team:leader");
  assert.match(leader.state.status!, /waiting for worker/);
  assert.deepEqual(leader.state.active, ["read", "bash"]);
  const leaderPrompt = { systemPromptOptions: { sections: {} as Record<string, string> } };
  const workerPrompt = { systemPromptOptions: { sections: {} as Record<string, string> } };
  await leader.emit("before_agent_start", leaderPrompt);
  assert.equal(leaderPrompt.systemPromptOptions.sections.team, undefined);
  await leader.command("team:worker");
  assert.match(leader.notifications.at(-1)!, /Already waiting/);
  leader.state.idle = false;
  await worker.command("team:worker");
  assert.match(worker.notifications.at(-1)!, /leader is busy/);
  assert.match(leader.state.status!, /waiting for worker/);
  leader.state.idle = true;
  await worker.command("team:worker");
  assert.deepEqual(leader.state.active, ["read", "bash", "team_dispatch"]);
  assert.deepEqual(worker.state.active, ["read", "bash", "team_report"]);
  assert.equal(leader.state.status, "team: leader");
  assert.equal(worker.state.status, "team: worker");
  assert.equal(leader.notifications.at(-1), "Team connected as leader.");
  assert.equal(worker.notifications.at(-1), "Team connected as worker.");

  await worker.command("team:leader");
  assert.equal(worker.notifications.at(-1), "Already connected as worker. Use /team:disconnect before switching roles.");
  await leader.command("team:worker");
  assert.equal(leader.notifications.at(-1), "Already connected as leader. Use /team:disconnect before switching roles.");
  await leader.emit("before_agent_start", leaderPrompt);
  await worker.emit("before_agent_start", workerPrompt);
  assert.equal(leaderPrompt.systemPromptOptions.sections.team, leaderPromptText);
  assert.equal(workerPrompt.systemPromptOptions.sections.team, workerPromptText);

  let finished = false;
  const dispatch = leader.extension.tools.get("team_dispatch")!.definition;
  const report = worker.extension.tools.get("team_report")!.definition;
  const waiting = dispatch.execute("dispatch-test", { task: "Find the authentication entry point." }, undefined, undefined, leader.ctx).then((result) => {
    finished = true;
    return result;
  });
  for (let attempt = 0; worker.messages.length === 0 && attempt < 200; attempt++) await delay(5);
  assert.equal(finished, false);
  assert.equal(worker.messages.length, 1);
  assert.equal(worker.messages[0].message.customType, "team-task");
  assert.equal(worker.messages[0].message.content, "Task from leader (cwd: /projects/leader):\n\nFind the authentication entry point.");
  assert.deepEqual(worker.messages[0].options, { triggerTurn: true });
  assert.equal(leader.messages.length, 0);
  const reported = await report.execute("report-test", { report: "Authentication starts in auth.ts." }, undefined, undefined, worker.ctx);
  assert.equal(reported.terminate, true);
  await delay(20);
  assert.equal(finished, false);
  worker.state.idle = true;
  await worker.emit("agent_settled", { aborted: false });
  const result = await waiting;
  assert.deepEqual(result.content, [{ type: "text", text: "Authentication starts in auth.ts." }]);
  assert.equal(leader.messages.length, 0);

  const disconnected = assert.rejects(dispatch.execute("disconnect-test", { task: "Keep exploring." }, undefined, undefined, leader.ctx), /disconnected/);
  for (let attempt = 0; worker.messages.length < 2 && attempt < 200; attempt++) await delay(5);
  assert.equal(worker.messages.length, 2);
  assert.equal(worker.state.idle, false);
  await worker.command("team:disconnect");
  await disconnected;
  assert.equal(worker.state.idle, false);
  for (let attempt = 0; leader.state.active.includes("team_dispatch") && attempt < 200; attempt++) await delay(5);
  assert.deepEqual(leader.state.active, ["read", "bash"]);
  assert.deepEqual(worker.state.active, ["read", "bash"]);
  assert.equal(leader.state.status, undefined);
  assert.equal(worker.state.status, undefined);
  await leader.emit("before_agent_start", leaderPrompt);
  assert.equal(leaderPrompt.systemPromptOptions.sections.team, undefined);
  worker.state.idle = true;
  await worker.command("team:worker");
  assert.match(worker.notifications.at(-1)!, /ECONNREFUSED/);

  await leader.command("team:leader");
  await leader.command("team:disconnect");
  assert.equal(leader.state.status, undefined);
  await leader.command("team:disconnect");
  assert.match(leader.notifications.at(-1)!, /not connected or waiting/);

  await leader.command("team:leader");
  await worker.command("team:worker");
  const updatedWorkerPrompt = `${workerPromptText}\n\nUpdated worker prompt.`;
  await writeFile(join(extensionCopy, "role-prompts/worker.md"), updatedWorkerPrompt, "utf8");
  await worker.emit("before_agent_start", workerPrompt);
  assert.equal(workerPrompt.systemPromptOptions.sections.team, workerPromptText);
  await worker.emit("session_shutdown", { reason: "reload" });
  for (let attempt = 0; leader.state.active.includes("team_dispatch") && attempt < 200; attempt++) await delay(5);
  assert.deepEqual(leader.state.active, ["read", "bash"]);
  assert.equal(leader.state.status, undefined);
  worker = await instance("worker");
  await worker.emit("session_start", { reason: "reload" });
  await worker.command("team:worker");
  assert.match(worker.notifications.at(-1)!, /ECONNREFUSED/);
  await leader.command("team:leader");
  await worker.command("team:worker");
  assert.deepEqual(worker.state.active, ["read", "bash", "team_report"]);
  await worker.emit("before_agent_start", workerPrompt);
  assert.equal(workerPrompt.systemPromptOptions.sections.team, updatedWorkerPrompt);
  await leader.emit("session_shutdown", { reason: "quit" });
  await worker.emit("session_shutdown", { reason: "quit" });
  assert.deepEqual(await readdir(directory), []);
});

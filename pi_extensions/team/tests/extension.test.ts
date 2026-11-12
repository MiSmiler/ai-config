import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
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
  const directory = await mkdtemp(join(tmpdir(), "pi-team-extension-test-"));
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = directory;
  t.after(async () => {
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    await rm(directory, { recursive: true, force: true });
  });
  const loader = await import(pathToFileURL(join(host!, "dist/core/extensions/loader.js")).href) as {
    discoverAndLoadExtensions(paths: string[], cwd: string, agentDir: string): Promise<LoadExtensionsResult>;
  };

  async function instance(name: string) {
    const loaded = await loader.discoverAndLoadExtensions([extensionDirectory], directory, directory);
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.extensions.length, 1);
    const extension = loaded.extensions[0];
    const messages: Array<{ message: Parameters<ExtensionRuntime["sendMessage"]>[0]; options: unknown }> = [];
    const notifications: string[] = [];
    const state = { idle: true, selectCount: 0, active: ["read", "bash"], status: undefined as string | undefined };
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
      hasPendingMessages: () => false,
      sessionManager: {
        getSessionName: () => name,
        getSessionId: () => name,
      },
      ui: {
        notify: (text: string) => notifications.push(text),
        setStatus: (_key: string, value: string | undefined) => { state.status = value; },
        select: async (_title: string, labels: string[]) => {
          state.selectCount++;
          return labels[0];
        },
      },
    } as unknown as ExtensionCommandContext & ExtensionToolContext;
    async function emit(name: string, event: unknown) {
      for (const handler of extension.handlers.get(name) ?? []) {
        await (handler as (event: unknown, ctx: ExtensionContext) => unknown)(event, ctx);
      }
    }
    t.after(() => emit("session_shutdown", { reason: "quit" }));
    return { extension, messages, notifications, state, ctx, emit };
  }

  const leader = await instance("leader");
  const worker = await instance("worker");
  assert.deepEqual(await readdir(directory), []);
  await leader.emit("session_start", { reason: "startup" });
  await worker.emit("session_start", { reason: "startup" });
  assert.deepEqual(leader.state.active, ["read", "bash"]);
  assert.deepEqual(worker.state.active, ["read", "bash"]);
  await leader.extension.commands.get("team")!.handler("", leader.ctx);
  assert.deepEqual(leader.state.active, ["read", "bash", "team_dispatch"]);
  assert.deepEqual(worker.state.active, ["read", "bash", "team_report"]);
  assert.match(leader.state.status!, /leader -> worker/);
  assert.match(worker.state.status!, /worker -> leader/);

  await worker.extension.commands.get("team")!.handler("", worker.ctx);
  assert.equal(worker.state.selectCount, 0);
  assert.match(worker.notifications.at(-1)!, /Already connected as worker/);
  const leaderPrompt = { systemPromptOptions: { sections: {} as Record<string, string> } };
  const workerPrompt = { systemPromptOptions: { sections: {} as Record<string, string> } };
  await leader.emit("before_agent_start", leaderPrompt);
  await worker.emit("before_agent_start", workerPrompt);
  assert.match(leaderPrompt.systemPromptOptions.sections.team, /team_dispatch/);
  assert.match(workerPrompt.systemPromptOptions.sections.team, /team_report/);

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
  assert.match(String(worker.messages[0].message.content), /Find the authentication entry point/);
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

  await worker.emit("session_shutdown", { reason: "reload" });
  for (let attempt = 0; leader.state.active.includes("team_dispatch") && attempt < 200; attempt++) await delay(5);
  assert.deepEqual(leader.state.active, ["read", "bash"]);
  await leader.emit("before_agent_start", leaderPrompt);
  assert.equal(leaderPrompt.systemPromptOptions.sections.team, undefined);
  await leader.emit("session_shutdown", { reason: "quit" });
  assert.deepEqual(await readdir(join(directory, "team")), []);
});

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AssistantMessage, Model, ToolCall } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { TeamConnection } from "../connection.ts";

const host = process.env.PI_TEAM_TEST_HOST;
const extensionDirectory = resolve(dirname(fileURLToPath(import.meta.url)), "..");
type Script = (request: number, signal?: AbortSignal) => AssistantMessage | Promise<AssistantMessage>;

async function eventually(predicate: () => boolean) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail("Expected runtime condition was not reached.");
}

const model: Model<"openai-completions"> = {
  id: "test-model",
  name: "Test model",
  api: "openai-completions",
  provider: "unknown",
  baseUrl: "http://127.0.0.1:1",
  reasoning: false,
  input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128000,
  maxTokens: 4096,
};

function response(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "toolUse", errorMessage?: string): AssistantMessage {
  return {
    role: "assistant", content, stopReason, errorMessage,
    api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
    usage: {
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function reportCall(id: string, report = "Worker report."): ToolCall {
  return { type: "toolCall", id, name: "team_report", arguments: { report } };
}

test("team follows real AgentSession lifecycle and tool-batch semantics", {
  skip: !host && "Set PI_TEAM_TEST_HOST to the installed Pi package directory.",
  timeout: 60000,
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-team-runtime-test-"));
  const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = directory;
  t.after(async () => {
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    await rm(directory, { recursive: true, force: true });
  });
  const sdk = await import(pathToFileURL(join(host!, "dist/index.js")).href) as typeof import("@earendil-works/pi-coding-agent");
  const ai = await import(pathToFileURL(join(host!, "node_modules/@earendil-works/pi-ai/dist/index.js")).href) as typeof import("@earendil-works/pi-ai");

  async function fixture(t: TestContext, script?: Script, retry = false) {
    const settingsManager = sdk.SettingsManager.inMemory({
      compaction: { enabled: false },
      retry: { enabled: retry, maxRetries: 1, baseDelayMs: 1 },
      cacheWarming: "off",
    });
    const modelRuntime = await sdk.ModelRuntime.create({
      authPath: join(directory, "auth.json"), modelsPath: null,
      modelsStorePath: join(directory, "models-cache.json"), refreshOnCreate: false, allowModelNetwork: false,
    });
    const resourceLoader = new sdk.DefaultResourceLoader({
      cwd: directory, agentDir: directory, settingsManager,
      additionalExtensionPaths: [extensionDirectory],
      noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    assert(resourceLoader.getExtensions().extensions.some((extension) => extension.commands.has("team:worker")),
      "Expected the team directory to load as an extension.");
    const { session } = await sdk.createAgentSession({
      cwd: directory, agentDir: directory, model, thinkingLevel: "off", modelRuntime, settingsManager,
      sessionManager: sdk.SessionManager.inMemory(directory), resourceLoader,
      tools: ["read", "team_report"],
    });
    const events: AgentSessionEvent[] = [];
    const extensionErrors: string[] = [];
    const state = { requests: 0, script };
    if (script) {
      session.agent.streamFunction = async (_model, _context, options) => {
        state.requests++;
        const message = await state.script!(state.requests, options?.signal);
        const stream = ai.createAssistantMessageEventStream();
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          stream.push({ type: "error", reason: message.stopReason, error: message });
        } else {
          stream.push({ type: "start", partial: message });
          assert.notEqual(message.stopReason, "pending");
          stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
        }
        stream.end();
        return stream;
      };
    }
    session.subscribe((event) => events.push(event));
    const leader = new TeamConnection({
      getInfo: () => ({ cwd: directory, idle: true }),
      onTask: () => assert.fail("The leader cannot receive worker tasks."),
      onChange: () => {},
    });
    t.after(async () => {
      await session.abort();
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
      await leader.close();
      await modelRuntime.settleCredentialWrites();
    });
    await session.bindExtensions({ mode: "json", onError: (error) => extensionErrors.push(error.error) });
    assert(!session.getActiveToolNames().includes("team_report"));
    await leader.startLeader();
    await session.prompt("/team:worker");
    assert.equal(leader.role, "leader");
    assert(session.getActiveToolNames().includes("team_report"));
    return { leader, session, events, extensionErrors, state };
  }

  await t.test("unknown provider fails the waiting dispatch instead of leaving it pending", { timeout: 5000 }, async (t) => {
    const { leader, session, extensionErrors } = await fixture(t);
    await assert.rejects(leader.dispatch("Explore."), /Worker execution failed:.*Unknown provider/i);
    assert.equal(session.isIdle, true);
    const message = session.messages.findLast((message) => message.role === "assistant");
    assert.equal(message?.role === "assistant" && message.stopReason, "error");
    assert.deepEqual(extensionErrors, []);
  });

  await t.test("a final provider error clears the task and the connection can accept new work", { timeout: 5000 }, async (t) => {
    const { leader, session, state } = await fixture(t, () => response([], "error", "Provider unavailable."));
    await assert.rejects(leader.dispatch("Explore."), /Provider unavailable/);
    assert.equal(session.isIdle, true);
    state.script = () => response([reportCall("recovered", "Recovered report.")]);
    assert.equal(await leader.dispatch("Try a new task."), "Recovered report.");
    assert.equal(session.isIdle, true);
  });

  await t.test("worker cancellation rejects the leader's waiting dispatch", { timeout: 5000 }, async (t) => {
    const { leader, session, state } = await fixture(t, (_request, signal) => new Promise((resolve) => {
      const abort = () => resolve(response([], "aborted", "Request cancelled."));
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    }));
    const rejected = assert.rejects(leader.dispatch("Explore."), /Worker execution was cancelled/);
    await eventually(() => state.requests === 1);
    await session.abort();
    await rejected;
    assert.equal(session.isIdle, true);
    assert.equal(leader.role, "leader");
    assert(session.getActiveToolNames().includes("team_report"));
    state.script = () => response([reportCall("after-cancellation", "New task completed.")]);
    assert.equal(await leader.dispatch("Try a new task."), "New task completed.");
  });

  await t.test("a retryable error does not fail the task before Pi recovers", { timeout: 5000 }, async (t) => {
    const { leader, session, state, events } = await fixture(t, (request) => request === 1
      ? response([], "error", "429 rate limit exceeded")
      : response([reportCall("after-retry", "Recovered after retry.")]), true);
    assert.equal(await leader.dispatch("Explore."), "Recovered after retry.");
    assert.equal(state.requests, 2);
    assert.equal(events.filter((event) => event.type === "agent_settled").length, 1);
    assert(events.some((event) => event.type === "auto_retry_start"));
    assert.equal(session.isIdle, true);
  });

  await t.test("a normal reply without team_report is not treated as a successful report", { timeout: 5000 }, async (t) => {
    const { leader, session, state } = await fixture(t, () => response([{ type: "text", text: "Ordinary assistant reply." }], "stop"));
    const controller = new AbortController();
    let finished = false;
    const waiting = leader.dispatch("Explore.", controller.signal).finally(() => { finished = true; });
    const rejected = assert.rejects(waiting, /cancelled/);
    await eventually(() => state.requests === 1 && session.isIdle);
    assert.equal(finished, false);
    controller.abort();
    await rejected;
  });

  await t.test("cancelling after a report was prepared discards it instead of delivering success", { timeout: 5000 }, async (t) => {
    const ended = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    const { leader, session } = await fixture(t, () => response([reportCall("prepared-report", "Must not be delivered.")]));
    session.agent.subscribe(async (event) => {
      if (event.type === "agent_end") {
        ended.resolve();
        await release.promise;
      }
    });
    const rejected = assert.rejects(leader.dispatch("Explore."), /Worker execution was cancelled/);
    await ended.promise;
    const aborted = session.abort();
    release.resolve();
    await aborted;
    await rejected;
    assert.equal(session.isIdle, true);
  });

  await t.test("a standalone report waits for settlement, stops generation, and permits immediate redispatch", { timeout: 5000 }, async (t) => {
    const ended = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    const { leader, session, state } = await fixture(t, (request) => response([reportCall(`report-${request}`)]));
    session.agent.subscribe(async (event) => {
      if (event.type === "agent_end" && state.requests === 1) {
        ended.resolve();
        await release.promise;
      }
    });
    let finished = false;
    const waiting = leader.dispatch("Explore.").then((report) => { finished = true; return report; });
    await ended.promise;
    await delay(20);
    assert.equal(finished, false);
    assert.equal(session.isIdle, false);
    assert.equal(state.requests, 1);
    release.resolve();
    assert.equal(await waiting, "Worker report.");
    assert.equal(session.isIdle, true);
    assert.equal(await leader.dispatch("Explore again."), "Worker report.");
    assert.equal(session.isIdle, true);
    assert.equal(state.requests, 2);
  });

  for (const mode of ["parallel", "sequential"] as const) {
    for (const reportFirst of [false, true]) {
      await t.test(`mixed report batch is blocked (${mode}, report ${reportFirst ? "first" : "last"})`, { timeout: 5000 }, async (t) => {
        const sample = join(directory, "sample.txt");
        await writeFile(sample, "Sample file for the real read tool.\n");
        const read: ToolCall = { type: "toolCall", id: "read-test", name: "read", arguments: { path: sample } };
        const mixed = reportCall("mixed-report", "This report must be blocked.");
        let finished = false;
        const { leader, session, state, extensionErrors } = await fixture(t, (request) => {
          if (request === 1) return response(reportFirst ? [mixed, read] : [read, mixed]);
          assert.equal(finished, false);
          assert.equal(request, 2, "A standalone team_report must not trigger another model request.");
          return response([reportCall("standalone-report", "Final report.")]);
        });
        session.agent.toolExecution = mode;
        const result = await leader.dispatch("Read the sample, then report.").then((report) => { finished = true; return report; });
        assert.equal(result, "Final report.");
        assert.equal(state.requests, 2);
        const blocked = session.messages.find((message) => message.role === "toolResult" && message.toolCallId === "mixed-report");
        assert(blocked?.role === "toolResult" && blocked.isError);
        assert.match(JSON.stringify(blocked), /Call team_report alone/);
        const readResult = session.messages.find((message) => message.role === "toolResult" && message.toolCallId === "read-test");
        assert(readResult?.role === "toolResult" && !readResult.isError);
        assert.equal(session.isIdle, true);
        assert.deepEqual(extensionErrors, []);
      });
    }
  }
});

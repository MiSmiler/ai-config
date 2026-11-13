import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AssistantMessage, Model, ToolCall } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { TaskCancelledError, TeamConnection } from "../connection.ts";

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

function dispatchCall(id: string): ToolCall {
  return { type: "toolCall", id, name: "team_dispatch", arguments: { task: "Explore." } };
}

function waitForCancellation(signal?: AbortSignal): Promise<AssistantMessage> {
  return new Promise((resolve) => {
    const abort = () => resolve(response([], "aborted", "Request cancelled."));
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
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

  async function instance(t: TestContext, script?: Script, retry = false) {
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
      tools: ["read", "team_dispatch", "team_report"],
    });
    const events: AgentSessionEvent[] = [];
    const extensionErrors: string[] = [];
    const state = { requests: 0, script };
    if (script) {
      session.agent.streamFunction = async (_model, _context, options) => {
        options?.signal?.throwIfAborted();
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
    t.after(async () => {
      await session.abort();
      await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      session.dispose();
      await modelRuntime.settleCredentialWrites();
    });
    await session.bindExtensions({ mode: "json", onError: (error) => extensionErrors.push(error.error) });
    assert(!session.getActiveToolNames().includes("team_report"));
    return { session, events, extensionErrors, state };
  }

  async function fixture(t: TestContext, script?: Script, retry = false) {
    const worker = await instance(t, script, retry);
    const leader = new TeamConnection({
      getInfo: () => ({ cwd: directory, idle: true }),
      onTask: () => assert.fail("The leader cannot receive worker tasks."),
      onCancel: () => {},
      onChange: () => {},
    });
    t.after(() => leader.close());
    await leader.startLeader();
    await worker.session.prompt("/team:worker");
    assert.equal(leader.role, "leader");
    assert(worker.session.getActiveToolNames().includes("team_report"));
    return { leader, ...worker };
  }

  async function pair(t: TestContext, leaderScript: Script, workerScript: Script) {
    const leader = await instance(t, leaderScript);
    const worker = await instance(t, workerScript);
    await leader.session.prompt("/team:leader");
    await worker.session.prompt("/team:worker");
    assert(leader.session.getActiveToolNames().includes("team_dispatch"));
    assert(worker.session.getActiveToolNames().includes("team_report"));
    return { leader, worker };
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
    const rejected = assert.rejects(leader.dispatch("Explore."), TaskCancelledError);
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
    const rejected = assert.rejects(leader.dispatch("Explore."), TaskCancelledError);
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

  for (const side of ["leader", "worker", "both"] as const) {
    await t.test(`cancellation from ${side} stops both real sessions and allows a manually started task`, { timeout: 8000 }, async (t) => {
      const { leader, worker } = await pair(t,
        () => response([dispatchCall("cancelled-dispatch")]),
        (_request, signal) => waitForCancellation(signal),
      );
      const running = leader.session.sendCustomMessage({ customType: "test-task", content: "Delegate work.", display: false }, { triggerTurn: true });
      await eventually(() => worker.state.requests === 1);
      if (side === "both") await Promise.all([leader.session.abort(), worker.session.abort()]);
      else await (side === "leader" ? leader : worker).session.abort();
      await Promise.all([running, leader.session.waitForIdle(), worker.session.waitForIdle()]);
      for (const instance of [leader, worker]) {
        assert.equal(instance.session.isIdle, true);
        assert.equal(instance.state.requests, 1);
        assert(instance.events.some((event) => event.type === "agent_settled" && event.aborted));
        assert.deepEqual(instance.extensionErrors, []);
      }
      assert(leader.session.getActiveToolNames().includes("team_dispatch"));
      assert(worker.session.getActiveToolNames().includes("team_report"));
      const cancelled = leader.session.messages.find((message) => message.role === "toolResult" && message.toolCallId === "cancelled-dispatch");
      assert(cancelled?.role === "toolResult" && cancelled.isError);
      assert.match(JSON.stringify(cancelled), /cancelled/);

      leader.state.script = (request) => request === 2
        ? response([dispatchCall("resumed-dispatch")])
        : response([{ type: "text", text: "Continued after the new report." }], "stop");
      worker.state.script = () => response([reportCall("resumed-report", "New task completed.")]);
      await leader.session.sendCustomMessage({ customType: "test-task", content: "Start a new task.", display: false }, { triggerTurn: true });
      const resumed = leader.session.messages.find((message) => message.role === "toolResult" && message.toolCallId === "resumed-dispatch");
      assert(resumed?.role === "toolResult" && !resumed.isError);
      assert.match(JSON.stringify(resumed), /New task completed/);
      assert.equal(leader.state.requests, 3);
      assert.equal(worker.state.requests, 2);
      assert.equal(leader.session.isIdle, true);
      assert.equal(worker.session.isIdle, true);
    });
  }

  await t.test("leader cancellation discards a prepared report before worker settlement", { timeout: 8000 }, async (t) => {
    const ended = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    t.after(() => release.resolve());
    const { leader, worker } = await pair(t,
      () => response([dispatchCall("prepared-dispatch")]),
      () => response([reportCall("prepared-report", "Must not be delivered.")]),
    );
    worker.session.agent.subscribe(async (event) => {
      if (event.type !== "agent_end") return;
      ended.resolve();
      await release.promise;
    });
    const running = leader.session.sendCustomMessage({ customType: "test-task", content: "Delegate work.", display: false }, { triggerTurn: true });
    await ended.promise;
    const cancelling = leader.session.abort();
    await eventually(() => worker.session.agent.signal?.aborted === true);
    release.resolve();
    await Promise.all([cancelling, running, worker.session.waitForIdle()]);
    const result = leader.session.messages.find((message) => message.role === "toolResult" && message.toolCallId === "prepared-dispatch");
    assert(result?.role === "toolResult" && result.isError);
    assert.doesNotMatch(JSON.stringify(result), /Must not be delivered/);
    assert.equal(leader.state.requests, 1);
    assert.equal(worker.state.requests, 1);
    assert(leader.session.getActiveToolNames().includes("team_dispatch"));
    assert(worker.session.getActiveToolNames().includes("team_report"));
  });

  await t.test("ordinary worker failures let the real leader continue", { timeout: 8000 }, async (t) => {
    const { leader, worker } = await pair(t,
      (request) => request === 1
        ? response([dispatchCall("failed-dispatch")])
        : response([{ type: "text", text: "The worker failed; I can handle the error." }], "stop"),
      () => response([], "error", "Operation cancelled by the provider."),
    );
    await leader.session.sendCustomMessage({ customType: "test-task", content: "Delegate work.", display: false }, { triggerTurn: true });
    assert.equal(leader.state.requests, 2);
    assert.equal(worker.state.requests, 1);
    assert(leader.events.some((event) => event.type === "agent_settled" && !event.aborted));
    const result = leader.session.messages.find((message) => message.role === "toolResult" && message.toolCallId === "failed-dispatch");
    assert(result?.role === "toolResult" && result.isError);
    assert.match(JSON.stringify(result), /Operation cancelled by the provider/);
  });

  for (const side of ["leader", "worker"] as const) {
    await t.test(`${side} cancellation after a report does not stop the peer's independent work`, { timeout: 8000 }, async (t) => {
      const release = Promise.withResolvers<AssistantMessage>();
      t.after(() => release.resolve(response([{ type: "text", text: "Independent work completed." }], "stop")));
      const { leader, worker } = await pair(t,
        (request, signal) => request === 1
          ? response([dispatchCall("completed-dispatch")])
          : Promise.race([release.promise, waitForCancellation(signal)]),
        (request, signal) => request === 1
          ? response([reportCall("completed-report")])
          : Promise.race([release.promise, waitForCancellation(signal)]),
      );
      const leaderRun = leader.session.sendCustomMessage({ customType: "test-task", content: "Delegate work.", display: false }, { triggerTurn: true });
      await eventually(() => leader.state.requests === 2 && worker.session.isIdle);
      const workerRun = worker.session.sendCustomMessage({ customType: "test-local", content: "Independent work.", display: false }, { triggerTurn: true });
      await eventually(() => worker.state.requests === 2);
      const cancelled = side === "leader" ? leader : worker;
      const peer = side === "leader" ? worker : leader;
      await cancelled.session.abort();
      assert.equal(cancelled.session.isIdle, true);
      assert.equal(peer.session.isIdle, false);
      assert.equal(peer.session.agent.signal?.aborted, false);
      release.resolve(response([{ type: "text", text: "Independent work completed." }], "stop"));
      await Promise.all([leaderRun, workerRun]);
      assert.deepEqual(leader.extensionErrors, []);
      assert.deepEqual(worker.extensionErrors, []);
    });
  }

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

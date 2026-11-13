import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { MAX_TEXT_BYTES, TaskCancelledError, TeamConnection } from "../connection.ts";

async function fixture(t: TestContext) {
  const connections: TeamConnection[] = [];
  t.after(async () => {
    await Promise.all(connections.map((connection) => connection.close()));
  });
  function create(name: string, port = 0) {
    const state = { idle: true, tasks: [] as string[], cancellations: 0, onTask: (_text: string) => {}, onCancel: () => {} };
    const connection = new TeamConnection({
      getInfo: () => ({ cwd: `/projects/${name}`, idle: state.idle }),
      onTask: (text) => {
        state.tasks.push(text);
        state.onTask(text);
      },
      onCancel: () => {
        state.cancellations++;
        state.onCancel();
      },
      onChange: () => {},
    }, port);
    connections.push(connection);
    return { connection, state };
  }
  const leader = create("leader");
  await leader.connection.startLeader();
  const worker = create("worker", leader.connection.port);
  return { create, leader, worker };
}

async function eventually(predicate: () => boolean) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail("Expected condition was not reached.");
}

async function silentServer(t: TestContext) {
  const sockets: Socket[] = [];
  const server = createServer((socket) => { sockets.push(socket); });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  return { port: address.port, sockets };
}

test("leader waits without a deadline and roles appear only after an explicit worker connection", { timeout: 6000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  assert.equal(leader.connection.waiting, true);
  assert.equal(leader.connection.role, undefined);
  assert.equal(worker.connection.role, undefined);
  await delay(3100);
  assert.equal(leader.connection.waiting, true);
  await worker.connection.connectWorker();
  assert.equal(leader.connection.waiting, false);
  assert.equal(leader.connection.role, "leader");
  assert.equal(worker.connection.role, "worker");
  assert.equal(worker.connection.peer?.cwd, "/projects/leader");
  assert.deepEqual(Object.keys(worker.connection.peer!).sort(), ["cwd", "id"]);
  assert.equal(leader.connection.peer?.cwd, "/projects/worker");
});

test("a second leader cannot take the occupied port or disturb its owner", { timeout: 5000 }, async (t) => {
  const { leader, worker, create } = await fixture(t);
  const other = create("other", leader.connection.port);
  await assert.rejects(other.connection.startLeader(), /already in use/);
  assert.equal(other.connection.waiting, false);
  assert.equal(leader.connection.waiting, true);
  await worker.connection.connectWorker();
  assert.equal(leader.connection.role, "leader");
});

test("both instances must be idle to pair, and a busy leader keeps listening after rejection", { timeout: 5000 }, async (t) => {
  const { leader, worker, create } = await fixture(t);
  const other = create("busy");
  other.state.idle = false;
  await assert.rejects(other.connection.startLeader(), /become idle/);
  worker.state.idle = false;
  await assert.rejects(worker.connection.connectWorker(), /become idle/);
  worker.state.idle = true;
  leader.state.idle = false;
  await assert.rejects(worker.connection.connectWorker(), /leader is busy/);
  assert.equal(leader.connection.waiting, true);
  assert.equal(worker.connection.role, undefined);
  leader.state.idle = true;
  await worker.connection.connectWorker();
  assert.equal(worker.connection.role, "worker");
});

test("simultaneous workers cannot both claim the same leader", { timeout: 5000 }, async (t) => {
  const { leader, worker, create } = await fixture(t);
  const other = create("other", leader.connection.port);
  const results = await Promise.allSettled([worker.connection.connectWorker(), other.connection.connectWorker()]);
  assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal([worker, other].filter((instance) => instance.connection.role === "worker").length, 1);
  const chosen = worker.connection.role ? "worker" : "other";
  assert.equal(leader.connection.peer?.cwd, `/projects/${chosen}`);
});

test("dispatch blocks until the worker reports and settles, then permits another task", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  await worker.connection.connectWorker();
  let finished = false;
  const report = leader.connection.dispatch("Explore authentication.").then((text) => {
    finished = true;
    return text;
  });
  await eventually(() => worker.state.tasks.length === 1);
  await delay(20);
  assert.equal(finished, false);
  assert.deepEqual(worker.state.tasks, ["Explore authentication."]);
  worker.connection.report("Authentication starts in auth.ts.");
  assert.equal(worker.connection.hasTask, true);
  assert.throws(() => worker.connection.report("Duplicate report."), /already prepared/);
  await delay(20);
  assert.equal(finished, false);
  worker.connection.finishTask();
  assert.equal(await report, "Authentication starts in auth.ts.");
  assert.equal(worker.connection.hasTask, false);
  const next = leader.connection.dispatch("Explore tests.");
  await eventually(() => worker.state.tasks.length === 2);
  worker.connection.report("Tests are in auth.test.ts.");
  worker.connection.finishTask();
  assert.equal(await next, "Tests are in auth.test.ts.");
});

test("waiting and connected instances cannot switch roles or form additional teams", { timeout: 5000 }, async (t) => {
  const { leader, worker, create } = await fixture(t);
  await assert.rejects(leader.connection.startLeader(), /disconnect first/);
  await assert.rejects(leader.connection.connectWorker(), /disconnect first/);
  await worker.connection.connectWorker();
  await assert.rejects(worker.connection.startLeader(), /disconnect first/);
  await assert.rejects(worker.connection.connectWorker(), /disconnect first/);
  const third = create("third", leader.connection.port);
  await assert.rejects(third.connection.connectWorker(), /already connected/);
  assert.equal(third.connection.role, undefined);
  assert.equal(leader.connection.peer?.cwd, "/projects/worker");
  assert.equal(worker.connection.role, "worker");
});

test("busy workers reject new tasks without losing the connection", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  await worker.connection.connectWorker();
  worker.state.idle = false;
  await assert.rejects(leader.connection.dispatch("Explore."), /busy/);
  assert.equal(leader.connection.role, "leader");
  assert.deepEqual(worker.state.tasks, []);
  worker.state.idle = true;
  const report = leader.connection.dispatch("Try again.");
  await eventually(() => worker.state.tasks.length === 1);
  worker.connection.report("Done.");
  worker.connection.finishTask();
  assert.equal(await report, "Done.");
});

test("only one dispatch is allowed and only workers with a task can report", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  assert.throws(() => worker.connection.report("No task."), /no leader task/);
  await assert.rejects(leader.connection.dispatch("No connection."), /Pair using/);
  await worker.connection.connectWorker();
  const report = leader.connection.dispatch("Explore.");
  await eventually(() => worker.state.tasks.length === 1);
  await assert.rejects(leader.connection.dispatch("Another task."), /already in progress/);
  await assert.rejects(worker.connection.dispatch("Nested task."), /Pair using/);
  assert.throws(() => leader.connection.report("Wrong role."), /no leader task/);
  worker.connection.report("Done.");
  worker.connection.finishTask();
  assert.equal(await report, "Done.");
  assert.throws(() => worker.connection.report("Duplicate."), /no leader task/);
});

for (const side of ["leader", "worker"] as const) {
  test(`${side} disconnect rejects pending work, clears both roles, and requires both commands again`, { timeout: 5000 }, async (t) => {
    const { leader, worker } = await fixture(t);
    await worker.connection.connectWorker();
    const rejected = assert.rejects(leader.connection.dispatch("Explore."), /disconnected/);
    await eventually(() => worker.state.tasks.length === 1);
    await (side === "leader" ? leader : worker).connection.close();
    await rejected;
    await eventually(() => leader.connection.role === undefined && worker.connection.role === undefined);
    await leader.connection.close();
    assert.equal(leader.connection.waiting, false);
    await assert.rejects(worker.connection.connectWorker(), /ECONNREFUSED/);
    await leader.connection.startLeader();
    await worker.connection.connectWorker();
    assert.equal(worker.connection.role, "worker");
  });
}

test("stopping a listener releases its port and is idempotent", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  await leader.connection.close();
  await leader.connection.close();
  assert.equal(leader.connection.waiting, false);
  await assert.rejects(worker.connection.connectWorker(), /ECONNREFUSED/);
  await leader.connection.startLeader();
  await worker.connection.connectWorker();
  assert.equal(leader.connection.role, "leader");
});

test("disconnect during listener startup cancels it without leaking the port", { timeout: 5000 }, async (t) => {
  const { leader, worker, create } = await fixture(t);
  const port = leader.connection.port;
  await leader.connection.close();
  const replacement = create("replacement", port);
  const starting = replacement.connection.startLeader();
  const rejected = assert.rejects(starting, /cancelled/);
  await replacement.connection.close();
  await rejected;
  await replacement.connection.startLeader();
  await worker.connection.connectWorker();
  assert.equal(replacement.connection.role, "leader");
});

test("unpaired clients cannot prevent disconnect from releasing the port", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  const socket = createConnection({ host: "127.0.0.1", port: leader.connection.port });
  socket.on("error", () => {});
  t.after(() => socket.destroy());
  await once(socket, "connect");
  await leader.connection.close();
  await leader.connection.startLeader();
  await worker.connection.connectWorker();
  assert.equal(worker.connection.role, "worker");
});

test("leader cancellation stops the worker task, waits for settlement, and preserves pairing", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  await worker.connection.connectWorker();
  const controller = new AbortController();
  let finished = false;
  const waiting = leader.connection.dispatch("Explore.", controller.signal).finally(() => { finished = true; });
  const rejected = assert.rejects(waiting, TaskCancelledError);
  await eventually(() => worker.state.tasks.length === 1);
  worker.state.idle = false;
  controller.abort();
  await eventually(() => worker.state.cancellations === 1);
  assert.equal(finished, false);
  assert.equal(worker.connection.hasTask, true);
  assert.throws(() => worker.connection.report("Late result."), TaskCancelledError);
  await assert.rejects(leader.connection.dispatch("Too soon."), /already in progress/);
  worker.state.idle = true;
  worker.connection.finishTask();
  await rejected;
  assert.equal(leader.state.cancellations, 0);
  assert.equal(leader.connection.role, "leader");
  assert.equal(worker.connection.role, "worker");
  const next = leader.connection.dispatch("Try again.");
  await eventually(() => worker.state.tasks.length === 2);
  worker.connection.report("Recovered.");
  worker.connection.finishTask();
  assert.equal(await next, "Recovered.");
});

test("worker cancellation aborts the waiting leader without echoing cancellation back", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  await worker.connection.connectWorker();
  const controller = new AbortController();
  leader.state.onCancel = () => controller.abort();
  const rejected = assert.rejects(leader.connection.dispatch("Explore.", controller.signal), TaskCancelledError);
  await eventually(() => worker.state.tasks.length === 1);
  worker.connection.finishTask(new TaskCancelledError());
  await rejected;
  await delay(20);
  assert.equal(controller.signal.aborted, true);
  assert.equal(leader.state.cancellations, 1);
  assert.equal(worker.state.cancellations, 0);
  assert.equal(worker.connection.role, "worker");
  assert.equal(leader.connection.role, "leader");
});

test("leader cancellation clears an idle task without a report or an extra abort", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  await worker.connection.connectWorker();
  const controller = new AbortController();
  const rejected = assert.rejects(leader.connection.dispatch("Explore.", controller.signal), TaskCancelledError);
  await eventually(() => worker.connection.hasTask);
  worker.connection.finishTask();
  assert.equal(worker.connection.hasTask, true);
  controller.abort();
  await rejected;
  assert.equal(worker.connection.hasTask, false);
  assert.equal(worker.state.cancellations, 0);
  assert.equal(worker.connection.role, "worker");
});

test("aborting an already completed dispatch does not cancel the next task", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  await worker.connection.connectWorker();
  const controller = new AbortController();
  const first = leader.connection.dispatch("First task.", controller.signal);
  await eventually(() => worker.connection.hasTask);
  worker.connection.report("Done.");
  worker.connection.finishTask();
  assert.equal(await first, "Done.");
  const next = leader.connection.dispatch("Second task.");
  await eventually(() => worker.state.tasks.length === 2);
  worker.state.idle = false;
  controller.abort();
  await delay(20);
  assert.equal(worker.state.cancellations, 0);
  worker.state.idle = true;
  worker.connection.report("Second report.");
  worker.connection.finishTask();
  assert.equal(await next, "Second report.");
});

test("late and duplicate cancellation requests cannot abort another task", { timeout: 5000 }, async (t) => {
  const { create } = await fixture(t);
  const server = await silentServer(t);
  const worker = create("worker", server.port);
  const pairing = worker.connection.connectWorker();
  await eventually(() => server.sockets.length === 1);
  const socket = server.sockets[0];
  const lines = createInterface({ input: socket });
  t.after(() => lines.close());
  const replies = lines[Symbol.asyncIterator]();
  const handshake = JSON.parse((await replies.next()).value!);
  socket.write(`${JSON.stringify({ protocol: "pi-team-v1", type: "response", id: handshake.id, ok: true, data: { id: "raw-leader", cwd: "/project" } })}\n`);
  await pairing;
  const request = (id: string, method: string, data: unknown) => socket.write(`${JSON.stringify({ protocol: "pi-team-v1", type: "request", id, method, data })}\n`);

  request("first", "task", { id: "old-task", text: "First task." });
  await eventually(() => worker.state.tasks.length === 1);
  worker.connection.report("Done.");
  worker.connection.finishTask();
  assert.equal(JSON.parse((await replies.next()).value!).data, "Done.");

  request("second", "task", { id: "current-task", text: "Second task." });
  await eventually(() => worker.state.tasks.length === 2);
  worker.state.idle = false;
  request("late", "cancel", "old-task");
  assert.equal(JSON.parse((await replies.next()).value!).ok, true);
  assert.equal(worker.state.cancellations, 0);
  assert.equal(worker.connection.hasTask, true);

  request("cancel", "cancel", "current-task");
  assert.equal(JSON.parse((await replies.next()).value!).ok, true);
  request("duplicate", "cancel", "current-task");
  assert.equal(JSON.parse((await replies.next()).value!).ok, true);
  assert.equal(worker.state.cancellations, 1);
  worker.connection.finishTask();
  const cancelled = JSON.parse((await replies.next()).value!);
  assert.equal(cancelled.id, "second");
  assert.equal(cancelled.code, "TASK_CANCELLED");

  request("finished", "cancel", "current-task");
  assert.equal(JSON.parse((await replies.next()).value!).ok, true);
  assert.equal(worker.state.cancellations, 1);
  assert.equal(worker.connection.hasTask, false);
});

test("ordinary errors mentioning cancellation do not abort the leader", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  await worker.connection.connectWorker();
  const rejected = assert.rejects(leader.connection.dispatch("Explore."), /Operation was cancelled/);
  await eventually(() => worker.connection.hasTask);
  worker.connection.finishTask(new Error("Operation was cancelled by the provider."));
  await rejected;
  assert.equal(leader.state.cancellations, 0);
  assert.equal(leader.connection.role, "leader");
});

test("empty and oversized messages are rejected while allowing a shorter report", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  await worker.connection.connectWorker();
  await assert.rejects(leader.connection.dispatch("  "), /non-empty/);
  await assert.rejects(leader.connection.dispatch("x".repeat(MAX_TEXT_BYTES + 1)), /50 KiB/);
  const report = leader.connection.dispatch("Explore.");
  await eventually(() => worker.state.tasks.length === 1);
  assert.throws(() => worker.connection.report("\u00e9".repeat(MAX_TEXT_BYTES)), /50 KiB/);
  assert.throws(() => worker.connection.report("line\n".repeat(2000)), /2000 lines/);
  worker.connection.report("Short report.");
  worker.connection.finishTask();
  assert.equal(await report, "Short report.");
});

test("task injection failure is returned to the leader", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  worker.state.onTask = () => { throw new Error("Cannot inject the task."); };
  await worker.connection.connectWorker();
  await assert.rejects(leader.connection.dispatch("Explore."), /Cannot inject/);
  assert.throws(() => worker.connection.report("No task."), /no leader task/);
});

test("settled failures discard prepared reports and allow another task", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  await worker.connection.connectWorker();
  const rejected = assert.rejects(leader.connection.dispatch("Explore."), /Worker failed/);
  await eventually(() => worker.state.tasks.length === 1);
  worker.connection.report("This result must not be delivered.");
  worker.connection.finishTask(new Error("Worker failed."));
  await rejected;
  assert.equal(worker.connection.hasTask, false);
  assert.equal(worker.connection.role, "worker");
  const next = leader.connection.dispatch("Try a new task.");
  await eventually(() => worker.state.tasks.length === 2);
  worker.connection.finishTask();
  assert.equal(worker.connection.hasTask, true);
  worker.connection.report("Recovered.");
  worker.connection.finishTask();
  assert.equal(await next, "Recovered.");
});

test("an absent leader fails promptly without starting a listener or retrying", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  await leader.connection.close();
  await assert.rejects(worker.connection.connectWorker(), /ECONNREFUSED/);
  assert.equal(worker.connection.role, undefined);
  assert.equal(worker.connection.waiting, false);
});

test("an unresponsive peer times out once within the connection deadline", { timeout: 6000 }, async (t) => {
  const { create } = await fixture(t);
  const server = await silentServer(t);
  const worker = create("worker", server.port);
  await assert.rejects(worker.connection.connectWorker(), /timed out/);
  await delay(20);
  assert.equal(server.sockets.length, 1);
  assert.equal(worker.connection.role, undefined);
});

test("disconnect cancels an in-flight worker handshake", { timeout: 5000 }, async (t) => {
  const { create } = await fixture(t);
  const server = await silentServer(t);
  const worker = create("worker", server.port);
  const rejected = assert.rejects(worker.connection.connectWorker(), /disconnected/);
  await eventually(() => server.sockets.length === 1);
  await worker.connection.close();
  await rejected;
  assert.equal(worker.connection.role, undefined);
});

test("a worker that becomes busy during its handshake does not gain a role", { timeout: 5000 }, async (t) => {
  const { create } = await fixture(t);
  const server = await silentServer(t);
  const worker = create("worker", server.port);
  const rejected = assert.rejects(worker.connection.connectWorker(), /became busy/);
  await eventually(() => server.sockets.length === 1);
  const request = JSON.parse(String((await once(server.sockets[0], "data"))[0]));
  worker.state.idle = false;
  server.sockets[0].write(`${JSON.stringify({
    protocol: "pi-team-v1", type: "response", id: request.id, ok: true,
    data: { id: "fake-leader", cwd: "/project" },
  })}\n`);
  await rejected;
  assert.equal(worker.connection.role, undefined);
});

test("malformed clients do not claim the leader or cancel its listener", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  for (const frame of ["not json\n", `${JSON.stringify({ protocol: "another-app", type: "request", id: "bad", method: "connect" })}\n`]) {
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port: leader.connection.port });
      socket.on("error", reject);
      socket.on("close", () => resolve());
      socket.on("connect", () => socket.write(frame));
    });
    assert.equal(leader.connection.waiting, true);
    assert.equal(leader.connection.role, undefined);
  }
  await worker.connection.connectWorker();
  assert.equal(worker.connection.role, "worker");
});

test("pairing and blocking reports work across separate Node processes", { timeout: 5000 }, async (t) => {
  const { leader } = await fixture(t);
  const child = fork(new URL("./fixtures/fake-worker.ts", import.meta.url), [String(leader.connection.port)], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  t.after(() => { child.kill(); });
  assert.equal(((await once(child, "message"))[0] as { type: string }).type, "ready");
  assert.equal(leader.connection.peer?.cwd, "/projects/process-worker");
  const received = once(child, "message");
  const report = leader.connection.dispatch("Explore across processes.");
  assert.deepEqual((await received)[0], { type: "task", text: "Explore across processes." });
  child.send("report");
  assert.equal(await report, "Report from another process.");
  const exited = once(child, "exit");
  child.send("stop");
  assert.equal((await exited)[0], 0);
});

test("a crashed worker releases the waiting leader and does not restart its listener", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  const child = fork(new URL("./fixtures/fake-worker.ts", import.meta.url), [String(leader.connection.port)], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  t.after(() => { child.kill(); });
  await once(child, "message");
  const received = once(child, "message");
  const rejected = assert.rejects(leader.connection.dispatch("Explore."), /disconnected|ECONNRESET/);
  await received;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await Promise.all([exited, rejected]);
  assert.equal(leader.connection.role, undefined);
  assert.equal(leader.connection.waiting, false);
  await leader.connection.close();
  await assert.rejects(worker.connection.connectWorker(), /ECONNREFUSED/);
  await leader.connection.startLeader();
  await worker.connection.connectWorker();
  assert.equal(worker.connection.role, "worker");
});

test("a crashed leader leaves no listener and its port can be reused", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  const port = leader.connection.port;
  await leader.connection.close();
  const child = fork(new URL("./fixtures/fake-worker.ts", import.meta.url), [String(port), "leader"], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  t.after(() => { child.kill(); });
  await once(child, "message");
  await worker.connection.connectWorker();
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  await eventually(() => worker.connection.role === undefined);
  await worker.connection.close();
  await leader.connection.startLeader();
  await worker.connection.connectWorker();
  assert.equal(leader.connection.role, "leader");
});

test("TCP framing handles fragmented UTF-8 and multiple requests in one chunk", { timeout: 5000 }, async (t) => {
  const { leader } = await fixture(t);
  const socket = createConnection({ host: "127.0.0.1", port: leader.connection.port });
  t.after(() => socket.destroy());
  const lines = createInterface({ input: socket });
  t.after(() => lines.close());
  const replies = lines[Symbol.asyncIterator]();
  const connect = Buffer.from(`${JSON.stringify({ protocol: "pi-team-v1", type: "request", id: "connect", method: "connect", data: { id: "raw-worker", cwd: "/projects/caf\u00e9" } })}\n`);
  const split = connect.indexOf(Buffer.from("\u00e9")) + 1;
  socket.write(connect.subarray(0, split));
  await delay(10);
  socket.write(connect.subarray(split));
  assert.equal(JSON.parse((await replies.next()).value!).ok, true);
  assert.equal(leader.connection.peer?.cwd, "/projects/caf\u00e9");
  const request = (id: string) => `${JSON.stringify({ protocol: "pi-team-v1", type: "request", id, method: "unknown" })}\n`;
  socket.write(request("one") + request("two"));
  assert.equal(JSON.parse((await replies.next()).value!).id, "one");
  assert.equal(JSON.parse((await replies.next()).value!).id, "two");
});

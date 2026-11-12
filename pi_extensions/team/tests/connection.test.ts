import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { MAX_TEXT_BYTES, TeamConnection } from "../connection.ts";

async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "pi-team-test-"));
  const connections: TeamConnection[] = [];
  t.after(async () => {
    await Promise.all(connections.map((connection) => connection.close()));
    await rm(directory, { recursive: true, force: true });
  });
  async function create(name: string) {
    const state = { idle: true, tasks: [] as string[], onTask: (_text: string) => {} };
    const connection = new TeamConnection(directory, {
      getInfo: () => ({ name, cwd: `/projects/${name}`, idle: state.idle }),
      onTask: (text) => {
        state.tasks.push(text);
        state.onTask(text);
      },
      onChange: () => {},
    });
    connections.push(connection);
    await connection.start();
    return { connection, state };
  }
  const leader = await create("leader");
  const worker = await create("worker");
  return { directory, create, leader, worker };
}

async function eventually(predicate: () => boolean) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await delay(5);
  }
  assert.fail("Expected condition was not reached.");
}

test("discovery finds live idle peers, excludes self, and reads current metadata", { timeout: 5000 }, async (t) => {
  const { leader, worker, directory } = await fixture(t);
  const workers = await leader.connection.discover();
  assert.equal(workers.length, 1);
  assert.equal(workers[0].name, "worker");
  assert.equal(workers[0].cwd, "/projects/worker");
  const records = await Promise.all((await readdir(directory)).map(async (file) => JSON.parse(await readFile(join(directory, file), "utf8"))));
  assert.equal(records.length, 2);
  assert.deepEqual(Object.keys(records[0]).sort(), ["id", "port", "token"]);
  worker.state.idle = false;
  assert.deepEqual(await leader.connection.discover(), []);
});

test("dispatch blocks until the worker reports and settles, then permits another task", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  await leader.connection.connect((await leader.connection.discover())[0]);
  assert.equal(leader.connection.role, "leader");
  assert.equal(worker.connection.role, "worker");
  assert.equal(worker.connection.peer?.name, "leader");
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

test("connected instances cannot form nested or multiple teams", { timeout: 5000 }, async (t) => {
  const { leader, worker, create } = await fixture(t);
  const third = await create("third");
  const candidates = await leader.connection.discover();
  const chosen = candidates.find((candidate) => candidate.name === "worker")!;
  const other = candidates.find((candidate) => candidate.name === "third")!;
  await leader.connection.connect(chosen);
  await assert.rejects(worker.connection.connect(other), /unconnected/);
  await assert.rejects(leader.connection.connect(other), /unconnected/);
  assert.deepEqual(await third.connection.discover(), []);
  await assert.rejects(third.connection.connect(chosen), /already connected/);
  assert.equal(third.connection.role, undefined);
});

test("busy workers reject new tasks without losing the connection", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  await leader.connection.connect((await leader.connection.discover())[0]);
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
  await assert.rejects(leader.connection.dispatch("No connection."), /Connect to a worker/);
  await leader.connection.connect((await leader.connection.discover())[0]);
  const report = leader.connection.dispatch("Explore.");
  await eventually(() => worker.state.tasks.length === 1);
  await assert.rejects(leader.connection.dispatch("Another task."), /already in progress/);
  await assert.rejects(worker.connection.dispatch("Nested task."), /Connect to a worker/);
  assert.throws(() => leader.connection.report("Wrong role."), /no leader task/);
  worker.connection.report("Done.");
  worker.connection.finishTask();
  assert.equal(await report, "Done.");
  assert.throws(() => worker.connection.report("Duplicate."), /no leader task/);
});

test("disconnect rejects an outstanding dispatch and clears both roles", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  await leader.connection.connect((await leader.connection.discover())[0]);
  const rejected = assert.rejects(leader.connection.dispatch("Explore."), /disconnected/);
  await eventually(() => worker.state.tasks.length === 1);
  await worker.connection.close();
  await rejected;
  await eventually(() => leader.connection.role === undefined);
  assert.equal(worker.connection.role, undefined);
});

test("Escape-style cancellation stops waiting without claiming to stop local worker execution", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  await leader.connection.connect((await leader.connection.discover())[0]);
  const controller = new AbortController();
  const rejected = assert.rejects(leader.connection.dispatch("Explore.", controller.signal), /cancelled/);
  await eventually(() => worker.state.tasks.length === 1);
  worker.state.idle = false;
  controller.abort();
  await rejected;
  await eventually(() => worker.connection.role === undefined);
  assert.equal(worker.state.idle, false);
  assert.throws(() => worker.connection.report("Late result."), /no leader task/);
});

test("empty and oversized messages are rejected while allowing a shorter report", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  await leader.connection.connect((await leader.connection.discover())[0]);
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
  await leader.connection.connect((await leader.connection.discover())[0]);
  await assert.rejects(leader.connection.dispatch("Explore."), /Cannot inject/);
  assert.throws(() => worker.connection.report("No task."), /no leader task/);
});

test("settled failures discard prepared reports and allow another task", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  await leader.connection.connect((await leader.connection.discover())[0]);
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

test("stale or malformed registry entries are ignored and shutdown removes only owned records", { timeout: 5000 }, async (t) => {
  const { leader, worker, directory } = await fixture(t);
  await writeFile(join(directory, "broken.json"), "not json");
  await writeFile(join(directory, "invalid.json"), JSON.stringify({ port: -1 }));
  await worker.connection.close();
  await writeFile(join(directory, "stale.json"), JSON.stringify({ id: "stale", port: 1, token: "stale" }));
  assert.deepEqual(await leader.connection.discover(), []);
  await leader.connection.close();
  await leader.connection.close();
  assert.deepEqual((await readdir(directory)).sort(), ["broken.json", "invalid.json", "stale.json"]);
});

test("invalid tokens and malformed frames do not claim a worker or crash its server", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  const endpoint = (await leader.connection.discover())[0];
  for (const frame of ["not json\n", `${JSON.stringify({ type: "request", id: "bad", method: "connect", token: "wrong" })}\n`]) {
    await new Promise<void>((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port: endpoint.port });
      socket.on("error", reject);
      socket.on("close", () => resolve());
      socket.on("connect", () => socket.write(frame));
    });
    assert.equal(worker.connection.role, undefined);
  }
  await leader.connection.connect(endpoint);
  assert.equal(worker.connection.role, "worker");
});

test("discovery and blocking reports work across separate Node processes", { timeout: 5000 }, async (t) => {
  const { leader, worker, directory } = await fixture(t);
  await worker.connection.close();
  const child = fork(new URL("./fixtures/fake-worker.ts", import.meta.url), [directory], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  t.after(() => { child.kill(); });
  assert.deepEqual((await once(child, "message"))[0], { type: "ready" });
  const workers = await leader.connection.discover();
  assert.equal(workers.length, 1);
  assert.equal(workers[0].name, "process-worker");
  await leader.connection.connect(workers[0]);
  const received = once(child, "message");
  const report = leader.connection.dispatch("Explore across processes.");
  assert.deepEqual((await received)[0], { type: "task", text: "Explore across processes." });
  child.send("report");
  assert.equal(await report, "Report from another process.");
  const exited = once(child, "exit");
  child.send("stop");
  assert.equal((await exited)[0], 0);
});

test("TCP framing handles fragmented UTF-8 and multiple requests in one chunk", { timeout: 5000 }, async (t) => {
  const { leader, worker } = await fixture(t);
  const endpoint = (await leader.connection.discover())[0];
  const socket = createConnection({ host: "127.0.0.1", port: endpoint.port });
  t.after(() => socket.destroy());
  const lines = createInterface({ input: socket });
  t.after(() => lines.close());
  const replies = lines[Symbol.asyncIterator]();
  const connect = Buffer.from(`${JSON.stringify({ type: "request", id: "connect", token: endpoint.token, method: "connect", data: { id: "raw-leader", name: "caf\u00e9", cwd: "/project" } })}\n`);
  const split = connect.indexOf(Buffer.from("\u00e9")) + 1;
  socket.write(connect.subarray(0, split));
  await delay(10);
  socket.write(connect.subarray(split));
  assert.equal(JSON.parse((await replies.next()).value!).ok, true);
  assert.equal(worker.connection.peer?.name, "caf\u00e9");
  const probe = (id: string) => `${JSON.stringify({ type: "request", id, token: endpoint.token, method: "probe" })}\n`;
  socket.write(probe("one") + probe("two"));
  assert.equal(JSON.parse((await replies.next()).value!).id, "one");
  assert.equal(JSON.parse((await replies.next()).value!).id, "two");
});

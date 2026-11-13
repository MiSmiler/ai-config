import { TeamConnection } from "../../connection.ts";

const connection = new TeamConnection({
  getInfo: () => ({ name: "process-worker", cwd: "/projects/process-worker", idle: true }),
  onTask: (text) => { process.send?.({ type: "task", text }); },
  onChange: () => {},
}, Number(process.argv[2]));

process.on("message", (message: unknown) => {
  if (message === "report") {
    connection.report("Report from another process.");
    connection.finishTask();
  }
  if (message === "stop") {
    void connection.close().then(() => process.disconnect?.());
  }
});
process.on("disconnect", () => { void connection.close(); });

if (process.argv[3] === "leader") await connection.startLeader();
else await connection.connectWorker();
process.send?.({ type: "ready" });

import { TeamConnection } from "../../connection.ts";

const connection = new TeamConnection(process.argv[2], {
  getInfo: () => ({ name: "process-worker", cwd: "/projects/process-worker", idle: true }),
  onTask: (text) => { process.send?.({ type: "task", text }); },
  onChange: () => {},
});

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

await connection.start();
process.send?.({ type: "ready" });

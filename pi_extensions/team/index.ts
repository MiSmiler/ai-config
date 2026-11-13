import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MAX_TEXT_BYTES, TeamConnection } from "./connection.ts";

const TEAM_TOOLS = new Set(["team_dispatch", "team_report"]);

export default function team(pi: ExtensionAPI) {
  let connection: TeamConnection | undefined;
  let currentContext: ExtensionContext | undefined;
  let previousRole: "leader" | "worker" | undefined;
  let taskOutcome: { stopReason: string; errorMessage?: string } | undefined;

  function updateRole(): void {
    const ctx = currentContext;
    if (!ctx) return;
    const role = connection?.role;
    const peer = connection?.peer;
    const active = pi.getActiveTools().filter((name) => !TEAM_TOOLS.has(name));
    if (role === "leader") active.push("team_dispatch");
    if (role === "worker") active.push("team_report");
    pi.setActiveTools(active);
    if (ctx.hasUI) {
      let status: string | undefined;
      if (role && peer) status = `team: ${role} -> ${peer.name}`;
      else if (connection?.waiting) status = "team: waiting for worker";
      ctx.ui.setStatus("team", status);
      if (role && peer) ctx.ui.notify(`Team connected as ${role} to ${peer.name}.`, "info");
      else if (previousRole) ctx.ui.notify("Team disconnected. Local worker execution was not stopped.", "warning");
    }
    previousRole = role;
  }

  pi.on("session_start", (_event, ctx) => {
    currentContext = ctx;
    const endpoint = new TeamConnection({
      getInfo: () => ({
        name: ctx.sessionManager.getSessionName() || ctx.sessionManager.getSessionId().slice(0, 8),
        cwd: ctx.cwd,
        idle: ctx.isIdle() && !ctx.hasPendingMessages(),
      }),
      onTask: (text) => {
        taskOutcome = undefined;
        const peer = endpoint.peer;
        pi.sendMessage({
          customType: "team-task",
          content: `Task from leader ${peer?.name ?? "unknown"} (cwd: ${peer?.cwd ?? "unknown"}):\n\n${text}`,
          display: true,
        }, { triggerTurn: true });
      },
      onChange: updateRole,
    });
    connection = endpoint;
    updateRole();
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    currentContext = undefined;
    const endpoint = connection;
    connection = undefined;
    previousRole = undefined;
    if (ctx.hasUI) ctx.ui.setStatus("team", undefined);
    await endpoint?.close();
  });

  pi.on("before_agent_start", (event) => {
    const role = connection?.role;
    const sections = event.systemPromptOptions.sections;
    if (role === "leader") {
      sections.team = [
        "You are the leader of a connected worker in another Pi session.",
        "Use team_dispatch to delegate work. It waits for the worker's report before returning.",
        "Write the task as plain text, including any requirements the worker needs. The worker uses its own working directory.",
        "Use the report to continue your work. A report may describe a blocker rather than success.",
      ].join("\n");
      return;
    }
    if (role === "worker") {
      sections.team = [
        "You are the worker of a connected leader in another Pi session.",
        "Execute tasks received from the leader using your own session and working directory.",
        "Finish each delegated task by calling team_report with a concise plain-text report of results or blockers.",
        "For a delegated task, the leader waits for team_report. A normal assistant reply does not deliver a report.",
        "Call team_report as the only tool call in its assistant message, after other tools have finished. Keep execution logs in your own session.",
      ].join("\n");
      return;
    }
    delete sections.team;
  });

  pi.on("message_end", (event) => {
    if (connection?.hasTask && event.message.role === "assistant") taskOutcome = event.message;
  });

  pi.on("agent_settled", (event) => {
    if (!connection?.hasTask) return;
    // A failed attempt can still recover through Pi's automatic retries before this event.
    if (event.aborted || taskOutcome?.stopReason === "aborted") {
      connection.finishTask(new Error("Worker execution was cancelled."));
      return;
    }
    if (taskOutcome?.stopReason === "error") {
      connection.finishTask(new Error(`Worker execution failed: ${taskOutcome.errorMessage || "Unknown model error."}`));
      return;
    }
    connection.finishTask();
  });

  pi.on("tool_call", (event, ctx) => {
    if (event.toolName !== "team_report") return;
    const entry = ctx.sessionManager.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
    const message = entry?.type === "message" ? entry.message : undefined;
    const calls = message?.role === "assistant" ? message.content.filter((block) => block.type === "toolCall") : [];
    const standaloneReport = calls.length === 1 && calls[0].id === event.toolCallId;
    if (standaloneReport) return;
    return {
      block: true,
      reason: "Call team_report alone in a new assistant message after the other tools have finished. This report was not submitted.",
    };
  });

  for (const role of ["leader", "worker"] as const) {
    pi.registerCommand(`team:${role}`, {
      description: role === "leader" ? "Wait for a team worker" : "Connect to the waiting team leader",
      handler: async (_args, ctx) => {
        const endpoint = connection;
        if (!endpoint) {
          ctx.ui.notify("Team is unavailable. Reload the extension and try again.", "warning");
          return;
        }
        if (endpoint.role) {
          ctx.ui.notify(`Already connected as ${endpoint.role} to ${endpoint.peer?.name}. Use /team:disconnect before switching roles.`, "info");
          return;
        }
        if (endpoint.waiting) {
          ctx.ui.notify("Already waiting for a worker. Use /team:disconnect to stop waiting.", "info");
          return;
        }
        try {
          if (role === "leader") {
            await endpoint.startLeader();
            ctx.ui.notify("Waiting for a worker. Run /team:worker in the other instance.", "info");
          } else {
            await endpoint.connectWorker();
          }
        } catch (error) {
          ctx.ui.notify(`Could not start team ${role}: ${error instanceof Error ? error.message : String(error)}`, "error");
        }
      },
    });
  }

  pi.registerCommand("team:disconnect", {
    description: "Disconnect the team or stop waiting for a worker",
    handler: async (_args, ctx) => {
      const endpoint = connection;
      if (!endpoint) {
        ctx.ui.notify("Team is unavailable.", "warning");
        return;
      }
      const wasWaiting = endpoint.waiting;
      const wasConnected = !!endpoint.role;
      await endpoint.close();
      if (wasWaiting) ctx.ui.notify("Stopped waiting for a worker.", "info");
      else if (!wasConnected) ctx.ui.notify("Team is not connected or waiting.", "info");
    },
  });

  pi.registerTool({
    name: "team_dispatch",
    label: "Team Dispatch",
    description: "Send a plain-text task to the connected worker and wait for its report. Task and report are limited to 50 KiB and 2000 lines each.",
    promptSnippet: "Delegate a task to the connected worker and wait for its report",
    defaultActive: false,
    exposure: "model-only",
    executionMode: "sequential",
    parameters: Type.Object({
      task: Type.String({ minLength: 1, maxLength: MAX_TEXT_BYTES, description: "Task and requirements for the worker" }),
    }),
    async execute(_toolCallId, params, signal, onUpdate) {
      if (!connection) throw new Error("Team is unavailable.");
      onUpdate?.({ content: [{ type: "text", text: "Waiting for the worker's report..." }], details: {} });
      const report = await connection.dispatch(params.task, signal);
      return { content: [{ type: "text", text: report }], details: {} };
    },
  });

  pi.registerTool({
    name: "team_report",
    label: "Team Report",
    description: "Prepare a plain-text result or blocker report for the waiting leader. Call once as the only tool call in its assistant message, after other tools have finished. Delivered when the worker settles. Limited to 50 KiB and 2000 lines.",
    promptSnippet: "Report results or blockers to the waiting leader",
    defaultActive: false,
    exposure: "model-only",
    executionMode: "sequential",
    parameters: Type.Object({
      report: Type.String({ minLength: 1, maxLength: MAX_TEXT_BYTES, description: "Concise results or blockers for the leader" }),
    }),
    async execute(_toolCallId, params, signal) {
      signal?.throwIfAborted();
      if (!connection) throw new Error("Team is unavailable.");
      connection.report(params.report);
      return {
        content: [{ type: "text", text: "Report prepared. It will be delivered when worker execution settles." }],
        details: {},
        terminate: true,
      };
    },
  });
}

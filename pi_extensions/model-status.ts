/**
 * Shows model badges and current context tokens, with an HTTP proxy warning
 * for GPT. Badge colors stay independent of the active theme. TUI mode only.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getTerminalColorMode, rgbColor, styleText } from "@earendil-works/pi-tui";

// Status strings persist between updates, so keep badge colors independent of the active theme.
const gptStyle = {
  fg: rgbColor(17, 17, 17),
  bg: rgbColor(255, 255, 255),
  bold: true,
};
const deepseekStyle = {
  fg: rgbColor(255, 255, 255),
  bg: rgbColor(57, 100, 254),
  bold: true,
};

function updateStatus(ctx: ExtensionContext, modelId: string | undefined): void {
  if (ctx.mode !== "tui") return;

  const normalizedModelId = modelId?.toLowerCase() ?? "";
  const colorMode = getTerminalColorMode();
  let status: string | undefined;

  if (normalizedModelId.includes("deepseek")) {
    status = styleText(" DeepSeek ", deepseekStyle, colorMode);
  } else if (normalizedModelId.includes("gpt")) {
    const hasProxy = Boolean(process.env.HTTP_PROXY || process.env.http_proxy);
    status = styleText(" GPT ", gptStyle, colorMode);
    if (!hasProxy) status += " ❌";
  }

  const tokens = ctx.getContextUsage()?.tokens;
  const tokenStatus = tokens == null ? "?" : `${(tokens / 1000).toFixed(1)}k`;
  ctx.ui.setStatus("model-status", status ? `${status} ${tokenStatus}` : tokenStatus);
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => updateStatus(ctx, ctx.model?.id));
  pi.on("model_select", (event, ctx) => updateStatus(ctx, event.model.id));
  pi.on("before_agent_start", (_event, ctx) => updateStatus(ctx, ctx.model?.id));
  pi.on("turn_start", (_event, ctx) => updateStatus(ctx, ctx.model?.id));
  // message_end runs before persistence, so read context usage at turn boundaries instead.
  pi.on("turn_end", (_event, ctx) => updateStatus(ctx, ctx.model?.id));
  pi.on("agent_settled", (_event, ctx) => updateStatus(ctx, ctx.model?.id));
  pi.on("session_compact", (_event, ctx) => updateStatus(ctx, ctx.model?.id));
  pi.on("session_tree", (_event, ctx) => updateStatus(ctx, ctx.model?.id));
  pi.on("session_shutdown", (_event, ctx) => {
    if (ctx.mode === "tui") ctx.ui.setStatus("model-status", undefined);
  });
}

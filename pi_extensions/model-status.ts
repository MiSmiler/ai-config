/**
 * Shows provider badges and current context tokens, with an HTTP proxy warning
 * for OpenAI and OpenCode. Badge colors stay independent of the active theme.
 * TUI mode only.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getTerminalColorMode, rgbColor, styleText } from "@earendil-works/pi-tui";

// Status strings persist between updates, so keep badge colors independent of the active theme.
const openaiStyle = {
  fg: rgbColor(17, 17, 17),
  bg: rgbColor(255, 255, 255),
  bold: true,
};
const deepseekStyle = {
  fg: rgbColor(255, 255, 255),
  bg: rgbColor(57, 100, 254),
  bold: true,
};
const opencodeStyle = {
  fg: rgbColor(101, 99, 99),
  bg: rgbColor(255, 255, 255),
  bold: true,
};

function updateStatus(ctx: ExtensionContext, provider: string | undefined): void {
  if (ctx.mode !== "tui") return;

  const normalizedProvider = provider?.toLowerCase() ?? "";
  const colorMode = getTerminalColorMode();
  let status: string | undefined;

  if (normalizedProvider.includes("deepseek")) {
    status = styleText(" DeepSeek ", deepseekStyle, colorMode);
  } else if (normalizedProvider.includes("openai")) {
    const hasProxy = Boolean(process.env.HTTP_PROXY || process.env.http_proxy);
    status = styleText(" OpenAI ", openaiStyle, colorMode);
    if (!hasProxy) status += " ❌";
  } else if (normalizedProvider.includes("opencode")) {
    const hasProxy = Boolean(process.env.HTTP_PROXY || process.env.http_proxy);
    status = styleText(" OpenCode ", opencodeStyle, colorMode);
    if (!hasProxy) status += " ❌";
  }

  const tokens = ctx.getContextUsage()?.tokens;
  const tokenStatus = tokens == null ? "?" : `${(tokens / 1000).toFixed(1)}k`;
  ctx.ui.setStatus("model-status", status ? `${status} ${tokenStatus}` : tokenStatus);
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => updateStatus(ctx, ctx.model?.provider));
  pi.on("model_select", (event, ctx) => updateStatus(ctx, event.model.provider));
  pi.on("before_agent_start", (_event, ctx) => updateStatus(ctx, ctx.model?.provider));
  pi.on("turn_start", (_event, ctx) => updateStatus(ctx, ctx.model?.provider));
  // message_end runs before persistence, so read context usage at turn boundaries instead.
  pi.on("turn_end", (_event, ctx) => updateStatus(ctx, ctx.model?.provider));
  pi.on("agent_settled", (_event, ctx) => updateStatus(ctx, ctx.model?.provider));
  pi.on("session_compact", (_event, ctx) => updateStatus(ctx, ctx.model?.provider));
  pi.on("session_tree", (_event, ctx) => updateStatus(ctx, ctx.model?.provider));
  pi.on("session_shutdown", (_event, ctx) => {
    if (ctx.mode === "tui") ctx.ui.setStatus("model-status", undefined);
  });
}

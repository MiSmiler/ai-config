import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  let hasProxy = false;

  function updateStatus(ctx: ExtensionContext, modelId: string | undefined) {
    if (ctx.mode !== "tui") return;

    const normalizedModelId = modelId?.toLowerCase() ?? "";
    let modelIndicator = "";
    if (normalizedModelId.includes("deepseek")) {
      modelIndicator = "🔵";
    } else if (normalizedModelId.includes("gpt")) {
      modelIndicator = "⚪";
    }

    const status = `${modelIndicator}${hasProxy ? "😸" : ""}`;
    ctx.ui.setStatus("proxy-status", status || undefined);
  }

  pi.on("session_start", (_event, ctx) => {
    hasProxy = Boolean(process.env.HTTP_PROXY || process.env.http_proxy);
    updateStatus(ctx, ctx.model?.id);
  });

  pi.on("model_select", (event, ctx) => {
    updateStatus(ctx, event.model.id);
  });
}

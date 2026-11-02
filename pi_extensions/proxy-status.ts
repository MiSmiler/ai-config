import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui") return;

    const hasProxy = Boolean(process.env.HTTP_PROXY || process.env.http_proxy);
    ctx.ui.setStatus("proxy-status", hasProxy ? "😸" : undefined);
  });
}

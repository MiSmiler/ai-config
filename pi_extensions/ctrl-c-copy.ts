import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, type TuiAltScreen } from "@earendil-works/pi-tui";

const copyKey = process.platform === "darwin" ? "super+c" : "ctrl+c";

export default function ctrlCCopy(pi: ExtensionAPI) {
    pi.on("session_start", (_event, ctx) => {
        if (ctx.mode !== "tui") return;

        // A zero-line widget gives us Pi's live renderer without replacing the editor.
        ctx.ui.setWidget("ctrl-c-copy", (tui) => {
            const dispose = ctx.ui.onTerminalInput((data) => {
                if (tui.mode !== "fullscreen" || !matchesKey(data, copyKey) || isKeyRelease(data)) return;
                const screen = tui as TuiAltScreen;
                if (!screen.hasActiveSelection()) return;

                // Pi snapshots the text synchronously. Don't clear a later selection after clipboard I/O.
                void screen.copyActiveSelectionToClipboard().catch(() => ctx.ui.notify("Copy failed", "error"));
                screen.resetTextSelection();
                screen.requestRender();
                return { consume: true };
            });
            return { render: () => [], invalidate() {}, dispose };
        });
    });
}

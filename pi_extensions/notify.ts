/**
 * Pi Notify Extension
 *
 * Forked from the official example shipped with @earendil-works/pi-coding-agent
 * 1.5.0 (MIT):
 * https://github.com/earendil-works/pi/blob/main/packages/coding-agent/examples/extensions/notify.ts
 *
 * Sends a desktop notification when the agent settles, including aborted runs.
 * In Windows Terminal TUI sessions, suppresses notifications while this pane has
 * keyboard focus. Until focus is known, keeps the original notification behavior.
 * Other terminals keep the original behavior. There is no duration threshold.
 * Supports multiple terminal protocols:
 * - OSC 777: Ghostty, iTerm2, WezTerm, rxvt-unicode
 * - OSC 99: Kitty
 * - Windows toast: Windows Terminal (WSL)
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StdinBuffer } from "@earendil-works/pi-tui";

const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";
const QUERY_FOCUS_REPORTING = "\x1b[?1004$p";
const ENABLE_FOCUS_REPORTING = "\x1b[?1004h";
const DISABLE_FOCUS_REPORTING = "\x1b[?1004l";
const FOCUS_REPORTING_REPLY = /^\x1b\[\?1004;[0-4]\$y$/;

function windowsToastScript(title: string, body: string): string {
	const type = "Windows.UI.Notifications";
	const mgr = `[${type}.ToastNotificationManager, ${type}, ContentType = WindowsRuntime]`;
	const template = `[${type}.ToastTemplateType]::ToastText01`;
	const toast = `[${type}.ToastNotification]::new($xml)`;
	return [
		`${mgr} > $null`,
		`$xml = [${type}.ToastNotificationManager]::GetTemplateContent(${template})`,
		`$xml.GetElementsByTagName('text')[0].AppendChild($xml.CreateTextNode('${body}')) > $null`,
		`[${type}.ToastNotificationManager]::CreateToastNotifier('${title}').Show(${toast})`,
	].join("; ");
}

function notifyOSC777(title: string, body: string): void {
	process.stdout.write(`\x1b]777;notify;${title};${body}\x07`);
}

function notifyOSC99(title: string, body: string): void {
	// Kitty OSC 99: i=notification id, d=0 means not done yet, p=body for second part
	process.stdout.write(`\x1b]99;i=1:d=0;${title}\x1b\\`);
	process.stdout.write(`\x1b]99;i=1:p=body;${body}\x1b\\`);
}

function notifyWindows(title: string, body: string): void {
	const { execFile } = require("child_process");
	// `windowsHide` keeps PowerShell off the current console so it can't rename the terminal tab.
	execFile("powershell.exe", ["-NoProfile", "-Command", windowsToastScript(title, body)], { windowsHide: true });
}

function notify(title: string, body: string): void {
	if (process.env.WT_SESSION) {
		notifyWindows(title, body);
	} else if (process.env.KITTY_WINDOW_ID) {
		notifyOSC99(title, body);
	} else {
		notifyOSC777(title, body);
	}
}

export default function (pi: ExtensionAPI) {
	let paneFocused = false;
	let stopTrackingFocus: (() => void) | undefined;

	pi.on("session_start", (_event, ctx) => {
		stopTrackingFocus?.();
		paneFocused = false;
		if (ctx.mode !== "tui" || !process.env.WT_SESSION) return;
		if (!process.stdin.isTTY || !process.stdout.isTTY) return;

		let enabledFocusReporting = false;
		const input = new StdinBuffer();
		input.on("data", (sequence) => {
			if (sequence === FOCUS_IN) paneFocused = true;
			if (sequence === FOCUS_OUT) paneFocused = false;

			// Fullscreen Pi already owns this mode. Only enable and later disable
			// it ourselves when the terminal reports that it was off (regular TUI).
			if (sequence === "\x1b[?1004;2$y" && !enabledFocusReporting) {
				enabledFocusReporting = true;
				process.stdout.write(ENABLE_FOCUS_REPORTING);
			}
		});

		// Fullscreen Pi consumes focus events before extension UI listeners run.
		// Observe stdin independently; StdinBuffer handles split reports and pastes.
		const onData = (data: string | Buffer) => input.process(data);
		process.stdin.on("data", onData);

		// Regular TUI must not insert protocol reports into the prompt editor.
		const unsubscribe = ctx.ui.onTerminalInput((data) => {
			const isFocusReport = data === FOCUS_IN || data === FOCUS_OUT;
			if (isFocusReport || FOCUS_REPORTING_REPLY.test(data)) return { consume: true };
		});

		stopTrackingFocus = () => {
			process.stdin.removeListener("data", onData);
			input.destroy();
			unsubscribe();
			if (enabledFocusReporting) process.stdout.write(DISABLE_FOCUS_REPORTING);
			paneFocused = false;
			stopTrackingFocus = undefined;
		};
		process.stdout.write(QUERY_FOCUS_REPORTING);
	});

	pi.on("input", (event) => {
		// A submitted human prompt establishes focus even before the first report.
		if (stopTrackingFocus && event.source === "interactive") paneFocused = true;
	});

	pi.on("session_shutdown", () => stopTrackingFocus?.());

	// `agent_end` fires after each low-level run; Pi may still retry, compact,
	// or continue with queued follow-ups. Notify only after the full run settles.
	pi.on("agent_settled", async () => {
		if (paneFocused) return;
		notify("Pi", "Ready for input");
	});
}

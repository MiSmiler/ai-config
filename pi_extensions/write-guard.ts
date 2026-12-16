/**
 * Ask before TUI write/edit calls outside the workspace, system temp or granted directories.
 * This is a guard against mistakes, not a sandbox. Shell commands are unaffected.
 */
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Pi's write/edit path resolver is not exported by the extension API.
export function resolveTarget(raw: string, cwd: string): string {
  let path = raw.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ").replace(/^@/, "");
  if (process.platform === "win32" && !path.includes("\\")) {
    const drive = path.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
    if (drive) path = `${drive[1].toUpperCase()}:/${drive[2] ?? ""}`;
  }
  if (path === "~") return homedir();
  if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\"))) {
    path = join(homedir(), path.slice(2));
  }
  if (path.startsWith("file://")) path = fileURLToPath(path);
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

export function canonicalTarget(path: string): string {
  // A write can create several missing directories. Stop at the first existing
  // entry, even a dangling link: realpath must fail rather than trust its parent.
  let existing = path;
  const missing: string[] = [];
  while (!lstatSync(existing, { throwIfNoEntry: false })) {
    const parent = dirname(existing);
    if (parent === existing) throw new Error(`Cannot resolve root: ${existing}`);
    missing.unshift(basename(existing));
    existing = parent;
  }
  return join(realpathSync.native(existing), ...missing);
}

export function contains(root: string, target: string): boolean {
  const path = relative(root, target);
  return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

export function isSystemTempTarget(target: string): boolean {
  const temp = tmpdir();
  if (!isAbsolute(temp)) return false;
  try {
    const root = realpathSync.native(temp);
    return root !== dirname(root) && contains(root, target);
  } catch {
    // An unavailable temp directory must not block unrelated writes.
    return false;
  }
}

export function loadAllowedDirs(cwd: string, warn: (message: string) => void): Set<string> {
  const file = join(cwd, ".pi", "write-guard.json");
  const roots = new Set<string>();
  let dirs: unknown;
  try {
    dirs = JSON.parse(readFileSync(file, "utf8"))?.allowedDirs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") warn(`${file}: ${error}`);
    return roots;
  }
  if (!Array.isArray(dirs) || !dirs.every(dir => typeof dir === "string" && dir.trim())) {
    warn(`${file}: expected allowedDirs to be an array of non-empty strings`);
    return roots;
  }

  for (const dir of dirs) {
    try {
      const root = realpathSync.native(resolveTarget(dir, cwd));
      if (root === dirname(root)) throw new Error("Cannot grant a filesystem root");
      if (!statSync(root).isDirectory()) throw new Error("Not a directory");
      roots.add(root);
    } catch (error) {
      warn(`${file}: skipping ${dir}: ${error}`);
    }
  }
  return roots;
}

function findRepo(folder: string): string | undefined {
  for (let dir = folder; dirname(dir) !== dir; dir = dirname(dir)) {
    if (existsSync(join(dir, ".jj")) || existsSync(join(dir, ".git"))) return dir;
  }
}

export function sessionChoices(target: string): Map<string, string> {
  const folder = dirname(target);
  const repo = findRepo(folder);
  const choices = new Map<string, string>();
  // Never offer a whole drive or filesystem as a session grant.
  if (folder !== repo && folder !== dirname(folder)) {
    choices.set(`Allow folder for session: ${folder}`, folder);
  }
  if (repo) choices.set(`Allow repo for session: ${repo}`, repo);
  return choices;
}

export default function (pi: ExtensionAPI) {
  let guardEnabled = true;
  let allowedDirs = new Set<string>();

  pi.on("session_start", (_event, ctx) => {
    guardEnabled = true;
    allowedDirs.clear();
    if (ctx.mode !== "tui" || !ctx.isProjectTrusted()) return;
    allowedDirs = loadAllowedDirs(ctx.cwd, message => ctx.ui.notify(message, "warning"));
  });

  pi.on("tool_call", async (event, ctx) => {
    if (!guardEnabled || ctx.mode !== "tui") return;
    if (event.toolName !== "write" && event.toolName !== "edit") return;
    const raw = event.input.path;
    if (typeof raw !== "string") return { block: true, reason: "Missing file path" };

    let target: string;
    try {
      target = canonicalTarget(resolveTarget(raw, ctx.cwd));
      if (contains(realpathSync.native(ctx.cwd), target) || isSystemTempTarget(target)) return;
      for (const root of allowedDirs) {
        if (contains(root, target)) return;
      }
    } catch (error) {
      return { block: true, reason: `Write Guard could not verify the file path: ${error}` };
    }

    const choices = sessionChoices(target);
    const choice = await ctx.ui.select(
      `Write Guard: ${event.toolName} outside workspace\nFile: ${target}\nCWD: ${ctx.cwd}`,
      ["Allow once", ...choices.keys(), "Deny"],
      { signal: ctx.signal, blockedKind: "permission" },
    );
    if (choice === "Allow once") return;
    const root = choice && choices.get(choice);
    if (!root) return { block: true, reason: "Write Guard: rejected by user" };
    allowedDirs.add(root);
  });

  pi.registerCommand("toggle-write-guard", {
    description: "Toggle write guard on/off",
    handler: async (_args, ctx) => {
      guardEnabled = !guardEnabled;
      ctx.ui.notify(`Write guard ${guardEnabled ? "enabled" : "disabled"}`, "info");
    },
  });
}

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, parse } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { canonicalTarget, contains, isSystemTempTarget, loadAllowedDirs, resolveTarget, sessionChoices } from "../write-guard.ts";

function tempDir(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "write-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return realpathSync.native(dir);
}

test("tool paths expand home, Unicode spaces and file URLs", () => {
  const file = join(homedir(), "a b");
  assert.equal(resolveTarget("@~/a\u202fb", tmpdir()), file);
  assert.equal(resolveTarget(pathToFileURL(file).href, tmpdir()), file);
  assert.throws(() => resolveTarget("file:///%zz", tmpdir()));
});

test("Windows shell paths preserve the target drive", { skip: process.platform !== "win32" }, () => {
  for (const prefix of ["/", "/mnt/", "/cygdrive/"]) {
    const file = resolveTarget(`${prefix}d/repo/file`, "C:/repo");
    assert.equal(file, "D:\\repo\\file");
    assert.ok(!contains("C:/repo", file));
  }
});

test("system temp allows new files but not links outside it", t => {
  const base = tempDir(t);
  assert.ok(isSystemTempTarget(canonicalTarget(join(base, "new", "file"))));
  const link = join(base, "link");
  symlinkSync(parse(base).root, link, process.platform === "win32" ? "junction" : "dir");
  assert.ok(!isSystemTempTarget(canonicalTarget(join(link, "write-guard-probe"))));
});

test("project grants resolve from cwd and deduplicate real directories", t => {
  const base = tempDir(t);
  const cwd = join(base, "workspace");
  const repo = join(base, "repo");
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  mkdirSync(repo);
  symlinkSync(repo, join(cwd, "alias"), process.platform === "win32" ? "junction" : "dir");
  const allowedDirs = ["../repo", "alias", repo, "missing", ".pi/write-guard.json", parse(base).root];
  writeFileSync(join(cwd, ".pi", "write-guard.json"), JSON.stringify({ allowedDirs }));
  const warnings: string[] = [];
  assert.deepEqual([...loadAllowedDirs(cwd, message => warnings.push(message))], [repo]);
  assert.equal(warnings.length, 3);
});

test("missing config is silent and malformed config grants nothing", t => {
  const cwd = tempDir(t);
  const warnings: string[] = [];
  const load = () => loadAllowedDirs(cwd, message => warnings.push(message));
  assert.equal(load().size, 0);
  assert.equal(warnings.length, 0);
  mkdirSync(join(cwd, ".pi"));
  for (const text of ["{", "null", "{}", '{"allowedDirs":["..",42]}', '{"allowedDirs":[" "]}']) {
    writeFileSync(join(cwd, ".pi", "write-guard.json"), text);
    assert.equal(load().size, 0);
    assert.equal(warnings.pop()?.includes("write-guard.json"), true);
  }
});

test("grants follow directory boundaries, not name prefixes", () => {
  const root = join(tmpdir(), "src");
  assert.ok(contains(root, join(root, "..backup", "file")));
  assert.ok(!contains(root, join(tmpdir(), "src-copy", "file")));
  assert.ok(!contains(root, tmpdir()));
});

test("offer the folder and nearest repo once, never the filesystem root", t => {
  const repo = tempDir(t);
  const inner = join(repo, "inner");
  mkdirSync(join(repo, ".jj"));
  mkdirSync(inner);
  writeFileSync(join(inner, ".git"), "gitdir: ../worktrees/inner");
  const roots = (dir: string) => [...sessionChoices(join(dir, "file")).values()].sort();
  assert.deepEqual(roots(join(inner, "src")), [inner, join(inner, "src")]);
  assert.deepEqual(roots(repo), [repo]);
  assert.deepEqual(roots(parse(repo).root), []);
});

test("resolve links before missing directories and reject dangling links", t => {
  const base = tempDir(t);
  const folder = join(base, "granted");
  const outside = join(base, "outside");
  const link = join(folder, "link");
  mkdirSync(folder);
  mkdirSync(outside);
  symlinkSync(outside, link, process.platform === "win32" ? "junction" : "dir");
  const file = join(link, "new", "deep", "file");
  assert.equal(canonicalTarget(file), join(outside, "new", "deep", "file"));
  rmSync(outside, { recursive: true });
  assert.throws(() => canonicalTarget(file));
});

test("macOS grants follow file links and volume-specific aliases", { skip: process.platform !== "darwin" }, t => {
  const base = tempDir(t);
  const folder = join(base, "Caf\u00e9");
  mkdirSync(folder);
  writeFileSync(join(folder, "file"), "example");
  symlinkSync(join(folder, "file"), join(base, "link"));
  const grant = canonicalTarget(folder);
  assert.ok(contains(grant, canonicalTarget(join(base, "link"))));
  for (const alias of [join(base, "caf\u00e9"), folder.normalize("NFD")]) {
    assert.equal(contains(grant, canonicalTarget(join(alias, "new"))), existsSync(alias));
  }
});

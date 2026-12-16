# pi_extensions

Source code for self-developed and forked pi coding-agent extensions.

These files are **not auto-loaded** from this directory. Install each extension
with one of the methods below.

## Testing personal extensions

Keep automated tests for mistakes that are hard to notice or reproduce by
hand. A small extension does not need a test suite by default. Prefer testing
its logic directly and checking dialogs and lifecycle behavior in Pi rather
than maintaining a mock host.

## Write Guard

`write-guard.ts` asks before a TUI `write` or `edit` targets a file outside the
working directory and the system temporary directory (`os.tmpdir()`).
Allow once, grant the displayed folder or nearest Git/jj
repository for this session, or deny with Esc. Links are checked against their
resolved targets. If the folder is the repository root, only the repo option
is shown. Filesystem roots cannot be granted for a session.

In a trusted project, grant persistent access to directories and their descendants
by creating `.pi/write-guard.json` in Pi's working directory:

```json
{
  "allowedDirs": ["../shared-tools"]
}
```

Relative paths start at the working directory, not `.pi/`. Absolute paths and
`~/` also work. No parent configs are searched. Invalid JSON or a malformed
`allowedDirs` array disables all configured grants. Missing directories, files
and filesystem roots are skipped with a warning. Untrusted projects cannot
load grants from this file.

`/toggle-write-guard` switches the guard off or on. Starting, resuming, forking
or reloading a session clears manual grants, turns the guard back on and reads
the configuration again. Use `/reload` after editing the file. Manual grants
are never written back. This is not a sandbox: it does not cover shell commands,
other tools or non-TUI modes.

- **Automated** — From `pi_extensions/`, run `node --test tests/write-guard.test.ts`
  with Node 24 on Windows and macOS. Tests cover path resolution, links and
  grant boundaries without loading Pi. Platform-specific cases skip elsewhere.
- **In Pi** — Use disposable sibling repos outside the workspace and system temp. Check that allowing once prompts
  again, a folder grant excludes siblings, and a repo grant excludes the other
  repo. Verify Esc rejects the edit and `/reload` restores protection and clears
  manual grants while keeping configured directories accessible.
- **After Pi upgrades** — Compare the paths shown by Write Guard with Pi's
  actual `write` and `edit` targets, especially for `~/`, file URLs and Windows
  shell paths. Pi 1.10.0 does not export its resolver, so local tests alone
  cannot detect changes in Pi's interpretation.

## Install methods

### Method 1: Place in the auto-discovery directory

The auto-discovery directory (`~/.pi/agent/extensions/`) picks up extensions
without any `settings.json` entry. Use this only if you want the extension
auto-discovered.

```bash
cp write-guard.ts ~/.pi/agent/extensions/
```

Then run `/reload` in pi. The extension is now available in all projects.

To test an extension without installing, use `pi -e`:

```bash
pi -e ./write-guard.ts
```

`-e` only loads the extension for that one run (temporary); it does not persist.

### Method 2: Configure in settings.json

Add the extension path to the `extensions` field of `settings.json`.

- Global: `~/.pi/agent/settings.json` (paths resolve relative to `~/.pi/agent`)
- Project: `.pi/settings.json` (paths resolve relative to `.pi`)

```json
{
  "extensions": [
    "/absolute/path/to/pi_extensions/write-guard.ts"
  ]
}
```

Absolute paths and `~` are supported. Then run `/reload` in pi.

Should an extension ever grow to multiple files, point the entry at its
**directory** rather than a single file: a directory entry resolves from
`package.json`'s `pi.extensions`, then falls back to `index.ts`/`index.js`.
Use an **absolute** path so the sibling imports and bundled assets resolve
correctly regardless of where pi is started.

> Note: project-local settings and extensions load only after the project is
> trusted. Prefer the global settings file or Method 1 unless the extension is
> meant for a single project.

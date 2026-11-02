# pi_extensions

Source code for self-developed pi coding-agent extensions.

These files are **not auto-loaded** from this directory. Install each extension
with one of the methods below.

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

## Extensions

| File | Description | Entry points |
|------|-------------|--------------|
| `write-guard.ts` | Confirm `write` / `edit` when the target file is outside the working directory | `/toggle-write-guard` |
| `proxy-status.ts` | Show `😸` in the bottom status area when `HTTP_PROXY` or `http_proxy` is non-empty | Session start |

### Proxy status

`proxy-status.ts` checks the Pi process environment once on session start,
including after `/reload`. It displays nothing when both variables are empty
or unset. It does not validate the proxy address, test connectivity, or change
proxy settings. Only interactive TUI mode displays the status.

To try it from the repository root:

```bash
pi -e ./pi_extensions/proxy-status.ts
```

Use either install method above with `proxy-status.ts` to load it persistently.

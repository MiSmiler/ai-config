# AI Config

My personal setup for the Pi coding agent, with skills, extensions, prompt templates, and themes I use in day-to-day development.

## Highlights

- **[Write Guard](./pi_extensions/README.md#write-guard)** — Ask before Pi’s `write` or `edit` tools modify files outside approved locations in the TUI. This is not a sandbox.
- **[Ask agy](./skills/utilities/ask-agy/SKILL.md)** — Delegate a read-only question or independent review to the Antigravity CLI.
- **[JJ Tidy](./skills/jj/jj-tidy/SKILL.md)** — Audit a Jujutsu stack and repair change boundaries or descriptions. Advance bookmarks only on request.
- **[Grilling](./skills/mattpocock/grilling/SKILL.md)** — Stress-test a plan through a series of focused questions. Adapted from [mattpocock/skills](./skills/mattpocock/README.md) (MIT).

## Try Write Guard

With Pi and Node.js installed, run these commands from the repository root:

```sh
pi -e ./pi_extensions/write-guard.ts              # Load the extension for one session
node --test pi_extensions/tests/write-guard.test.ts  # Run its tests
```

See the [extension guide](./pi_extensions/README.md) for installation and configuration.

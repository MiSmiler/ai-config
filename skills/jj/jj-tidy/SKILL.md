---
name: jj-tidy
description: Tidy pending jj changes into atomic history and advance the target bookmark.
disable-model-invocation: true
---

# Tidy `jj` changes

Run `scripts/jj_tidy.py` (relative to this skill directory) to finish linear runs in two calls (`inspect` → `apply`). Pass `--repo <path>` (outside cwd) and `--bookmark <name>` (when user-specified) to **both** `inspect` and `apply`.

## 1. Inspect

`python <skill-dir>/scripts/jj_tidy.py inspect [--bookmark <name>] [--repo <path>]`

- `empty` — stop and report nothing to tidy.
- `fallback_required` — read [`FALLBACK.md`](FALLBACK.md) for manual inspect/execute/verify, while still following Steps 2 and 4 below.
- `single_linear` / `multi_linear` — proceed to Step 2. Inspect individual `truncated_files` via `jj diff` only when needed to describe them accurately.

## 2. Plan

- Account for every file in `all_modified_files`; use `--single` only when all changes serve one atomic purpose.
- **Existing descriptions**: reuse when consistent with the diff; update when stale or combined.
- **Style**: match `style_samples` language and format; otherwise default to English Conventional Commits (`feat:`, `fix:`, `docs:`, `refactor:`, `chore:`).
- **Single atomic change**: proceed directly to Step 3.
- **Multiple atomic changes** (or mixed-topic files): list each planned change (scope, files/changes, proposed description), flag mixed-topic files for manual splitting, and end your turn to wait for user approval.

## 3. Apply

- **Single**: `python <skill-dir>/scripts/jj_tidy.py apply --single -m "<desc>"` (use `--desc-file <path>` for multi-line messages).
- **Multiple**: pass `--plan-file <path>` or `--plan-stdin` with JSON `{"mode":"by-change","groups":[{"changes":["<cid>"],"description":"..."}]}` (when existing change boundaries are clean) or `{"mode":"by-files","groups":[{"files":["path"],"description":"..."}]}` (to regroup across files).
- Confirm `status: "ok"` (`verified: true`) before reporting.
- If `apply` returns `rollback_failed`, stop immediately and report `error`, `restored_op_id`, and `rollback_error`.
- If `apply` returns `rejected`, unfixable `rolled_back`/`error`, or the approved plan includes mixed-topic files, read [`FALLBACK.md`](FALLBACK.md) and finish manually.

## 4. Report

Keep changes local; run `jj git push` only when requested. Report the final Change IDs, descriptions, and bookmark position.

Append a brief `jj_tidy.py` feedback note only when the run leaves the 2-call path or hits script friction (extra `jj` calls, missing/noisy output, `apply` errors).

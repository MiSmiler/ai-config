---
name: jj-tidy
description: Tidy pending jj changes into atomic history and advance the target bookmark.
disable-model-invocation: true
---

# Tidy `jj` changes

## 1. Inspect scope and history

1. Run `jj --no-pager log -r 'ancestors(@, 15)'` to locate the **base bookmark** (default: nearest ancestor bookmark on the current line, typically `main`, or the bookmark the user named) and sample recent commit style. If `<base>` has too few visible ancestors to infer style, also run `jj --no-pager log -r 'ancestors(<base>, 10)' --no-graph -T 'description.first_line() ++ "\n"'`.
2. Set the working range to `<base>..@`, excluding any trailing empty `@`. Stop and report if `<base>..@` has no non-empty changes.
3. Inspect `jj --no-pager diff -r '<base>..@'` (start with `--stat` and read per change or file if large) so every modified file is accounted for and any mixed-topic file is spotted.

## 2. Plan atomic changes

Partition `<base>..@` into the smallest set of **atomic** changes:

- **Single atomic change** (every modified file serves one single purpose): proceed directly to Step 3.
- **Multiple atomic changes** (edits span distinct purposes such as feature vs. refactor or code vs. docs, or any file mixes topics): present the plan and end your turn to wait for user approval before running write commands. List each planned change with its scope (topic and files) and proposed description, and flag mixed-topic files for the user to split manually.

**Description style**: match the sampled repo history's language and format. When no clear convention exists, default to English Conventional Commits (`feat:`, `fix:`, `docs:`, `refactor:`, `chore:`) with a concise first line and an optional brief body only when context is needed.

## 3. Execute in order

Pass `-m "<desc>"` (and explicit `<paths...>` on `split`) on every write command to keep it non-interactive.

1. **Squash / Split**:
   - Combine: `jj squash --from <revset> --into <target> -m "<desc>"`
   - Split by file: `jj split -r <rev> -m "<desc>" <paths...>`
2. **Abandon empty leftovers**: `jj abandon <empty-revs>` for redundant empty intermediate changes.
3. **Describe**: `jj describe -r <rev> -m "<desc>"` for every tidied change still needing its final description.
4. **Advance bookmark**: `jj bookmark set <bookmark> -r <latest-non-empty>` to point at the latest non-empty tidied change.
5. **Start fresh working copy**: run `jj new <bookmark>` unless `@` is already an empty child of `<bookmark>`, so subsequent edits start on a fresh change.

Keep changes local; run `jj git push` only when explicitly requested.

## 4. Verify and report

Run `jj --no-pager log -r '<base>..@ | <base> | <bookmark>'`. If Step 3 rewrote history (`squash`, `split`, or `abandon`), also run `jj --no-pager diff -r '<base>..<bookmark>' --stat`.

Verify:
- No unintended conflicts.
- Every tidied change carries its intended description.
- `<bookmark>` points to the latest non-empty change, and `@` is an empty change on top of `<bookmark>`.
- When history was rewritten, final `--stat` matches every modified file from the original `<base>..@`.

Report the final change list: Change IDs, descriptions, and bookmark position.

---
name: jj-tidy
description: Use when the user asks to clean up or optimize jj history. Group changes into atomic commits and advance the target bookmark.
---

# Tidy `jj` changes

If the target repo or intent to rewrite history is unclear, ask before writing. For review or commit-message requests, return advice or text only.

Aim for **two shell calls**: batch inspection, then batch writes and verification. Chain commands with `&&`, never parallelize writes, and start another call only when the next command depends on output. Target the same repo throughout (`-R <path>` on every `jj` command outside it).

## 1. Inspect

```sh
jj --no-pager log -r 'ancestors(@, 15)' -T 'if(current_working_copy || local_bookmarks, commit_id ++ "\n") ++ builtin_log_compact' &&
jj --no-pager log -r 'heads(ancestors(@) & bookmarks())+::@' --git
```

- Use the nearest local ancestor bookmark, or replace `heads(ancestors(@) & bookmarks())` with the user-specified bookmark. If the target is missing, ambiguous, at `@`, or not an ancestor, ask before proceeding.
- Record the full commit IDs of the bookmark (`<base>`) and `@` (`<tip>`). Extend the history if needed. Inspect `<base>..@`, ignoring a trailing empty `@`. If nothing non-empty remains, stop and report.
- Account for every modified file. For large patches, use `--stat` instead of `--git`, then inspect relevant changes or files with `jj --no-pager diff -r <rev> [paths...]`.

## 2. Plan

- Preserve useful change boundaries and accurate descriptions. Combine edits serving one purpose; separate unrelated work. Match recent descriptions in language and format, defaulting to English Conventional Commits.
- **One atomic result on a clean linear stack**: proceed directly.
- **Multiple results, mixed-topic files, merges, conflicts, or intervening bookmarks**: list the proposed groups, files, descriptions and risks. Flag files needing manual splitting. End the turn and wait for approval before writing.

## 3. Execute

Start **every write batch** by checking the inspected tip and bookmark. On mismatch, re-inspect and reconsider the plan. For a single undescribed non-empty `@` directly above the bookmark, with no regrouping:

```sh
test "$(jj --no-pager log --no-graph -r '@ | <bookmark>' -T 'commit_id ++ ":"')" = '<tip>:<base>:' &&
jj commit -m "<desc>" &&
jj bookmark set <bookmark> -r @-
```

For other stacks, keep the guard and replace the two writes below it. Use stable Change IDs:

1. Regroup only as needed: `jj squash --from <revset> --into <target> -m "<desc>"` or `jj split -r <rev> -m "<desc>" -- <paths...>`. Abandon only redundant empty changes.
2. Fill missing or stale descriptions with `jj describe -r <rev> -m "<desc>"`.
3. Run `jj bookmark set <bookmark> -r <last-tidied-change>`, then `jj new <bookmark>` unless `@` is already its empty child.

## 4. Verify and report

Append verification to the write batch:

- `jj --no-pager log -r '<base>::@'` — check descriptions, no conflicts, bookmark on the last tidied change, and an empty `@` directly above it.
- After squash, split, or abandon, `jj --no-pager diff --from <tip> --to <bookmark> --summary` must produce no output.

On failure, stop and report what changed. Otherwise report final Change IDs, descriptions, and bookmark position. Push only when explicitly requested.

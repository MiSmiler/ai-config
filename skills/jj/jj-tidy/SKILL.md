---
name: jj-tidy
description: Use when the user requests jj history cleanup or a final stack audit. Preserve coherent Changes, repair remaining issues, and advance a bookmark only on explicit request.
---

# Tidy `jj` changes

A tidy request authorizes targeted cleanup, not publication. For audits, reviews or message requests, report only. If the repo or intent is unclear, ask. Use `-R <path>` on every `jj` command outside the target repo. Serialize writes; stop on failure.

## 1. Inspect the stack

```sh
jj --no-pager status &&
jj --no-pager log -r 'ancestors(@, 15)' -T 'commit_id ++ "\n" ++ builtin_log_compact'
```

- Use the requested range or inspect changes after the nearest unambiguous local ancestor bookmark through `@`. A bookmark is a range hint, not permission to move it. If the default range is empty, report that; ask before widening it. Resolve ambiguous boundaries before writing.
- Record full commit IDs for the original tip and base, stable Change IDs for edits, and bookmark positions. Inspect each Change with `jj --no-pager diff -r <change>`; for large patches start with `--stat` then inspect relevant paths. Check descendants beyond the range for automatic rebases.

## 2. Audit by purpose

- Keep coherent Changes and accurate descriptions. Several useful Changes are a successful result. Check dependency order, mixed responsibilities, temporary fixes and missing descriptions. Ignore a trailing empty working copy. If nothing needs repair, skip rewrites.
- Never rewrite published or immutable history. Stop on conflicts. For user-authored or uncertain work, cross-task regrouping, merges, side branches, affected bookmarks or ambiguous splits, present the proposed boundaries, files and risks and wait for approval.

## 3. Repair only what needs repair

Recheck tip, base and bookmark positions against the inspected commit IDs before writing. On drift, re-inspect. Use Change IDs for mutable targets and refresh the graph after structural edits.

- Fold a fix into its owner with `jj squash --from <fix> --into <owner>` only if it works without later dependencies. Preserve the intended description with `-m`.
- Separate independent changes with `jj split -r <change> -m "<description>" -- <paths...>` when file boundaries suffice. Avoid moving unrelated hunks.
- Fill missing or stale descriptions with `jj describe -r <change> -m "<description>"`. Match recent conventions, defaulting to English Conventional Commits.
- Leave the working copy at the development tip. Do not create an empty child just for tidiness. Explicit abandonment requires separate authorization.

## 4. Verify and report

- Inspect `jj --no-pager status` and the resulting graph. Check descriptions, dependency order, affected descendants and conflicts. `jj --no-pager diff --from <original-tip-commit-id> --to @ --summary` must be empty. Run relevant checks after regrouping.
- Only if explicitly requested, verify the bookmark still points to the inspected ancestor, advance it with `jj bookmark set <bookmark> -r <last-tidied-change>` and confirm its position. Push requires a separate explicit request.
- Report final Change IDs, descriptions, validation and bookmark position. On failure, stop and report what changed and what remains unresolved.

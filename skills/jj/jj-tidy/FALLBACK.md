# Manual `jj-tidy` Fallback

Follow `SKILL.md` Steps 2 (Plan) and 4 (Report) throughout; use only the manual inspect, execute, and verify steps below.

## 1. Manual inspect

1. Reuse `base_bookmark`, `base_commit_id`, `style_samples`, and `fallback_reasons` already returned by `inspect`. Only run `jj --no-pager log -r 'ancestors(@, 15)'` (and `ancestors(<base>, 10)`) when base bookmark or style samples are missing. Ask the user if the target bookmark is missing or ambiguous.
2. Set the working range to `<base>..@`, excluding any trailing empty `@`. Stop and report if no non-empty changes exist.
3. Inspect `jj --no-pager diff -r '<base>..@'` (start with `--stat`, then read per change or file if large) so every modified file is accounted for and any mixed-topic file is spotted.
4. For non-linear history, conflicts, or multiple atomic changes, present the plan and end your turn to wait for user approval before running write commands.

## 2. Manual execute (in order)

Pass `-m "<desc>"` (and explicit `<paths...>` on `split`) on every write command to keep it non-interactive.

1. **Squash / Split**:
   - Combine: `jj squash --from <revset> --into <target> -m "<desc>"`
   - Split by file: `jj split -r <rev> -m "<desc>" <paths...>`
2. **Abandon empty leftovers**: `jj abandon <empty-revs>` for redundant empty intermediate changes.
3. **Describe**: `jj describe -r <rev> -m "<desc>"` for every tidied change still needing its final description.
4. **Advance bookmark**: `jj bookmark set <bookmark> -r <latest-non-empty>` to point at the latest non-empty tidied change.
5. **Start fresh working copy**: run `jj new <bookmark>` unless `@` is already an empty child of `<bookmark>`.

## 3. Manual verify

Run `jj --no-pager log -r '<base>..@ | <base> | <bookmark>'`. If history was rewritten (`squash`, `split`, or `abandon`), also run `jj --no-pager diff -r '<base>..<bookmark>' --stat`.

Verify:
- No unintended conflicts.
- Every tidied change carries its intended description.
- `<bookmark>` points to the latest non-empty change, and `@` is an empty change on top of `<bookmark>`.
- Final `--stat` matches every modified file from the original `<base>..@`.

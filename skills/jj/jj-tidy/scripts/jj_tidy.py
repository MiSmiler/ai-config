#!/usr/bin/env python3
"""Two-stage inspect/apply helper for the jj-tidy skill.

Compresses common linear jj-tidy workflows into two deterministic commands:
  - inspect: collects base bookmark, commit style samples, topology, and budgeted diffs
  - apply:   executes single / by-change / by-files plans with post-verification
             and automatic `jj op restore` rollback on any failure.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

RECORD_SEP = "\x1e"
FIELD_SEP = "\x1f"

DEFAULT_MAX_DIFF_LINES = 300
DEFAULT_MAX_DIFF_BYTES = 15360
STYLE_SAMPLE_LIMIT = 10

NOISY_FILENAMES = frozenset(
    {
        "cargo.lock",
        "pnpm-lock.yaml",
        "package-lock.json",
        "yarn.lock",
        "bun.lock",
        "bun.lockb",
        "poetry.lock",
        "uv.lock",
        "pipfile.lock",
        "composer.lock",
        "gemfile.lock",
        "flake.lock",
        "go.sum",
    }
)

NOISY_SUFFIXES = (
    ".min.js",
    ".min.css",
    ".map",
    ".png",
    ".jpg",
    ".jpeg",
    ".gif",
    ".webp",
    ".ico",
    ".pdf",
    ".zip",
    ".tar",
    ".gz",
    ".7z",
    ".woff",
    ".woff2",
    ".ttf",
    ".otf",
    ".exe",
    ".dll",
    ".so",
    ".dylib",
    ".bin",
    ".wasm",
    ".pyc",
)

COMMIT_TEMPLATE = (
    'change_id.short(12) ++ "'
    + FIELD_SEP
    + '" ++ change_id ++ "'
    + FIELD_SEP
    + '" ++ commit_id ++ "'
    + FIELD_SEP
    + '" ++ empty ++ "'
    + FIELD_SEP
    + '" ++ conflict ++ "'
    + FIELD_SEP
    + '" ++ current_working_copy ++ "'
    + FIELD_SEP
    + '" ++ parents.len() ++ "'
    + FIELD_SEP
    + '" ++ parents.map(|p| p.commit_id()).join(",") ++ "'
    + FIELD_SEP
    + '" ++ local_bookmarks.map(|b| b.name()).join(",") ++ "'
    + FIELD_SEP
    + '" ++ description ++ "'
    + RECORD_SEP
    + '"'
)


class TidyError(Exception):
    """Raised when a jj command, input file, or tidy invariant fails."""


def run_jj(args: list[str], repo: str | None = None, check: bool = True) -> str:
    """Run a non-interactive jj command and return stdout."""
    cmd = ["jj", "--no-pager", "--color=never"]
    if repo:
        cmd.extend(["-R", repo])
    cmd.extend(args)

    try:
        proc = subprocess.run(
            cmd,
            cwd=repo if repo else None,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
    except OSError as exc:
        raise TidyError(f"Failed to execute jj ({' '.join(cmd)}): {exc}") from exc

    if check and proc.returncode != 0:
        stderr = proc.stderr.strip() or proc.stdout.strip()
        raise TidyError(f"Command failed ({' '.join(cmd)}): {stderr}")
    return proc.stdout


def resolve_repo_root(repo: str | None) -> str:
    """Resolve the jj workspace root so all paths are consistently repo-relative."""
    root = run_jj(["workspace", "root"], repo=repo).strip()
    if not root:
        raise TidyError("Failed to resolve jj workspace root.")
    return root


def fileset_exact(path: str) -> str:
    """Format a repo-relative path as an exact jj root-file fileset expression."""
    escaped = path.replace("\\", "/").replace('"', '\\"')
    return f'root-file:"{escaped}"'


def revset_bookmark_exact(name: str) -> str:
    """Format a bookmark name as an exact jj bookmarks(...) revset expression."""
    escaped = name.replace("\\", "\\\\").replace('"', '\\"')
    return f'bookmarks(exact:"{escaped}")'


def get_current_op_id(repo: str | None) -> str:
    """Return the latest jj operation id for rollback snapshots."""
    out = run_jj(["op", "log", "-n", "1", "--no-graph", "-T", 'id ++ "\\n"'], repo=repo)
    op_id = out.strip().splitlines()[0].strip() if out.strip() else ""
    if not op_id:
        raise TidyError("Failed to read current jj operation id.")
    return op_id


def parse_commits(raw: str) -> list[dict[str, Any]]:
    """Parse delimited jj log output into commit dicts."""
    commits: list[dict[str, Any]] = []
    for record in raw.split(RECORD_SEP):
        if not record:
            continue
        parts = record.split(FIELD_SEP)
        if len(parts) != 10:
            raise TidyError(f"Unexpected jj log record format (got {len(parts)} fields).")

        (
            change_id_short,
            change_id,
            commit_id,
            empty_str,
            conflict_str,
            is_wc_str,
            parent_count_str,
            parent_ids_str,
            bookmarks_str,
            description,
        ) = parts

        commits.append(
            {
                "change_id": change_id_short,
                "change_id_full": change_id,
                "commit_id": commit_id,
                "empty": empty_str == "true",
                "conflict": conflict_str == "true",
                "is_wc": is_wc_str == "true",
                "parent_count": int(parent_count_str),
                "parent_ids": [p for p in parent_ids_str.split(",") if p],
                "local_bookmarks": [b for b in bookmarks_str.split(",") if b],
                "description": description.rstrip("\r\n"),
            }
        )
    return commits


def query_commits(
    revset: str, repo: str | None, reversed_order: bool = False
) -> list[dict[str, Any]]:
    """Query commits matching revset using the structured template."""
    args = ["log", "-r", revset, "--no-graph", "-T", COMMIT_TEMPLATE]
    if reversed_order:
        args.append("--reversed")
    raw = run_jj(args, repo=repo)
    return parse_commits(raw)


def resolve_base_bookmark(
    repo: str | None, explicit_bookmark: str | None
) -> tuple[str | None, dict[str, Any] | None, list[str], dict[str, Any]]:
    """Locate the base bookmark and its commit.

    Returns (bookmark_name, base_commit, fallback_reasons, details).
    """
    if explicit_bookmark:
        revset = f"{revset_bookmark_exact(explicit_bookmark)} & ancestors(@)"
        matches = query_commits(revset, repo=repo)
        if not matches:
            return (
                None,
                None,
                ["bookmark_not_ancestor_of_wc"],
                {"requested_bookmark": explicit_bookmark},
            )
        return explicit_bookmark, matches[0], [], {}

    heads = query_commits("heads(ancestors(@) & bookmarks())", repo=repo)
    if not heads:
        return None, None, ["no_base_bookmark"], {}

    if len(heads) > 1:
        candidates = [
            {"commit_id": c["commit_id"], "bookmarks": c["local_bookmarks"]}
            for c in heads
        ]
        return None, None, ["ambiguous_base_commits"], {"candidates": candidates}

    base_commit = heads[0]
    bookmarks = base_commit["local_bookmarks"]
    if len(bookmarks) == 1:
        return bookmarks[0], base_commit, [], {}

    if "main" in bookmarks:
        return (
            "main",
            base_commit,
            [],
            {"other_bookmarks_on_base": [b for b in bookmarks if b != "main"]},
        )
    if "master" in bookmarks:
        return (
            "master",
            base_commit,
            [],
            {"other_bookmarks_on_base": [b for b in bookmarks if b != "master"]},
        )

    return (
        None,
        base_commit,
        ["ambiguous_base_bookmarks"],
        {"candidate_bookmarks": bookmarks},
    )


def normalize_repo_path(path: str) -> str:
    """Normalize a repo-relative path to forward slashes without leading/duplicate slashes."""
    normalized = path.replace("\\", "/")
    return re.sub(r"/+", "/", normalized).lstrip("/")


def expand_rename_paths(rename_expr: str) -> list[str]:
    """Expand jj rename syntax like `dir/{old.py => new.py}` or `{ => sub}/a.py`."""
    expr = rename_expr.replace("\\", "/")
    match = re.match(r"^(.*)\{(.*) => (.*)\}(.*)$", expr)
    if match:
        prefix, old_part, new_part, suffix = match.groups()
        old_path = normalize_repo_path(prefix + old_part + suffix)
        new_path = normalize_repo_path(prefix + new_part + suffix)
        return [p for p in (old_path, new_path) if p]
    if " => " in expr:
        old_path, new_path = expr.split(" => ", 1)
        return [p for p in (normalize_repo_path(old_path), normalize_repo_path(new_path)) if p]
    norm = normalize_repo_path(expr)
    return [norm] if norm else []


def parse_summary_files(summary_output: str) -> list[str]:
    """Extract repo-relative file paths from `jj diff --summary` output."""
    files: list[str] = []
    seen: set[str] = set()
    for raw_line in summary_output.splitlines():
        line = raw_line.rstrip("\r\n")
        if len(line) < 3 or line[1] != " ":
            continue
        status = line[0]
        rest = line[2:]
        paths = expand_rename_paths(rest) if status == "R" else [normalize_repo_path(rest)]
        for path in paths:
            if path and path not in seen:
                seen.add(path)
                files.append(path)
    return files


def is_noisy_file(path: str) -> bool:
    """Return True for lockfiles and binary/generated assets whose patch is low-signal."""
    lower = path.replace("\\", "/").lower()
    basename = lower.rsplit("/", 1)[-1]
    if basename in NOISY_FILENAMES:
        return True
    return lower.endswith(NOISY_SUFFIXES)


def get_style_samples(base_commit_id: str, repo: str | None) -> list[str]:
    """Fetch up to STYLE_SAMPLE_LIMIT recent non-empty first lines from ancestors of base."""
    out = run_jj(
        [
            "log",
            "-r",
            f"ancestors({base_commit_id}, {STYLE_SAMPLE_LIMIT})",
            "--no-graph",
            "-T",
            'description.first_line() ++ "\\n"',
        ],
        repo=repo,
    )
    return [line.strip() for line in out.splitlines() if line.strip()]


def truncate_patch(
    patch: str, remaining_lines: int, remaining_bytes: int
) -> tuple[str, int, int, bool]:
    """Fit patch within remaining line/byte budgets.

    Returns (text, used_lines, used_bytes, was_truncated).
    """
    patch_lines = patch.splitlines()
    patch_bytes = len(patch.encode("utf-8"))
    fits_budget = len(patch_lines) <= remaining_lines and patch_bytes <= remaining_bytes
    if fits_budget:
        return patch, len(patch_lines), patch_bytes, False

    kept_lines: list[str] = []
    kept_bytes = 0
    for line in patch_lines[:remaining_lines]:
        line_bytes = len(line.encode("utf-8")) + 1
        if kept_bytes + line_bytes > remaining_bytes:
            break
        kept_lines.append(line)
        kept_bytes += line_bytes

    truncated_text = "\n".join(kept_lines + ["... [truncated]"])
    return truncated_text, len(kept_lines), kept_bytes, True


def collect_budgeted_diffs(
    non_empty_commits: list[dict[str, Any]],
    repo: str | None,
    max_lines: int,
    max_bytes: int,
) -> tuple[list[dict[str, Any]], list[str], list[str]]:
    """Collect per-change git diffs within line and byte budgets.

    Returns (change_diffs, skipped_noisy_files, truncated_files).
    """
    used_lines = 0
    used_bytes = 0
    budget_exhausted = False
    skipped_noisy: list[str] = []
    truncated_files: list[str] = []
    change_diffs: list[dict[str, Any]] = []

    for commit in non_empty_commits:
        inspect_files: list[str] = []
        for path in commit.get("files", []):
            if is_noisy_file(path):
                if path not in skipped_noisy:
                    skipped_noisy.append(path)
            else:
                inspect_files.append(path)

        file_patches: list[dict[str, Any]] = []
        for path in inspect_files:
            if budget_exhausted or used_lines >= max_lines or used_bytes >= max_bytes:
                budget_exhausted = True
                if path not in truncated_files:
                    truncated_files.append(path)
                continue

            patch = run_jj(
                ["diff", "-r", commit["commit_id"], "--git", "--", fileset_exact(path)],
                repo=repo,
            )
            text, delta_lines, delta_bytes, truncated = truncate_patch(
                patch, max_lines - used_lines, max_bytes - used_bytes
            )
            used_lines += delta_lines
            used_bytes += delta_bytes

            if truncated:
                # Stop spawning further jj diff calls once budget is hit.
                budget_exhausted = True
                if path not in truncated_files:
                    truncated_files.append(path)
            file_patches.append({"path": path, "truncated": truncated, "patch": text})

        change_diffs.append({"change_id": commit["change_id"], "files": file_patches})

    return change_diffs, skipped_noisy, truncated_files


def analyze_topology(
    repo: str | None, explicit_bookmark: str | None
) -> dict[str, Any]:
    """Analyze the current repo state and classify whether linear fast-path applies."""
    bookmark, base_commit, fallback_reasons, details = resolve_base_bookmark(
        repo, explicit_bookmark
    )
    if fallback_reasons or base_commit is None or bookmark is None:
        return {
            "mode": "fallback_required",
            "fallback_reasons": fallback_reasons,
            "fallback_details": details,
            "base_bookmark": bookmark,
            "base_commit_id": base_commit["commit_id"] if base_commit else None,
            "commits": [],
        }

    base_commit_id = base_commit["commit_id"]
    wc = query_commits("@", repo=repo)[0]

    if wc["commit_id"] == base_commit_id:
        if wc["empty"]:
            return {
                "mode": "empty",
                "fallback_reasons": [],
                "fallback_details": {},
                "base_bookmark": bookmark,
                "base_commit_id": base_commit_id,
                "commits": [],
            }
        return {
            "mode": "fallback_required",
            "fallback_reasons": ["wc_is_base_bookmark"],
            "fallback_details": {"wc_change_id": wc["change_id"]},
            "base_bookmark": bookmark,
            "base_commit_id": base_commit_id,
            "commits": [],
        }

    commits = query_commits(f"{base_commit_id}..@", repo=repo, reversed_order=True)
    non_empty = [c for c in commits if not c["empty"]]
    if not non_empty:
        return {
            "mode": "empty",
            "fallback_reasons": [],
            "fallback_details": {},
            "base_bookmark": bookmark,
            "base_commit_id": base_commit_id,
            "commits": commits,
        }

    reasons: list[str] = []
    extra_details: dict[str, Any] = dict(details)

    is_linear = True
    expected_parent = base_commit_id
    for commit in commits:
        has_single_expected_parent = (
            commit["parent_count"] == 1 and commit["parent_ids"] == [expected_parent]
        )
        if not has_single_expected_parent:
            is_linear = False
            break
        expected_parent = commit["commit_id"]

    if not is_linear:
        reasons.append("non_linear_history")

    conflicted = [c["change_id"] for c in commits if c["conflict"]]
    if conflicted:
        reasons.append("existing_conflicts")
        extra_details["conflicted_changes"] = conflicted

    extra_bookmarks = {
        c["change_id"]: c["local_bookmarks"]
        for c in commits
        if c["local_bookmarks"]
    }
    if extra_bookmarks:
        reasons.append("extra_bookmarks_in_range")
        extra_details["extra_bookmarks"] = extra_bookmarks

    if reasons:
        mode = "fallback_required"
    elif len(non_empty) == 1:
        mode = "single_linear"
    else:
        mode = "multi_linear"

    return {
        "mode": mode,
        "fallback_reasons": reasons,
        "fallback_details": extra_details,
        "base_bookmark": bookmark,
        "base_commit_id": base_commit_id,
        "commits": commits,
    }


def cmd_inspect(args: argparse.Namespace) -> int:
    """Run the read-only inspect phase and emit structured JSON."""
    repo = resolve_repo_root(args.repo)
    topo = analyze_topology(repo, args.bookmark)
    # Capture op_id after analyze_topology so any working-copy auto-snapshot is included.
    pre_op_id = get_current_op_id(repo)

    result: dict[str, Any] = {
        "mode": topo["mode"],
        "fallback_reasons": topo["fallback_reasons"],
        "fallback_details": topo["fallback_details"],
        "base_bookmark": topo["base_bookmark"],
        "base_commit_id": topo["base_commit_id"],
        "pre_op_id": pre_op_id,
    }

    if topo["mode"] in ("empty", "fallback_required"):
        if topo["base_commit_id"]:
            result["style_samples"] = get_style_samples(topo["base_commit_id"], repo)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0

    base_commit_id = topo["base_commit_id"]
    commits = topo["commits"]
    non_empty = [c for c in commits if not c["empty"]]

    for commit in non_empty:
        summary = run_jj(["diff", "-r", commit["commit_id"], "--summary"], repo=repo)
        commit["files"] = parse_summary_files(summary)

    total_stat = run_jj(["diff", "-r", f"{base_commit_id}..@", "--stat"], repo=repo).strip()
    total_summary = run_jj(["diff", "-r", f"{base_commit_id}..@", "--summary"], repo=repo)
    all_files = parse_summary_files(total_summary)

    change_diffs, skipped_noisy, truncated_files = collect_budgeted_diffs(
        non_empty,
        repo=repo,
        max_lines=args.max_diff_lines,
        max_bytes=args.max_diff_bytes,
    )

    result.update(
        {
            "style_samples": get_style_samples(base_commit_id, repo),
            "changes": [
                {
                    "change_id": c["change_id"],
                    "empty": c["empty"],
                    "is_wc": c["is_wc"],
                    "description": c["description"],
                    "files": c.get("files", []),
                }
                for c in commits
            ],
            "all_modified_files": all_files,
            "total_stat": total_stat,
            "diffs": change_diffs,
            "skipped_noisy_files": skipped_noisy,
            "truncated_files": truncated_files,
        }
    )

    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


def compute_diff_hash(revset: str, repo: str | None) -> str:
    """Hash the canonical git diff for revset to verify zero net content drift."""
    diff_text = run_jj(["diff", "-r", revset, "--git"], repo=repo)
    return hashlib.sha256(diff_text.encode("utf-8")).hexdigest()


def load_apply_plan(args: argparse.Namespace) -> dict[str, Any]:
    """Load the apply plan from --single flags, --plan-file, or --plan-stdin."""
    if args.single:
        if args.desc_file:
            try:
                desc = Path(args.desc_file).read_text(encoding="utf-8").strip()
            except OSError as exc:
                raise TidyError(f"Failed to read --desc-file '{args.desc_file}': {exc}") from exc
        elif args.message is not None:
            desc = args.message.strip()
        else:
            raise TidyError("--single requires -m/--message or --desc-file.")
        if not desc:
            raise TidyError("Description cannot be empty.")
        return {"mode": "single", "description": desc}

    if args.plan_file:
        try:
            raw = Path(args.plan_file).read_text(encoding="utf-8")
        except OSError as exc:
            raise TidyError(f"Failed to read --plan-file '{args.plan_file}': {exc}") from exc
    elif args.plan_stdin:
        raw = sys.stdin.read()
    else:
        raise TidyError("Provide --single, --plan-file, or --plan-stdin.")

    try:
        plan = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise TidyError(f"Invalid plan JSON: {exc}") from exc

    if not isinstance(plan, dict) or plan.get("mode") not in ("single", "by-change", "by-files"):
        raise TidyError("Plan must be a JSON object with mode in {'single', 'by-change', 'by-files'}.")
    return plan


def validate_by_change_plan(
    plan: dict[str, Any], commits: list[dict[str, Any]]
) -> list[tuple[list[str], str]]:
    """Validate and normalize a by-change plan before any jj writes."""
    groups = plan.get("groups")
    if not isinstance(groups, list) or not groups:
        raise TidyError("by-change plan requires a non-empty 'groups' list.")

    non_empty = [c for c in commits if not c["empty"]]
    topo_index = {c["change_id"]: idx for idx, c in enumerate(non_empty)}
    expected_ids = set(topo_index)
    full_to_short = {c["change_id_full"]: c["change_id"] for c in non_empty}

    seen_ids: set[str] = set()
    normalized_groups: list[tuple[list[str], str]] = []
    for idx, group in enumerate(groups):
        if not isinstance(group, dict):
            raise TidyError(f"by-change group[{idx}] must be an object.")
        raw_changes = group.get("changes")
        desc = str(group.get("description", "")).strip()
        if not isinstance(raw_changes, list) or not raw_changes or not desc:
            raise TidyError(f"by-change group[{idx}] needs non-empty 'changes' and 'description'.")

        group_ids: list[str] = []
        for cid in raw_changes:
            resolved = full_to_short.get(cid, cid)
            if resolved not in expected_ids:
                raise TidyError(f"Unknown or empty change_id in plan: {cid}")
            if resolved in seen_ids:
                raise TidyError(f"Duplicate change_id in plan: {resolved}")
            seen_ids.add(resolved)
            group_ids.append(resolved)

        # Sort oldest-to-newest so target_id is always the earliest commit in the group.
        group_ids.sort(key=lambda cid: topo_index[cid])
        normalized_groups.append((group_ids, desc))

    missing = expected_ids - seen_ids
    if missing:
        raise TidyError(f"by-change plan omits non-empty changes: {sorted(missing)}")

    return normalized_groups


def validate_by_files_plan(
    plan: dict[str, Any], base_commit_id: str, repo: str | None
) -> list[tuple[list[str], str]]:
    """Validate and normalize a by-files plan before any jj writes."""
    groups = plan.get("groups")
    if not isinstance(groups, list) or not groups:
        raise TidyError("by-files plan requires a non-empty 'groups' list.")

    summary = run_jj(["diff", "-r", f"{base_commit_id}..@", "--summary"], repo=repo)
    expected_files = set(parse_summary_files(summary))

    seen_files: set[str] = set()
    normalized_groups: list[tuple[list[str], str]] = []
    for idx, group in enumerate(groups):
        if not isinstance(group, dict):
            raise TidyError(f"by-files group[{idx}] must be an object.")
        files = group.get("files")
        desc = str(group.get("description", "")).strip()
        if not isinstance(files, list) or not files or not desc:
            raise TidyError(f"by-files group[{idx}] needs non-empty 'files' and 'description'.")

        clean_files: list[str] = []
        for path in files:
            norm = normalize_repo_path(str(path))
            if norm not in expected_files:
                raise TidyError(f"File in plan is not modified in range: {norm}")
            if norm in seen_files:
                raise TidyError(f"File appears in multiple groups: {norm}")
            seen_files.add(norm)
            clean_files.append(norm)
        normalized_groups.append((clean_files, desc))

    missing = expected_files - seen_files
    if missing:
        raise TidyError(f"by-files plan omits modified files: {sorted(missing)}")

    return normalized_groups


def abandon_redundant_empties(base_commit_id: str, repo: str | None) -> str:
    """Abandon all empty commits in base..@ except a single trailing empty @ on top.

    Returns the change_id of the latest non-empty commit.
    """
    commits = query_commits(f"{base_commit_id}..@", repo=repo, reversed_order=True)
    non_empty = [c for c in commits if not c["empty"]]
    if not non_empty:
        raise TidyError("No non-empty changes remain after rewriting.")

    latest_non_empty = non_empty[-1]
    to_abandon: list[str] = []
    for commit in commits:
        if not commit["empty"]:
            continue
        is_clean_trailing_wc = (
            commit["is_wc"] and commit["parent_ids"] == [latest_non_empty["commit_id"]]
        )
        if not is_clean_trailing_wc:
            to_abandon.append(commit["change_id"])

    if to_abandon:
        run_jj(["abandon", *to_abandon], repo=repo)

    return latest_non_empty["change_id"]


def finalize_bookmark_and_wc(
    bookmark: str, latest_change_id: str, repo: str | None
) -> None:
    """Point bookmark at latest_change_id and ensure @ is a fresh empty child on top."""
    run_jj(["bookmark", "set", bookmark, "-r", latest_change_id], repo=repo)

    wc = query_commits("@", repo=repo)[0]
    target = query_commits(latest_change_id, repo=repo)[0]
    already_fresh_wc = wc["empty"] and wc["parent_ids"] == [target["commit_id"]]
    if not already_fresh_wc:
        run_jj(["new", bookmark], repo=repo)


def execute_single(
    desc: str,
    commits: list[dict[str, Any]],
    base_commit_id: str,
    bookmark: str,
    repo: str | None,
) -> None:
    """Collapse all linear changes into one atomic change."""
    non_empty = [c for c in commits if not c["empty"]]
    target = non_empty[0]

    if len(non_empty) > 1:
        others_revset = " | ".join(c["change_id"] for c in non_empty[1:])
        run_jj(
            ["squash", "--from", others_revset, "--into", target["change_id"], "-m", desc],
            repo=repo,
        )
    elif target["description"].strip() != desc:
        run_jj(["describe", "-r", target["change_id"], "-m", desc], repo=repo)

    latest_id = abandon_redundant_empties(base_commit_id, repo)
    finalize_bookmark_and_wc(bookmark, latest_id, repo)


def execute_by_change(
    normalized_groups: list[tuple[list[str], str]],
    commits: list[dict[str, Any]],
    base_commit_id: str,
    bookmark: str,
    repo: str | None,
) -> None:
    """Group and describe changes by existing change_id boundaries."""
    by_id = {c["change_id"]: c for c in commits if not c["empty"]}

    for group_ids, desc in normalized_groups:
        target_id = group_ids[0]
        if len(group_ids) > 1:
            others_revset = " | ".join(group_ids[1:])
            run_jj(
                ["squash", "--from", others_revset, "--into", target_id, "-m", desc],
                repo=repo,
            )
        elif by_id[target_id]["description"].strip() != desc:
            run_jj(["describe", "-r", target_id, "-m", desc], repo=repo)

    latest_id = abandon_redundant_empties(base_commit_id, repo)
    finalize_bookmark_and_wc(bookmark, latest_id, repo)


def execute_by_files(
    normalized_groups: list[tuple[list[str], str]],
    commits: list[dict[str, Any]],
    base_commit_id: str,
    bookmark: str,
    repo: str | None,
) -> None:
    """Squash the linear range and split cleanly into disjoint file groups."""
    non_empty = [c for c in commits if not c["empty"]]
    combined_id = non_empty[0]["change_id"]
    last_desc = normalized_groups[-1][1]
    if len(non_empty) > 1:
        others_revset = " | ".join(c["change_id"] for c in non_empty[1:])
        run_jj(
            ["squash", "--from", others_revset, "--into", combined_id, "-m", last_desc],
            repo=repo,
        )

    remainder_id = combined_id
    for group_files, desc in normalized_groups[:-1]:
        run_jj(
            [
                "split",
                "-r",
                remainder_id,
                "-m",
                desc,
                "--",
                *(fileset_exact(p) for p in group_files),
            ],
            repo=repo,
        )
        # Track the newest non-empty commit as the remaining unsplit change.
        current = query_commits(f"{base_commit_id}..@", repo=repo, reversed_order=True)
        current_non_empty = [c for c in current if not c["empty"]]
        remainder_id = current_non_empty[-1]["change_id"]

    run_jj(["describe", "-r", remainder_id, "-m", last_desc], repo=repo)

    latest_id = abandon_redundant_empties(base_commit_id, repo)
    finalize_bookmark_and_wc(bookmark, latest_id, repo)


def verify_post_state(
    base_commit_id: str,
    bookmark: str,
    before_diff_hash: str,
    repo: str | None,
) -> dict[str, Any]:
    """Verify all post-tidy invariants and return summary metadata."""
    bm_commits = query_commits(revset_bookmark_exact(bookmark), repo=repo)
    if len(bm_commits) != 1:
        raise TidyError(
            f"Expected bookmark '{bookmark}' to point to 1 commit, got {len(bm_commits)}."
        )
    bm_commit = bm_commits[0]

    tidied = query_commits(
        f"{base_commit_id}..{bm_commit['commit_id']}", repo=repo, reversed_order=True
    )
    if not tidied:
        raise TidyError("No tidied commits found between base and bookmark.")

    for commit in tidied:
        if commit["conflict"]:
            raise TidyError(f"Conflict introduced in change {commit['change_id']}.")
        if commit["empty"]:
            raise TidyError(
                f"Unexpected empty change {commit['change_id']} left before bookmark."
            )
        if not commit["description"].strip():
            raise TidyError(f"Tidied change {commit['change_id']} has an empty description.")

    wc = query_commits("@", repo=repo)[0]
    if not wc["empty"] or wc["parent_ids"] != [bm_commit["commit_id"]]:
        raise TidyError("Working copy @ is not a clean empty child of the target bookmark.")

    after_diff_hash = compute_diff_hash(f"{base_commit_id}..{bm_commit['commit_id']}", repo)
    if after_diff_hash != before_diff_hash:
        raise TidyError("Net diff hash changed after tidy; aborting to prevent content drift.")

    stat = run_jj(
        ["diff", "-r", f"{base_commit_id}..{bm_commit['commit_id']}", "--stat"], repo=repo
    ).strip()
    return {
        "bookmark": bookmark,
        "bookmark_change_id": bm_commit["change_id"],
        "wc_change_id": wc["change_id"],
        "changes": [
            {
                "change_id": c["change_id"],
                "description": c["description"],
            }
            for c in tidied
        ],
        "stat": stat,
    }


def cmd_apply(args: argparse.Namespace) -> int:
    """Execute a tidy plan atomically with automatic rollback on failure."""
    repo = resolve_repo_root(args.repo)
    plan = load_apply_plan(args)
    topo = analyze_topology(repo, args.bookmark)

    if topo["mode"] not in ("single_linear", "multi_linear"):
        print(
            json.dumps(
                {
                    "status": "rejected",
                    "mode": topo["mode"],
                    "fallback_reasons": topo["fallback_reasons"],
                    "fallback_details": topo["fallback_details"],
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 2

    base_commit_id = topo["base_commit_id"]
    bookmark = topo["base_bookmark"]
    commits = topo["commits"]

    # Validate plan completely before entering the write/rollback section.
    mode = plan["mode"]
    single_desc = ""
    change_groups: list[tuple[list[str], str]] = []
    file_groups: list[tuple[list[str], str]] = []
    if mode == "single":
        single_desc = str(plan.get("description", "")).strip()
        if not single_desc:
            raise TidyError("single plan requires a non-empty 'description'.")
    elif mode == "by-change":
        change_groups = validate_by_change_plan(plan, commits)
    elif mode == "by-files":
        file_groups = validate_by_files_plan(plan, base_commit_id, repo)
    else:
        raise TidyError(f"Unsupported apply mode: {mode}")

    before_diff_hash = compute_diff_hash(f"{base_commit_id}..@", repo)
    # Sample pre_op_id AFTER analyze_topology and diff so unsnapshotted edits are preserved on rollback.
    pre_op_id = get_current_op_id(repo)

    try:
        if mode == "single":
            execute_single(single_desc, commits, base_commit_id, bookmark, repo)
        elif mode == "by-change":
            execute_by_change(change_groups, commits, base_commit_id, bookmark, repo)
        elif mode == "by-files":
            execute_by_files(file_groups, commits, base_commit_id, bookmark, repo)

        summary = verify_post_state(base_commit_id, bookmark, before_diff_hash, repo)
    except Exception as exc:
        rollback_error = None
        try:
            run_jj(["op", "restore", pre_op_id], repo=repo)
        except Exception as restore_exc:
            rollback_error = str(restore_exc)

        payload: dict[str, Any] = {
            "status": "rolled_back" if rollback_error is None else "rollback_failed",
            "error": str(exc),
            "restored_op_id": pre_op_id,
        }
        if rollback_error:
            payload["rollback_error"] = rollback_error
        print(json.dumps(payload, ensure_ascii=False, indent=2))
        return 1

    print(
        json.dumps(
            {
                "status": "ok",
                "verified": True,
                **summary,
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Inspect and apply linear jj-tidy plans.")
    subparsers = parser.add_subparsers(dest="command", required=True)

    inspect_p = subparsers.add_parser("inspect", help="Inspect pending changes and emit JSON.")
    inspect_p.add_argument("--bookmark", help="Explicit base bookmark name.")
    inspect_p.add_argument("--repo", help="Path to jj repository (defaults to cwd).")
    inspect_p.add_argument("--max-diff-lines", type=int, default=DEFAULT_MAX_DIFF_LINES)
    inspect_p.add_argument("--max-diff-bytes", type=int, default=DEFAULT_MAX_DIFF_BYTES)
    inspect_p.set_defaults(func=cmd_inspect)

    apply_p = subparsers.add_parser(
        "apply", help="Apply a tidy plan with verification and rollback."
    )
    apply_p.add_argument("--bookmark", help="Explicit base bookmark name.")
    apply_p.add_argument("--repo", help="Path to jj repository (defaults to cwd).")
    apply_p.add_argument(
        "--single", action="store_true", help="Collapse range into one atomic change."
    )
    apply_p.add_argument("-m", "--message", help="Commit description for --single mode.")
    apply_p.add_argument(
        "--desc-file", help="Path to UTF-8 file containing description for --single."
    )
    apply_p.add_argument("--plan-file", help="Path to JSON plan file for any mode.")
    apply_p.add_argument("--plan-stdin", action="store_true", help="Read JSON plan from stdin.")
    apply_p.set_defaults(func=cmd_apply)

    return parser


def main(argv: list[str] | None = None) -> int:
    # Ensure UTF-8 stdio on Windows regardless of console codepage.
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8")

    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except TidyError as exc:
        print(json.dumps({"status": "error", "error": str(exc)}, ensure_ascii=False, indent=2))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

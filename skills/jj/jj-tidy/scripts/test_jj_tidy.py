#!/usr/bin/env python3
"""Automated integration tests for jj_tidy.py against real temporary jj repos."""

from __future__ import annotations

import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "jj_tidy.py"


def run_jj(repo: Path, *args: str) -> str:
    proc = subprocess.run(
        ["jj", "--no-pager", "--color=never", "-R", str(repo), *args],
        cwd=str(repo),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    if proc.returncode != 0:
        raise AssertionError(f"jj {' '.join(args)} failed: {proc.stderr or proc.stdout}")
    return proc.stdout


def run_script(
    repo: Path, *args: str, stdin_text: str | None = None, cwd: Path | None = None
) -> tuple[int, dict]:
    cmd = [sys.executable, str(SCRIPT), *args]
    if cwd is None:
        cmd.extend(["--repo", str(repo)])
    proc = subprocess.run(
        cmd,
        cwd=str(cwd) if cwd else None,
        input=stdin_text,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    try:
        payload = json.loads(proc.stdout)
    except json.JSONDecodeError as exc:
        raise AssertionError(
            f"Non-JSON output (rc={proc.returncode}): stdout={proc.stdout!r}, stderr={proc.stderr!r}"
        ) from exc
    return proc.returncode, payload


class JjTidyTestBase(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.repo = Path(self._tmp.name) / "repo"
        self.repo.mkdir()
        subprocess.run(
            ["jj", "--no-pager", "--color=never", "git", "init", str(self.repo)],
            check=True,
            capture_output=True,
            text=True,
        )
        run_jj(self.repo, "config", "set", "--repo", "user.name", "Test User")
        run_jj(self.repo, "config", "set", "--repo", "user.email", "test@example.com")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def init_main_base(self) -> None:
        (self.repo / "README.md").write_text("# Demo\n", encoding="utf-8")
        run_jj(self.repo, "describe", "-m", "chore: initial commit")
        run_jj(self.repo, "bookmark", "create", "main", "-r", "@")
        run_jj(self.repo, "new", "main")


class TestJjTidy(JjTidyTestBase):
    def test_empty_nothing_to_tidy_and_apply_rejected(self) -> None:
        self.init_main_base()
        rc, data = run_script(self.repo, "inspect")
        self.assertEqual(rc, 0)
        self.assertEqual(data["mode"], "empty")
        self.assertEqual(data["base_bookmark"], "main")

        rc, rejected = run_script(self.repo, "apply", "--single", "-m", "chore: noop")
        self.assertEqual(rc, 2)
        self.assertEqual(rejected["status"], "rejected")

    def test_single_undescribed_change_fast_path(self) -> None:
        self.init_main_base()
        (self.repo / "hello.py").write_text("print('hi')\n", encoding="utf-8")

        rc, info = run_script(self.repo, "inspect")
        self.assertEqual(rc, 0)
        self.assertEqual(info["mode"], "single_linear")
        self.assertEqual(info["style_samples"], ["chore: initial commit"])
        self.assertEqual(info["all_modified_files"], ["hello.py"])
        self.assertTrue(info["diffs"][0]["files"][0]["patch"])

        rc, applied = run_script(
            self.repo, "apply", "--single", "-m", "feat: add hello script"
        )
        self.assertEqual(rc, 0)
        self.assertEqual(applied["status"], "ok")
        self.assertTrue(applied["verified"])
        self.assertEqual(len(applied["changes"]), 1)
        self.assertEqual(applied["changes"][0]["description"], "feat: add hello script")

        rc, after = run_script(self.repo, "inspect")
        self.assertEqual(rc, 0)
        self.assertEqual(after["mode"], "empty")

    def test_single_described_with_trailing_empty_wc_reuses_wc(self) -> None:
        self.init_main_base()
        (self.repo / "a.txt").write_text("one\n", encoding="utf-8")
        run_jj(self.repo, "describe", "-m", "docs: add a")
        run_jj(self.repo, "new")
        wc_before = run_jj(
            self.repo, "log", "-r", "@", "--no-graph", "-T", "change_id.short(12)"
        ).strip()

        rc, info = run_script(self.repo, "inspect")
        self.assertEqual(rc, 0)
        self.assertEqual(info["mode"], "single_linear")
        self.assertEqual(info["changes"][0]["description"], "docs: add a")

        rc, applied = run_script(self.repo, "apply", "--single", "-m", "docs: add a")
        self.assertEqual(rc, 0)
        self.assertEqual(applied["wc_change_id"], wc_before)

    def test_multi_linear_with_intermediate_empty_collapsed_to_single(self) -> None:
        self.init_main_base()
        (self.repo / "a.txt").write_text("a1\n", encoding="utf-8")
        run_jj(self.repo, "new")  # intermediate empty change
        run_jj(self.repo, "new")
        (self.repo / "b.txt").write_text("b1\n", encoding="utf-8")
        run_jj(self.repo, "new")  # trailing empty @

        rc, info = run_script(self.repo, "inspect")
        self.assertEqual(rc, 0)
        self.assertEqual(info["mode"], "multi_linear")

        rc, applied = run_script(self.repo, "apply", "--single", "-m", "feat: add a and b")
        self.assertEqual(rc, 0)
        self.assertEqual(applied["status"], "ok")
        self.assertEqual(len(applied["changes"]), 1)
        self.assertEqual((self.repo / "a.txt").read_text(encoding="utf-8"), "a1\n")
        self.assertEqual((self.repo / "b.txt").read_text(encoding="utf-8"), "b1\n")

    def test_by_change_preserves_same_file_separation_and_normalizes_order(self) -> None:
        self.init_main_base()
        (self.repo / "shared.py").write_text("x = 1\n", encoding="utf-8")
        run_jj(self.repo, "new")
        (self.repo / "shared.py").write_text("x = 1\ny = 2\n", encoding="utf-8")
        run_jj(self.repo, "new")
        (self.repo / "extra.py").write_text("z = 3\n", encoding="utf-8")

        rc, info = run_script(self.repo, "inspect")
        self.assertEqual(rc, 0)
        cids = [c["change_id"] for c in info["changes"] if not c["empty"]]
        self.assertEqual(len(cids), 3)

        # Intentionally pass [cids[2], cids[1]] in reverse order to verify topological normalization.
        plan = {
            "mode": "by-change",
            "groups": [
                {"changes": [cids[0]], "description": "feat: 添加 x"},
                {"changes": [cids[2], cids[1]], "description": "feat: 添加 y 与 extra"},
            ],
        }
        rc, applied = run_script(self.repo, "apply", "--plan-stdin", stdin_text=json.dumps(plan, ensure_ascii=False))
        self.assertEqual(rc, 0)
        self.assertEqual(applied["status"], "ok")
        self.assertEqual(len(applied["changes"]), 2)
        self.assertEqual(applied["changes"][0]["change_id"], cids[0])
        self.assertEqual(applied["changes"][1]["change_id"], cids[1])
        self.assertEqual(applied["changes"][1]["description"], "feat: 添加 y 与 extra")

    def test_by_files_multi_source_commits_into_three_groups(self) -> None:
        self.init_main_base()
        (self.repo / "code.py").write_text("def f():\n    return 1\n", encoding="utf-8")
        (self.repo / "notes.md").write_text("# Notes\n", encoding="utf-8")
        run_jj(self.repo, "new")
        (self.repo / "test_code.py").write_text("assert True\n", encoding="utf-8")
        (self.repo / "my doc.txt").write_text("spaced file\n", encoding="utf-8")

        plan = {
            "mode": "by-files",
            "groups": [
                {"files": ["code.py", "test_code.py"], "description": "feat: implement f"},
                {"files": ["notes.md"], "description": "docs: add notes"},
                {"files": ["my doc.txt"], "description": "docs: add spaced doc"},
            ],
        }
        plan_file = Path(self._tmp.name) / "plan.json"
        plan_file.write_text(json.dumps(plan), encoding="utf-8")

        rc, applied = run_script(self.repo, "apply", "--plan-file", str(plan_file))
        self.assertEqual(rc, 0)
        self.assertEqual(applied["status"], "ok")
        self.assertEqual(
            [c["description"] for c in applied["changes"]],
            ["feat: implement f", "docs: add notes", "docs: add spaced doc"],
        )

    def test_renames_across_root_and_subdir_and_deletions(self) -> None:
        self.init_main_base()
        (self.repo / "root_move.py").write_text("print('root')\n", encoding="utf-8")
        sub = self.repo / "sub"
        sub.mkdir()
        (sub / "sub_move.py").write_text("print('sub')\n", encoding="utf-8")
        (self.repo / "obsolete.txt").write_text("bye\n", encoding="utf-8")
        run_jj(self.repo, "describe", "-m", "chore: seed files")
        run_jj(self.repo, "bookmark", "set", "main", "-r", "@")
        run_jj(self.repo, "new", "main")

        # Move root -> sub, sub -> root, and delete obsolete.txt
        (self.repo / "root_move.py").rename(sub / "root_move.py")
        (sub / "sub_move.py").rename(self.repo / "sub_move.py")
        (self.repo / "obsolete.txt").unlink()

        # Also test invoking from inside a subdirectory without --repo
        rc, info = run_script(self.repo, "inspect", cwd=sub)
        self.assertEqual(rc, 0)
        self.assertEqual(info["mode"], "single_linear")
        self.assertIn("sub/root_move.py", info["all_modified_files"])
        self.assertIn("sub_move.py", info["all_modified_files"])
        self.assertIn("obsolete.txt", info["all_modified_files"])

        desc_file = Path(self._tmp.name) / "desc.txt"
        desc_file.write_text("refactor: 重组目录并删除旧文件\n\n多行说明。", encoding="utf-8")
        rc, applied = run_script(
            self.repo, "apply", "--single", "--desc-file", str(desc_file), cwd=sub
        )
        self.assertEqual(rc, 0)
        self.assertEqual(applied["status"], "ok")
        self.assertIn("多行说明。", applied["changes"][0]["description"])

    def test_noisy_lockfile_skipped_and_large_diff_truncated(self) -> None:
        self.init_main_base()
        (self.repo / "Cargo.lock").write_text("lock\n" * 50, encoding="utf-8")
        (self.repo / "big.py").write_text(
            "\n".join(f"line_{i} = {i}" for i in range(60)) + "\n", encoding="utf-8"
        )
        (self.repo / "big2.py").write_text("z = 1\n", encoding="utf-8")

        rc, info = run_script(self.repo, "inspect", "--max-diff-lines", "12")
        self.assertEqual(rc, 0)
        self.assertEqual(info["skipped_noisy_files"], ["Cargo.lock"])
        self.assertIn("big.py", info["truncated_files"])
        self.assertIn("big2.py", info["truncated_files"])

    def test_multi_bookmarks_on_base_prefers_main_or_falls_back(self) -> None:
        self.init_main_base()
        run_jj(self.repo, "bookmark", "create", "dev", "-r", "main")
        (self.repo / "x.txt").write_text("x\n", encoding="utf-8")

        rc, info = run_script(self.repo, "inspect")
        self.assertEqual(rc, 0)
        self.assertEqual(info["base_bookmark"], "main")

        run_jj(self.repo, "bookmark", "create", "feat-a", "-r", "main")
        run_jj(self.repo, "bookmark", "delete", "main")

        rc, amb = run_script(self.repo, "inspect")
        self.assertEqual(rc, 0)
        self.assertEqual(amb["mode"], "fallback_required")
        self.assertIn("ambiguous_base_bookmarks", amb["fallback_reasons"])

        rc, explicit = run_script(self.repo, "inspect", "--bookmark", "feat-a")
        self.assertEqual(rc, 0)
        self.assertEqual(explicit["mode"], "single_linear")
        self.assertEqual(explicit["base_bookmark"], "feat-a")

    def test_fallback_on_no_bookmark_wc_is_base_extra_bookmark_and_merge(self) -> None:
        # 1. No ancestor bookmark
        (self.repo / "init.txt").write_text("init\n", encoding="utf-8")
        rc, info = run_script(self.repo, "inspect")
        self.assertEqual(info["mode"], "fallback_required")
        self.assertIn("no_base_bookmark", info["fallback_reasons"])

        # 2. Working copy is non-empty directly on base bookmark
        run_jj(self.repo, "bookmark", "create", "main", "-r", "@")
        rc, on_base = run_script(self.repo, "inspect")
        self.assertEqual(on_base["mode"], "fallback_required")
        self.assertIn("wc_is_base_bookmark", on_base["fallback_reasons"])

        # 3. Extra bookmark inside range
        run_jj(self.repo, "describe", "-m", "chore: init")
        run_jj(self.repo, "new", "main")
        (self.repo / "m1.txt").write_text("1\n", encoding="utf-8")
        run_jj(self.repo, "bookmark", "create", "side", "-r", "@")
        run_jj(self.repo, "new")
        (self.repo / "m2.txt").write_text("2\n", encoding="utf-8")

        rc, extra_bm = run_script(self.repo, "inspect", "--bookmark", "main")
        self.assertEqual(extra_bm["mode"], "fallback_required")
        self.assertIn("extra_bookmarks_in_range", extra_bm["fallback_reasons"])

        # 4. Merge commit inside range
        run_jj(self.repo, "bookmark", "delete", "side")
        run_jj(self.repo, "new", "main")
        (self.repo / "branch.txt").write_text("b\n", encoding="utf-8")
        b_cid = run_jj(self.repo, "log", "-r", "@", "--no-graph", "-T", "change_id.short(12)").strip()
        run_jj(self.repo, "new", "main")
        (self.repo / "other.txt").write_text("o\n", encoding="utf-8")
        o_cid = run_jj(self.repo, "log", "-r", "@", "--no-graph", "-T", "change_id.short(12)").strip()
        run_jj(self.repo, "new", b_cid, o_cid)

        rc, merge_info = run_script(self.repo, "inspect")
        self.assertEqual(merge_info["mode"], "fallback_required")
        self.assertIn("non_linear_history", merge_info["fallback_reasons"])

    def test_fallback_on_existing_conflict(self) -> None:
        self.init_main_base()
        (self.repo / "c.txt").write_text("left\n", encoding="utf-8")
        left_cid = run_jj(self.repo, "log", "-r", "@", "--no-graph", "-T", "change_id.short(12)").strip()
        run_jj(self.repo, "new", "main")
        (self.repo / "c.txt").write_text("right\n", encoding="utf-8")
        right_cid = run_jj(self.repo, "log", "-r", "@", "--no-graph", "-T", "change_id.short(12)").strip()
        run_jj(self.repo, "rebase", "-r", right_cid, "-d", left_cid)
        run_jj(self.repo, "edit", right_cid)

        rc, info = run_script(self.repo, "inspect")
        self.assertEqual(info["mode"], "fallback_required")
        self.assertIn("existing_conflicts", info["fallback_reasons"])

    def test_invalid_plan_fails_without_rollback_and_mid_write_conflict_rolls_back(self) -> None:
        self.init_main_base()
        (self.repo / "f.txt").write_text("v1\n", encoding="utf-8")
        c1 = run_jj(self.repo, "log", "-r", "@", "--no-graph", "-T", "change_id.short(12)").strip()
        run_jj(self.repo, "new")
        (self.repo / "f.txt").write_text("v2\n", encoding="utf-8")
        c2 = run_jj(self.repo, "log", "-r", "@", "--no-graph", "-T", "change_id.short(12)").strip()
        run_jj(self.repo, "new")
        # Leave this edit unsnapshotted before calling apply to verify rollback preserves it!
        (self.repo / "f.txt").write_text("v3-unsnapshotted\n", encoding="utf-8")

        # 1. Invalid plan fails cleanly in validation (status == 'error', not 'rolled_back').
        bad_plan = {"mode": "by-files", "groups": [{"files": ["nonexistent.txt"], "description": "x"}]}
        rc, err = run_script(self.repo, "apply", "--plan-stdin", stdin_text=json.dumps(bad_plan))
        self.assertEqual(rc, 1)
        self.assertEqual(err["status"], "error")

        # 2. Non-contiguous by-change squash [c1, c3] over c2 introduces a conflict -> must roll back
        #    and preserve the unsnapshotted v3 edit!
        c3 = run_jj(self.repo, "log", "-r", "@", "--no-graph", "-T", "change_id.short(12)").strip()
        (self.repo / "f.txt").write_text("v3-unsnapshotted-2\n", encoding="utf-8")
        conflict_plan = {
            "mode": "by-change",
            "groups": [
                {"changes": [c1, c3], "description": "feat: squash across c2"},
                {"changes": [c2], "description": "feat: middle"},
            ],
        }
        rc, res = run_script(
            self.repo, "apply", "--plan-stdin", stdin_text=json.dumps(conflict_plan)
        )
        self.assertEqual(rc, 1)
        self.assertEqual(res["status"], "rolled_back")
        self.assertEqual((self.repo / "f.txt").read_text(encoding="utf-8"), "v3-unsnapshotted-2\n")


if __name__ == "__main__":
    unittest.main()

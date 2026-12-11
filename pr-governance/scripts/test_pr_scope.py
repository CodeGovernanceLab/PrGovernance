"""Offline tests for pr-governance/scripts/pr_scope.py. No network, no credentials."""
from __future__ import annotations

import importlib.machinery
import importlib.util
import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

_loader = importlib.machinery.SourceFileLoader("pr_scope", str(Path(__file__).resolve().parent / "pr_scope.py"))
_spec = importlib.util.spec_from_loader("pr_scope", _loader)
ps = importlib.util.module_from_spec(_spec)
_loader.exec_module(ps)


class PrScopeTests(unittest.TestCase):
    def test_pure_code_or_pure_large_data_or_small_config_passes(self):
        ok1, code1, data1 = ps.evaluate_scope([(20, 5, "bin/release"), (40, 2, "tests/test_a.py")])
        self.assertTrue(ok1)
        self.assertEqual(len(code1), 2)
        self.assertEqual(data1, [])

        ok2, code2, data2 = ps.evaluate_scope([(12000, 0, "apps/data/catalog.json")])
        self.assertTrue(ok2)
        self.assertEqual(code2, [])
        self.assertEqual(data2, [("apps/data/catalog.json", 12000)])

        # Small config JSON (< 500 lines) alongside code is allowed.
        ok3, _, data3 = ps.evaluate_scope([(30, 10, "src/app.py"), (12, 4, "governance/policy.json")])
        self.assertTrue(ok3)
        self.assertEqual(data3, [])

    def test_mixed_code_and_large_data_fails(self):
        ok, code, data = ps.evaluate_scope([(15, 2, "packages/unified.py"), (600, 10, "apps/data/catalog.json")])
        self.assertFalse(ok)
        self.assertEqual(code, ["packages/unified.py"])
        self.assertEqual(data, [("apps/data/catalog.json", 610)])

    def test_binary_data_always_counts_as_large(self):
        ok, code, data = ps.evaluate_scope([(5, 0, "src/app.py"), (None, None, "assets/catalog.json")])
        self.assertFalse(ok)
        self.assertEqual(code, ["src/app.py"])
        self.assertEqual(data, [("assets/catalog.json", 0)])

    def test_parse_numstat_z_handles_renames_and_spaces(self):
        raw = b"10\t2\tdir with space/a.py\x00600\t0\t\x00old/data.json\x00new/data.json\x00"
        entries = ps.parse_numstat_z(raw)
        self.assertEqual(entries, [(10, 2, "dir with space/a.py"), (600, 0, "new/data.json")])
        ok, code, data = ps.evaluate_scope(entries)
        self.assertFalse(ok)
        self.assertEqual(code, ["dir with space/a.py"])
        self.assertEqual(data, [("new/data.json", 600)])

    def test_real_git_repo_cli_blocks_mixed_and_honors_allow_mixed(self):
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td)
            subprocess.run(["git", "init", str(repo)], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(repo), "config", "user.email", "t@example.com"], check=True)
            subprocess.run(["git", "-C", str(repo), "config", "user.name", "Test"], check=True)
            (repo / "app.py").write_text("x = 1\n", encoding="utf-8")
            (repo / "catalog.json").write_text("[]\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "add", "."], check=True)
            subprocess.run(["git", "-C", str(repo), "commit", "-m", "base"], check=True, capture_output=True)
            base_sha = subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()

            (repo / "app.py").write_text("x = 2\n", encoding="utf-8")
            (repo / "catalog.json").write_text("\n".join(f'"{i}",' for i in range(520)) + "\n", encoding="utf-8")
            subprocess.run(["git", "-C", str(repo), "commit", "-am", "mixed"], check=True, capture_output=True)
            head_sha = subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()

            with patch.dict(os.environ, {"ALLOW_MIXED_DIFF": ""}):
                self.assertEqual(ps.main(["--repo-dir", str(repo), "--base", base_sha, "--head", head_sha]), 1)
            self.assertEqual(ps.main(["--repo-dir", str(repo), "--base", base_sha, "--head", head_sha, "--allow-mixed"]), 0)
            with patch.dict(os.environ, {"ALLOW_MIXED_DIFF": "1"}):
                self.assertEqual(ps.main(["--repo-dir", str(repo), "--base", base_sha, "--head", head_sha]), 0)

    def test_real_git_rename_numstat_matches_parser(self):
        with tempfile.TemporaryDirectory() as td:
            repo = Path(td)
            subprocess.run(["git", "init", str(repo)], check=True, capture_output=True)
            subprocess.run(["git", "-C", str(repo), "config", "user.email", "t@example.com"], check=True)
            subprocess.run(["git", "-C", str(repo), "config", "user.name", "Test"], check=True)
            (repo / "data").mkdir()
            (repo / "data" / "catalog.json").write_text(
                "\n".join(f'"row{i}",' for i in range(300)) + "\n", encoding="utf-8"
            )
            subprocess.run(["git", "-C", str(repo), "add", "."], check=True)
            subprocess.run(["git", "-C", str(repo), "commit", "-m", "base"], check=True, capture_output=True)
            base_sha = subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()

            (repo / "data" / "catalog.json").rename(repo / "data" / "catalog-v2.json")
            subprocess.run(["git", "-C", str(repo), "add", "-A"], check=True)
            subprocess.run(["git", "-C", str(repo), "commit", "-m", "rename"], check=True, capture_output=True)
            head_sha = subprocess.run(["git", "-C", str(repo), "rev-parse", "HEAD"], check=True, capture_output=True, text=True).stdout.strip()

            self.assertEqual(
                ps.read_git_numstat(base_sha, head_sha, str(repo)),
                [(0, 0, "data/catalog-v2.json")],
            )


if __name__ == "__main__":
    unittest.main()

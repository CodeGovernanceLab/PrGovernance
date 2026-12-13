"""Regression tests for large removed files without GitHub patch diffs in merge_gate."""
from __future__ import annotations

import importlib.util
import unittest
from pathlib import Path

GATE_PATH = Path(__file__).resolve().parent / "merge_gate.py"
SPEC = importlib.util.spec_from_file_location("merge_gate_removed_diff", GATE_PATH)
GATE = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(GATE)


class RemovedFileDiffTests(unittest.TestCase):
    def test_large_removed_file_without_patch_is_not_flagged_unscanned(self):
        files = [
            {
                "filename": "governance/merge_gate.py",
                "status": "removed",
                "additions": 0,
                "deletions": 3117,
                "changes": 3117,
            }
        ]
        self.assertEqual(GATE.unscanned_text(files), [])

    def test_removed_file_with_nonzero_or_invalid_additions_stays_flagged(self):
        for bad_additions in (1, None, False):
            files = [
                {
                    "filename": "governance/merge_gate.py",
                    "status": "removed",
                    "additions": bad_additions,
                    "deletions": 3117,
                    "changes": 3117,
                }
            ]
            self.assertEqual(GATE.unscanned_text(files), ["governance/merge_gate.py"])

    def test_modified_file_without_patch_still_flagged(self):
        files = [
            {
                "filename": "src/big.py",
                "status": "modified",
                "additions": 0,
                "deletions": 500,
                "changes": 500,
            }
        ]
        self.assertEqual(GATE.unscanned_text(files), ["src/big.py"])


if __name__ == "__main__":
    unittest.main()

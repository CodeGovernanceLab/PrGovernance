"""Direct pushes without a commit message must be reported, not crash the audit."""
from __future__ import annotations

import importlib.util
import unittest
from pathlib import Path
from unittest import mock

GATE_PATH = Path(__file__).resolve().parent / "merge_gate.py"
SPEC = importlib.util.spec_from_file_location("merge_gate_direct_push", GATE_PATH)
GATE = importlib.util.module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(GATE)


class EmptyMessageTests(unittest.TestCase):
    def findings(self, message):
        listing = [{"sha": "a" * 40, "parents": [], "commit": {"message": message}}]
        with mock.patch.object(GATE, "request", lambda *args, **kwargs: []):
            return GATE.scan_direct_pushes("o/r", "main", set(), {}, True, 40, listing=listing)

    def test_empty_message_is_reported(self):
        for message in ("", None, "\n"):
            findings = self.findings(message)
            self.assertEqual(len(findings), 1)
            self.assertIn("not associated with a merged pull request: (no message)", findings[0])

    def test_first_line_is_the_subject(self):
        self.assertIn("pull request: fix: a", self.findings("fix: a\n\nbody")[0])


if __name__ == "__main__":
    unittest.main()

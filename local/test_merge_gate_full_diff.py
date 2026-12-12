import json
import unittest
from unittest import mock

from test_merge_gate import gate


class FullDiffFallbackTests(unittest.TestCase):
    def test_hydrate_truncated_patches_backfills_and_scans_secrets(self):
        diff_text = (
            "diff --git a/data/texts.json b/data/texts.json\n"
            "index 1111111..2222222 100644\n"
            "--- a/data/texts.json\n"
            "+++ b/data/texts.json\n"
            "@@ -1,2 +1,2 @@\n"
            '-  "title": "old"\n'
            '+  "title": "new"\n'
        )
        files = [{"filename": "data/texts.json", "status": "modified", "additions": 1, "deletions": 1, "changes": 2, "patch": None}]
        with mock.patch.object(gate, "request_diff", return_value=diff_text):
            gate._hydrate_truncated_patches("o/r", "base123", "head456", files, set())
        self.assertTrue(gate.complete_patch(files[0]))
        self.assertEqual(gate.unscanned_text(files), [])
        self.assertEqual(gate.scan_secrets(files), [])

    def test_hydrate_truncated_patches_still_detects_secret_in_backfilled_diff(self):
        fake_token = "ghp_" + "a" * 36
        secret_diff = (
            "diff --git a/data/texts.json b/data/texts.json\n"
            "--- a/data/texts.json\n"
            "+++ b/data/texts.json\n"
            "@@ -1 +1 @@\n"
            "-ok\n"
            f"+prefix\u2028{fake_token}\n"
        )
        files = [{"filename": "data/texts.json", "status": "modified", "additions": 1, "deletions": 1, "changes": 2}]
        with mock.patch.object(gate, "request_diff", return_value=secret_diff):
            gate._hydrate_truncated_patches("o/r", "base123", "head456", files, set())
        self.assertTrue(gate.complete_patch(files[0]))
        self.assertTrue(gate.scan_secrets(files))

    def test_hydrate_truncated_patches_handles_deleted_and_renamed_files(self):
        diff_text = (
            "diff --git a/old/removed.json b/old/removed.json\n"
            "deleted file mode 100644\n"
            "--- a/old/removed.json\n"
            "+++ /dev/null\n"
            "@@ -1 +0,0 @@\n"
            "-bye\n"
            "diff --git a/old/before.json b/new/after.json\n"
            "rename from old/before.json\n"
            "rename to new/after.json\n"
            "--- a/old/before.json\n"
            "+++ b/new/after.json\n"
            "@@ -1 +1 @@\n"
            "-before\n"
            "+after\n"
        )
        files = [
            {"filename": "old/removed.json", "status": "removed", "additions": 0, "deletions": 1, "changes": 1},
            {"filename": "new/after.json", "status": "renamed", "additions": 1, "deletions": 1, "changes": 2},
        ]
        with mock.patch.object(gate, "request_diff", return_value=diff_text):
            gate._hydrate_truncated_patches("o/r", "base123", "head456", files, set())
        self.assertTrue(gate.complete_patch(files[0]))
        self.assertTrue(gate.complete_patch(files[1]))
        self.assertEqual(gate.unscanned_text(files), [])

    def test_hydrate_truncated_patches_keeps_fail_closed_when_diff_unavailable(self):
        files = [{"filename": "data/texts.json", "status": "modified", "additions": 1, "deletions": 1, "changes": 2}]
        with mock.patch.object(gate, "request_diff", return_value=None):
            gate._hydrate_truncated_patches("o/r", "base123", "head456", files, set())
        self.assertFalse(gate.complete_patch(files[0]))
        self.assertEqual(gate.unscanned_text(files), ["data/texts.json"])

    def test_hydrate_truncated_patches_fails_closed_on_duplicate_sections(self):
        dup_diff = (
            "diff --git a/data/texts.json b/data/texts.json\n"
            "--- a/data/texts.json\n"
            "+++ b/data/texts.json\n"
            "@@ -1 +1 @@\n"
            "-a\n"
            "+b\n"
            "diff --git a/data/texts.json b/data/texts.json\n"
            "--- a/data/texts.json\n"
            "+++ b/data/texts.json\n"
            "@@ -1 +1 @@\n"
            "-a\n"
            "+b\n"
        )
        files = [{"filename": "data/texts.json", "status": "modified", "additions": 1, "deletions": 1, "changes": 2}]
        with mock.patch.object(gate, "request_diff", return_value=dup_diff):
            gate._hydrate_truncated_patches("o/r", "base123", "head456", files, set())
        self.assertFalse(gate.complete_patch(files[0]))
        self.assertEqual(gate.unscanned_text(files), ["data/texts.json"])

    def test_hydrate_truncated_patches_replaces_non_empty_partial_hunk(self):
        full_diff = (
            "diff --git a/data/texts.json b/data/texts.json\n"
            "--- a/data/texts.json\n"
            "+++ b/data/texts.json\n"
            "@@ -1,2 +1,2 @@\n"
            "-line1\n"
            "+line1_new\n"
            "@@ -10,2 +10,2 @@\n"
            "-line2\n"
            "+line2_new\n"
        )
        partial_patch = "@@ -1,2 +1,2 @@\n-line1\n+line1_new"
        files = [{
            "filename": "data/texts.json",
            "status": "modified",
            "additions": 2,
            "deletions": 2,
            "changes": 4,
            "patch": partial_patch,
        }]
        self.assertFalse(gate.complete_patch(files[0]))
        with mock.patch.object(gate, "request", return_value=full_diff) as mock_req:
            gate._hydrate_truncated_patches("o/r", "base123", "head456", files, set())
        self.assertTrue(gate.complete_patch(files[0]))
        self.assertEqual(gate.unscanned_text(files), [])
        self.assertEqual(mock_req.call_args.kwargs["accept"], "application/vnd.github.v3.diff")
        self.assertTrue(mock_req.call_args.kwargs["raw_text"])

    def test_hydrate_truncated_patches_unquotes_git_paths(self):
        # UTF-8 for "数据/a b.json": \346\225\260\346\215\256/a b.json
        diff_text = (
            'diff --git "a/\\346\\225\\260\\346\\215\\256/a b.json" "b/\\346\\225\\260\\346\\215\\256/a b.json"\n'
            '--- "a/\\346\\225\\260\\346\\215\\256/a b.json"\n'
            '+++ "b/\\346\\225\\260\\346\\215\\256/a b.json"\n'
            "@@ -1 +1 @@\n"
            "-old\n"
            "+new\n"
        )
        files = [{"filename": "数据/a b.json", "status": "modified", "additions": 1, "deletions": 1, "changes": 2}]
        with mock.patch.object(gate, "request", return_value=diff_text):
            gate._hydrate_truncated_patches("o/r", "base123", "head456", files, set())
        self.assertTrue(gate.complete_patch(files[0]))
        self.assertEqual(gate.unscanned_text(files), [])

    def test_hydrate_truncated_patches_fails_closed_when_request_raises_api_error(self):
        files = [{"filename": "data/texts.json", "status": "modified", "additions": 1, "deletions": 1, "changes": 2}]
        with mock.patch.object(gate, "request", side_effect=gate.ApiError(500, "upstream error")):
            gate._hydrate_truncated_patches("o/r", "base123", "head456", files, set())
        self.assertFalse(gate.complete_patch(files[0]))
        self.assertEqual(gate.unscanned_text(files), ["data/texts.json"])

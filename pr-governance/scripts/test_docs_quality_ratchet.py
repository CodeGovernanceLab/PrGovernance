#!/usr/bin/env python3
"""Unit tests for docs_quality_ratchet.py."""

from __future__ import annotations

import unittest

import docs_quality_ratchet as dqr


class DocsQualityRatchetTests(unittest.TestCase):
    def test_detects_local_host_paths_diary_headings_audit_tags_and_filler(self):
        added = [
            ("docs/ops.md", 10, "See /Users/alice/projects/foo for details."),
            ("docs/ops.md", 12, "## 2026-12-19 Update"),
            ("docs/ops.md", 15, "Fixed A1-04 and z119 after accept-final."),
            ("docs/ops.md", 18, "This seamless solution is world-class."),
        ]
        violations = dqr.evaluate_added_lines(added, language="any")
        self.assertEqual(len(violations), 4)
        self.assertTrue(any("local host path" in v for v in violations))
        self.assertTrue(any("diary heading" in v for v in violations))
        self.assertTrue(any("audit/sprint tag" in v for v in violations))
        self.assertTrue(any("filler phrase" in v for v in violations))

    def test_respects_fenced_code_and_historical_exemptions(self):
        added = [
            ("CHANGELOG.md", 5, "## 2026-12-19 Release"),
            ("docs/archive/legacy.md", 5, "## 2026-12-19 Old audit A1-04"),
            ("docs/adr/0003-example.md", 5, "## 2026-12-19 Decision"),
            ("docs/guide.md", 8, "Inline `A1-04` and `seamless` are code literals."),
            ("docs/guide.md", 20, "## 2026-12-19 fenced example"),
        ]
        violations = dqr.evaluate_added_lines(
            added,
            language="en",
            fenced_by_file={"docs/guide.md": {20}},
        )
        self.assertEqual(violations, [])

    def test_language_en_blocks_cjk_while_any_allows_cjk(self):
        added = [("docs/guide.md", 3, "这是中文说明。")]
        self.assertEqual(dqr.evaluate_added_lines(added, language="any"), [])
        en_violations = dqr.evaluate_added_lines(added, language="en")
        self.assertEqual(len(en_violations), 1)
        self.assertIn("English-only", en_violations[0])

    def test_line_count_ratchet_blocks_new_oversized_and_growth_but_allows_shrink(self):
        violations = dqr.evaluate_line_counts(
            ["docs/new-big.md", "docs/old-grew.md", "docs/old-shrunk.md", "docs/archive/old.md"],
            max_lines=300,
            base_counts={"docs/new-big.md": None, "docs/old-grew.md": 350, "docs/old-shrunk.md": 400, "docs/archive/old.md": 500},
            head_counts={"docs/new-big.md": 310, "docs/old-grew.md": 355, "docs/old-shrunk.md": 380, "docs/archive/old.md": 520},
        )
        self.assertEqual(len(violations), 2)
        self.assertTrue(any("docs/new-big.md" in v for v in violations))
        self.assertTrue(any("docs/old-grew.md" in v for v in violations))

    def test_host_path_blocked_even_inside_fenced_block(self):
        added = [("docs/guide.md", 10, "cd /home/dev/Projects/repo")]
        violations = dqr.evaluate_added_lines(added, fenced_by_file={"docs/guide.md": {10}})
        self.assertEqual(len(violations), 1)
        self.assertIn("local host path", violations[0])

    def test_parse_added_lines_and_fenced_lines(self):
        diff = (
            "diff --git a/docs/a.md b/docs/a.md\n"
            "--- a/docs/a.md\n"
            "+++ b/docs/a.md\n"
            "@@ -1,0 +2,2 @@\n"
            "+line two\n"
            "+line three\n"
        )
        self.assertEqual(
            dqr.parse_added_lines(diff),
            [("docs/a.md", 2, "line two"), ("docs/a.md", 3, "line three")],
        )
        fenced = dqr.fenced_lines_in_text("intro\n```bash\necho hi\n```\noutro\n")
        self.assertEqual(fenced, {2, 3, 4})

    def test_parses_quoted_non_ascii_spaces_and_double_plus_lines(self):
        diff = (
            'diff --git "a/docs/\\344\\270\\255\\346\\226\\207.md" "b/docs/\\344\\270\\255\\346\\226\\207.md"\n'
            '--- "a/docs/\\344\\270\\255\\346\\226\\207.md"\n'
            '+++ "b/docs/\\344\\270\\255\\346\\226\\207.md"\n'
            "@@ -1,0 +1,2 @@\n"
            "+++literal double plus\n"
            "+normal line\n"
            "diff --git a/docs/space name.MD b/docs/space name.MD\n"
            "--- a/docs/space name.MD\n"
            "+++ b/docs/space name.MD\t\n"
            "@@ -1,0 +1,1 @@\n"
            "+See /Users/alice/tmp\n"
        )
        added = dqr.parse_added_lines(diff)
        self.assertEqual(
            added,
            [
                ("docs/中文.md", 1, "++literal double plus"),
                ("docs/中文.md", 2, "normal line"),
                ("docs/space name.MD", 1, "See /Users/alice/tmp"),
            ],
        )
        violations = dqr.evaluate_added_lines(added)
        self.assertEqual(len(violations), 1)
        self.assertIn("docs/space name.MD:1:", violations[0])

    def test_nested_and_mismatched_fences_preserve_enclosing_block(self):
        doc = (
            "outside\n"
            "````markdown\n"
            "```python\n"
            "~~~still fenced~~~\n"
            "```\n"
            "## 2026-12-19 inside 4-backtick block\n"
            "````\n"
            "after\n"
        )
        fenced = dqr.fenced_lines_in_text(doc)
        self.assertEqual(fenced, {2, 3, 4, 5, 6, 7})
        self.assertEqual(
            dqr.evaluate_added_lines(
                [("docs/guide.md", 6, "## 2026-12-19 inside 4-backtick block")],
                fenced_by_file={"docs/guide.md": fenced},
            ),
            [],
        )


if __name__ == "__main__":
    unittest.main()

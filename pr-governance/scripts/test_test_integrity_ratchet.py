import unittest

import test_integrity_ratchet as tir


class TestIntegrityRatchetTests(unittest.TestCase):
    def test_flags_bare_noqa_and_type_ignore(self):
        added = [
            ("src/app.py", 10, "x = 1  # noqa"),
            ("src/app.py", 12, "y: int = 'a'  # type: ignore"),
            ("src/web.ts", 5, "// eslint-disable-next-line"),
        ]
        violations = tir.evaluate_added_lines(added)
        self.assertEqual(len(violations), 3)
        self.assertIn("bare '# noqa'", violations[0])
        self.assertIn("bare '# type: ignore'", violations[1])
        self.assertIn("bare eslint-disable", violations[2])

    def test_allows_scoped_suppressions(self):
        added = [
            ("src/app.py", 10, "x = 1  # noqa: E501"),
            ("src/app.py", 12, "y: int = 'a'  # type: ignore[assignment]"),
            ("src/web.ts", 5, "// eslint-disable-next-line no-console"),
        ]
        self.assertEqual(tir.evaluate_added_lines(added), [])

    def test_flags_unreasoned_skips_and_assert_true_in_tests(self):
        added = [
            ("tests/test_order.py", 3, "@pytest.mark.skip"),
            ("tests/test_order.py", 4, "@unittest.skip('')"),
            ("tests/test_order.py", 5, "    pytest.skip()"),
            ("tests/test_order.py", 6, "    assert True"),
            ("tests/order.test.ts", 9, "it.skip('flaky', () => {})"),
        ]
        violations = tir.evaluate_added_lines(added)
        self.assertEqual(len(violations), 5)

    def test_allows_reasoned_skips_and_non_test_code(self):
        added = [
            ("tests/test_order.py", 3, "@pytest.mark.skip(reason='requires live sandbox')"),
            ("tests/test_order.py", 4, "@unittest.skip('covered by integration suite')"),
            ("tests/order.test.ts", 9, "it.skip('flaky', () => {}) // skip-reason: tracked in issue #42"),
            ("src/helper.py", 10, "    assert True"),
            ("docs/notes.md", 1, "# noqa"),
        ]
        self.assertEqual(tir.evaluate_added_lines(added), [])

    def test_parse_added_lines_from_unified_zero_diff(self):
        diff = (
            "diff --git a/tests/test_a.py b/tests/test_a.py\n"
            "--- a/tests/test_a.py\n"
            "+++ b/tests/test_a.py\n"
            "@@ -1,0 +2,2 @@\n"
            "+@pytest.mark.skip\n"
            "+def test_x():\n"
        )
        parsed = tir.parse_added_lines(diff)
        self.assertEqual(parsed, [("tests/test_a.py", 2, "@pytest.mark.skip"), ("tests/test_a.py", 3, "def test_x():")])


if __name__ == "__main__":
    unittest.main()

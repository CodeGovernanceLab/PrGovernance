import unittest

from file_size_ratchet import evaluate_ratchet, is_ignored_path


class FileSizeRatchetTests(unittest.TestCase):
    def test_new_file_within_limit_passes(self):
        self.assertEqual(evaluate_ratchet(entries=[("A", "src/app.py", None, 400)], max_lines=600), [])

    def test_new_file_over_limit_fails(self):
        violations = evaluate_ratchet(entries=[("A", "src/god.py", None, 650)], max_lines=600)
        self.assertEqual(len(violations), 1)
        self.assertIn("NEW FILE TOO LARGE", violations[0])

    def test_existing_file_crossing_limit_fails(self):
        violations = evaluate_ratchet(entries=[("M", "src/app.js", 580, 620)], max_lines=600)
        self.assertEqual(len(violations), 1)
        self.assertIn("CROSSED LIMIT", violations[0])

    def test_existing_oversized_file_growing_fails(self):
        violations = evaluate_ratchet(entries=[("M", "src/legacy.py", 1500, 1505)], max_lines=600)
        self.assertEqual(len(violations), 1)
        self.assertIn("RATCHET VIOLATION", violations[0])

    def test_existing_oversized_file_shrinking_or_unchanged_passes(self):
        self.assertEqual(
            evaluate_ratchet(
                entries=[("M", "src/legacy.py", 1500, 1480), ("M", "src/legacy2.py", 2000, 2000)],
                max_lines=600,
            ),
            [],
        )

    def test_ignores_generated_and_vendor_files(self):
        self.assertTrue(is_ignored_path("frontend/src/catalog.generated.js"))
        self.assertTrue(is_ignored_path("cloudflare/vendor/ai-task-service/src/api.mjs"))
        self.assertTrue(is_ignored_path("README.md"))
        self.assertFalse(is_ignored_path("worker/src/index.js"))
        self.assertFalse(is_ignored_path("frontend/src/views/Home.vue"))
        self.assertFalse(is_ignored_path("bin/agentops-autoland"))

    def test_custom_remediation_hint_is_appended(self):
        violations = evaluate_ratchet(
            entries=[("A", "scanner/big.py", None, 700)],
            max_lines=600,
            remediation_hint="Split into scanner/providers/<site>.py.",
        )
        self.assertEqual(len(violations), 1)
        self.assertIn("Split into scanner/providers/<site>.py.", violations[0])


if __name__ == "__main__":
    unittest.main()

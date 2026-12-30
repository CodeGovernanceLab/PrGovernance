import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import governance

LOCAL = Path(__file__).resolve().parent


class VendorHooksTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        self.hooks = self.root / ".githooks"

    def test_a_repository_without_hooks_gets_none(self):
        self.assertEqual(governance.vendor(self.root, LOCAL), [])
        self.assertFalse(self.hooks.exists())

    def test_tracked_hooks_are_updated_and_their_settings_stay(self):
        self.hooks.mkdir()
        (self.hooks / "governance.py").write_text("# old copy\n")
        (self.hooks / "governance.json").write_text('{"max_header": 60}\n')
        self.assertEqual(governance.vendor(self.root, LOCAL), [])
        for path in governance.hook_sources(LOCAL):
            self.assertEqual((self.hooks / path.name).read_bytes(), path.read_bytes(), path.name)
        self.assertTrue(os.access(self.hooks / "pre-push", os.X_OK))
        self.assertEqual((self.hooks / "governance.json").read_text(), '{"max_header": 60}\n')
        self.assertEqual(governance.install(self.root), [])


if __name__ == "__main__":
    unittest.main()

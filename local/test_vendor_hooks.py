import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import governance
import hook_install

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
        for path in hook_install.hook_sources(LOCAL):
            self.assertEqual((self.hooks / path.name).read_bytes(), path.read_bytes(), path.name)
        self.assertTrue(os.access(self.hooks / "pre-push", os.X_OK))
        self.assertEqual((self.hooks / "governance.json").read_text(), '{"max_header": 60}\n')
        for command in ("install", "verify"):  # The copy works without this repository.
            result = subprocess.run([sys.executable, str(self.hooks / "governance.py"), command, "--root", str(self.root)],
                                    capture_output=True, text=True)
            self.assertEqual((result.returncode, result.stderr), (0, ""), command)

    def vendor_command(self):
        return subprocess.run([sys.executable, str(LOCAL / "governance.py"), "vendor", "--source", str(LOCAL),
                               "--root", str(self.root)], capture_output=True, text=True)

    def test_vendor_copies_canonical_merge_gate_files_and_refuses_symlinks(self):
        outside = self.root / "outside.py"
        outside.write_text("# target\n")
        symlink_dest = self.root / "governance" / "merge_gate.py"
        symlink_dest.parent.mkdir(parents=True, exist_ok=True)
        symlink_dest.symlink_to(outside)
        refused = self.vendor_command()
        self.assertEqual(refused.returncode, 1)
        self.assertIn("not a regular file", refused.stderr)
        self.assertFalse((self.root / "scripts").exists())

        symlink_dest.unlink()
        result = self.vendor_command()
        self.assertEqual(result.returncode, 0, result.stderr)
        for src_name, dest_rel in hook_install.MERGE_GATE_FILES:
            dest = self.root / dest_rel
            self.assertTrue(dest.is_file(), dest_rel)
            self.assertEqual(dest.read_bytes(), (LOCAL / src_name).read_bytes(), dest_rel)
        self.assertFalse((self.root / ".git" / "governance").exists())
        test_run = subprocess.run([sys.executable, "-m", "unittest", "discover",
                                   "-s", str(self.root / "governance" / "tests"), "-p", "test_*.py"],
                                  capture_output=True, text=True)
        self.assertEqual(test_run.returncode, 0, test_run.stderr)


if __name__ == "__main__":
    unittest.main()

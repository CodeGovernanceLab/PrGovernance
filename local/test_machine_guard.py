"""The hook wrappers call the machine's leak guard before their own checks."""

import os
import subprocess
import tempfile
import unittest
from pathlib import Path

LOCAL = Path(__file__).resolve().parent
ZERO = "0" * 40
GUARD = """import os, sys
from pathlib import Path
text = "" if sys.argv[2] == "pre-commit" else sys.stdin.read() if sys.argv[2] == "pre-push" else Path(sys.argv[3]).read_text()
Path(os.environ["GUARD_LOG"]).write_text(" ".join(sys.argv[1:]) + "\\n" + text)
sys.exit(int(os.environ["GUARD_EXIT"]))
"""


class MachineGuardTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.base = Path(directory.name)
        self.repo = self.base / "repo"
        self.guards = self.base / "home/.config/agentops/guards"
        self.guards.mkdir(parents=True)
        self.git("init", "-q", str(self.repo), cwd=self.base)
        (self.repo / "a.txt").write_text("text\n")
        self.git("add", ".")
        self.git("commit", "-qm", "test: first")
        self.head = self.git("rev-parse", "HEAD").stdout.strip()
        self.message = self.base / "message"
        self.message.write_text("test: a message\n")

    def git(self, *args, cwd=None):
        identity = ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null"]
        return subprocess.run(["git", *identity, *args], cwd=cwd or self.repo, check=True,
                              capture_output=True, text=True)

    def hook(self, name, *args, code=0, refs="", **extra):
        env = {"PATH": os.environ["PATH"], "HOME": str(self.base / "home"), "GUARD_EXIT": str(code),
               "GUARD_LOG": str(self.base / "log"), **extra}
        return subprocess.run([str(LOCAL / name), *args], cwd=self.repo, env=env, input=refs,
                              capture_output=True, text=True, check=False)

    def cases(self):
        refs = f"refs/heads/topic {self.head} refs/heads/topic {ZERO}\n"
        return (("pre-commit", (), ""), ("commit-msg", (str(self.message),), ""),
                ("pre-push", ("origin", "url"), refs))

    def test_the_guard_decides_and_gets_what_git_sent(self):
        (self.guards / "leak_guard.py").write_text(GUARD)
        for name, args, refs in self.cases():
            with self.subTest(hook=name):
                passed = self.hook(name, *args, refs=refs)
                self.assertEqual(passed.returncode, 0, passed.stderr)
                log = (self.base / "log").read_text()
                self.assertTrue(log.startswith(" ".join(["--git", name, *args])), log)
                self.assertIn(refs, log)
                self.assertNotEqual(self.hook(name, *args, code=1, refs=refs).returncode, 0)

    def test_the_own_checks_still_run_with_and_without_the_guard(self):
        main = f"refs/heads/main {self.head} refs/heads/main {ZERO}\n"
        for installed in (False, True):
            if installed:
                (self.guards / "leak_guard.py").write_text(GUARD)
            with self.subTest(installed=installed):
                for name, args, refs in self.cases():
                    self.assertEqual(self.hook(name, *args, refs=refs).returncode, 0, name)
                self.assertEqual(self.hook("pre-push", "origin", "url", refs=main).returncode, 1)
                self.assertEqual(self.hook("pre-push", "origin", "url").returncode, 0)

    def test_another_directory_can_be_named(self):
        other = self.base / "other"
        other.mkdir()
        (other / "leak_guard.py").write_text(GUARD)
        self.assertEqual(self.hook("pre-commit", code=1, AGENTOPS_GUARDS_DIR=str(other)).returncode, 1)


if __name__ == "__main__":
    unittest.main()

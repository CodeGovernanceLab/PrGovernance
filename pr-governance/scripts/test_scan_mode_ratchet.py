"""The structural step of action.yml, run as the shell script that GitHub would run."""
import os
import subprocess
import tempfile
import textwrap
import unittest
from pathlib import Path

ACTION = Path(__file__).resolve().parents[1]
TEXT = (ACTION / "action.yml").read_text(encoding="utf-8")
STEP = TEXT[TEXT.index("- name: Run structural ratchets"):]
SCRIPT = textwrap.dedent(STEP.split("run: |\n", 1)[1])


class ScanModeRatchetTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.git("init", "-q")
        self.base = self.commit("README.md", "# Example\n")

    def git(self, *args):
        return subprocess.check_output(
            ["git", "-c", "user.name=t", "-c", "user.email=t@example.com", *args], cwd=self.root, text=True).strip()

    def commit(self, name, text):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        self.git("add", "-A")
        self.git("commit", "--allow-empty", "-qm", "change")
        return self.git("rev-parse", "HEAD")

    def run_step(self, mode, head, base=None):
        env = {**os.environ, "GOVERNANCE_ACTION_PATH": str(ACTION), "GITHUB_WORKSPACE": str(self.root), "MODE": mode,
               "BASE_SHA": self.base if base is None else base, "HEAD_SHA": head, "MAX_LINES": "600",
               "MAX_COMPLEXITY": "15", "MAX_FUNCTION_LINES": "80", "REPORT_ONLY": "false",
               "COPIES_REPORT_ONLY": "true", "DOCS_LANGUAGE": "any", "REMEDIATION_HINT": ""}
        return subprocess.run(["bash", "-c", SCRIPT], env=env, capture_output=True, text=True)

    def test_scan_mode_blocks_a_file_over_the_limit_and_passes_a_small_one(self):
        small = self.commit("small.py", "VALUE = 1\n")
        self.assertEqual(self.run_step("scan", small).returncode, 0)
        large = self.commit("large.py", "".join(f"V{n} = {n}\n" for n in range(601)))
        result = self.run_step("scan", large)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("large.py", result.stdout + result.stderr)

    def test_scan_mode_leaves_it_to_an_own_workflow_but_ratchet_mode_does_not(self):
        for line in ("mode: ratchet", 'mode: "ratchet"', "uses: o/r/.github/workflows/reusable-hygiene-and-ratchet.yml@1"):
            self.commit(".github/workflows/ci.yml", line + "\n")
            large = self.commit("large.py", "".join(f"V{n} = {n}\n" for n in range(601)))
            result = self.run_step("scan", large)
            self.assertEqual((result.returncode, "skipped (a workflow" in result.stdout), (0, True))
            self.assertNotEqual(self.run_step("ratchet", large).returncode, 0)

    def test_a_push_is_skipped(self):
        result = self.run_step("scan", "", base="")
        self.assertEqual((result.returncode, "not a pull_request" in result.stdout), (0, True))

    def test_the_step_runs_in_both_modes_and_can_be_turned_off(self):
        self.assertIn("if: inputs.mode == 'ratchet' || (inputs.mode == 'scan' && inputs.ratchet == 'auto')", STEP)


if __name__ == "__main__":
    unittest.main()

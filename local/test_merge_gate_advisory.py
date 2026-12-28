import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import merge_gate as gate


class AdvisoryAiReviewTests(unittest.TestCase):
    HEAD = "a" * 40
    BASE = "b" * 40

    def test_policy_ai_review_mode_defaults_to_required_and_rejects_invalid_values(self):
        self.assertEqual(gate.policy_ai_review_mode({}), "required")
        self.assertEqual(gate.policy_ai_review_mode(None), "required")
        self.assertEqual(gate.policy_ai_review_mode({"ai_review": "required"}), "required")
        self.assertEqual(gate.policy_ai_review_mode({"ai_review": "advisory"}), "advisory")
        for invalid in ("disabled", "", 123, True):
            with self.assertRaises(gate.Refusal):
                gate.policy_ai_review_mode({"ai_review": invalid})

    def test_policy_review_providers_skips_gating_in_advisory_mode_only(self):
        self.assertEqual(gate.policy_review_providers({"ai_review": "advisory"}), set())
        self.assertEqual(
            gate.policy_review_providers(
                {"ai_review": "advisory", "codex_required": True, "ai_review_providers": ["codex", "claude"]}
            ),
            set(),
        )
        self.assertEqual(gate.policy_review_providers({"ai_review": "required"}), {"codex"})
        self.assertEqual(
            gate.policy_review_providers(
                {"ai_review": "required", "codex_required": False, "ai_review_providers": ["claude"]}
            ),
            {"claude"},
        )

    def _run_eval(self, policy, *, path="app.py", body="", labels=None, timeline=None):
        pull = {
            "number": 11,
            "state": "open",
            "draft": False,
            "head": {"sha": self.HEAD, "ref": "feat/advisory", "repo": {"full_name": "o/r"}},
            "base": {"ref": "main"},
            "user": {"login": "contributor"},
            "changed_files": 1,
            "body": body,
            "labels": [{"name": lbl} for lbl in (labels or [])],
        }
        file_entry = {
            "filename": path,
            "status": "modified",
            "additions": 1,
            "deletions": 0,
            "changes": 1,
            "patch": "@@ -1 +1 @@\n+line\n",
        }
        clean_tree = {"truncated": False, "tree": [{"path": path, "mode": "100644", "type": "blob"}]}

        def fake_request(_m, p, **_k):
            if p == "/repos/o/r/pulls/11":
                return pull
            if p == "/repos/o/r":
                return {"default_branch": "main"}
            if p == "/repos/o/r/branches/main":
                return {"commit": {"sha": self.BASE}}
            if p == f"/repos/o/r/compare/{self.BASE}...{self.HEAD}":
                return {"merge_base_commit": {"sha": self.BASE}, "files": [file_entry]}
            if p == f"/repos/o/r/git/trees/{self.HEAD}":
                return clean_tree
            return None

        with mock.patch.object(gate, "request", side_effect=fake_request), \
             mock.patch.object(gate, "load_policy", return_value=policy), \
             mock.patch.object(gate, "verify_script", return_value=None), \
             mock.patch.object(gate, "shared_head", return_value=False), \
             mock.patch.object(gate, "base_action_files", return_value=set()), \
             mock.patch.object(gate, "paginate", return_value=list(timeline or [])), \
             mock.patch.object(gate, "check_results", return_value=([], [], [], [])):
            return gate.evaluate("o/r", 11)

    def test_advisory_passes_t1_without_receipt_and_revalidates(self):
        policy = {
            "ai_review": "advisory",
            "codex_required": True,
            "required_checks": ["test"],
            "_source": "main",
            "_sha256": "p-adv",
        }
        verdict, reasons = self._run_eval(policy)
        self.assertEqual(reasons, [])
        self.assertEqual(verdict["verdict"], "pass")
        self.assertEqual(verdict["codex"], "skipped")
        self.assertEqual(verdict["review_providers"], [])

        pull = {
            "number": 11,
            "state": "open",
            "head": {"sha": self.HEAD},
            "base": {"ref": "main"},
            "body": "",
            "labels": [],
        }
        with mock.patch.object(gate, "request", return_value=pull), \
             mock.patch.object(gate, "load_policy", return_value=policy), \
             mock.patch.object(gate, "verify_script", return_value=None), \
             mock.patch.object(gate, "head_contains_base", return_value=(True, self.BASE)), \
             mock.patch.object(gate, "shared_head", return_value=False), \
             mock.patch.object(gate, "check_results", return_value=([], [], [], [])):
            gate.revalidate("o/r", verdict)

    def test_advisory_still_enforces_t2_label_and_template(self):
        policy = {
            "ai_review": "advisory",
            "owner_login": "owner-user",
            "required_checks": ["test"],
            "_source": "main",
            "_sha256": "p-adv-t2",
        }
        verdict, reasons = self._run_eval(policy, path=".github/workflows/ci.yml")
        self.assertEqual(verdict["tier"], "T2")
        self.assertEqual(verdict["verdict"], "fail")
        self.assertEqual(verdict["codex"], "skipped")
        self.assertTrue(any("owner-approved or agent-approved" in r for r in reasons))
        self.assertTrue(any("Fill in the AI" in r for r in reasons))


if __name__ == "__main__":
    unittest.main()

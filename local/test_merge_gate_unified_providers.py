import datetime as dt
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import merge_gate as gate
from test_merge_gate_receipts import AiReviewReceiptTests


class UnifiedReviewerProviderTests(unittest.TestCase):
    HEAD = "a" * 40

    def _receipt(
        self,
        login: str,
        review: dict[str, object],
        *,
        cid: int = 903,
        updated_at: str = "2026-12-07T16:40:00Z",
    ) -> dict[str, object]:
        comment = AiReviewReceiptTests.comment(
            self,
            login,
            "ai-review-receipt:v1",
            {"review": review},
            updated_at=updated_at,
        )
        comment["id"] = cid
        return comment

    def test_accepts_unified_org_ai_reviewer_multi_provider_receipts(self):
        for login in (
            "pigbibi-ai-reviewer[bot]",
            "qsl-ai-reviewer[bot]",
            "gdei-ai-reviewer[bot]",
            "cgl-ai-reviewer[bot]",
        ):
            for provider, model in (
                ("opencode", "glm-5.3"),
                ("deepseek", "deepseek-flash"),
                ("gemini", "gemini-3.8-flash"),
            ):
                with self.subTest(login=login, provider=provider):
                    comment = self._receipt(
                        login,
                        {
                            "provider": provider,
                            "model": model,
                            "commit_sha": self.HEAD,
                            "status": "completed",
                            "coverage": "complete",
                            "unresolved_findings": False,
                        },
                    )
                    latest = gate._collect_latest_provider_receipts([comment], self.HEAD, {provider}, None)
                    self.assertIn(provider, latest)
                    self.assertEqual(latest[provider].state, "success")

    def test_ignores_valid_receipt_for_provider_disabled_by_policy(self):
        gemini_receipt = self._receipt(
            "pigbibi-ai-reviewer[bot]",
            {
                "provider": "gemini",
                "model": "gemini-3.8-flash",
                "commit_sha": self.HEAD,
                "status": "completed",
                "coverage": "complete",
                "unresolved_findings": False,
            },
            cid=904,
        )
        with mock.patch.object(gate, "paginate", return_value=[gemini_receipt]):
            state, _ = gate.ai_review_verdict("o/r", 7, self.HEAD, allowed_providers={"opencode", "deepseek"})
        self.assertEqual(state, "pending")

    def test_rejects_spoofed_provider_outside_unified_allowlist(self):
        spoofed_codex = self._receipt(
            "pigbibi-ai-reviewer[bot]",
            {
                "provider": "codex",
                "commit_sha": self.HEAD,
                "status": "completed",
                "coverage": "complete",
                "unresolved_findings": False,
            },
            cid=905,
        )
        with mock.patch.object(gate, "paginate", return_value=[spoofed_codex]):
            state, note = gate.ai_review_verdict(
                "o/r", 7, self.HEAD, allowed_providers={"opencode", "deepseek", "codex"}
            )
        self.assertEqual(state, "failure")
        self.assertIn("match", note)

    def test_rejects_missing_provider_for_multi_provider_bot(self):
        missing_provider = self._receipt(
            "pigbibi-ai-reviewer[bot]",
            {
                "commit_sha": self.HEAD,
                "status": "completed",
                "coverage": "complete",
                "unresolved_findings": False,
            },
            cid=906,
        )
        with mock.patch.object(gate, "paginate", return_value=[missing_provider]):
            state, note = gate.ai_review_verdict("o/r", 7, self.HEAD, allowed_providers={"opencode", "deepseek"})
        self.assertEqual(state, "failure")
        self.assertIn("missing provider", note)

    def test_predated_receipt_respects_active_policy_for_unified_bot(self):
        cutoff = dt.datetime(2026, 12, 7, 16, 45, 0, tzinfo=dt.timezone.utc)
        predated_opencode = self._receipt(
            "pigbibi-ai-reviewer[bot]",
            {
                "provider": "opencode",
                "model": "glm-5.3",
                "commit_sha": self.HEAD,
                "status": "completed",
                "coverage": "complete",
                "unresolved_findings": False,
            },
            cid=907,
            updated_at="2026-12-07T16:40:00Z",
        )
        with mock.patch.object(gate, "paginate", return_value=[predated_opencode]):
            state, note = gate.ai_review_verdict(
                "o/r", 7, self.HEAD, allowed_providers={"opencode", "deepseek"}, base_changed_at=cutoff
            )
        self.assertEqual(state, "pending")
        self.assertIn("predates", note)

        predated_disabled_gemini = self._receipt(
            "pigbibi-ai-reviewer[bot]",
            {
                "provider": "gemini",
                "model": "gemini-3.8-flash",
                "commit_sha": self.HEAD,
                "status": "completed",
                "coverage": "complete",
                "unresolved_findings": False,
            },
            cid=908,
            updated_at="2026-12-07T16:41:00Z",
        )
        latest = gate._collect_latest_provider_receipts(
            [predated_disabled_gemini], self.HEAD, {"opencode", "deepseek"}, cutoff
        )
        self.assertEqual(latest, {})

    def test_rejects_ambiguous_multi_marker_comment_for_unified_bot(self):
        first = self._receipt(
            "pigbibi-ai-reviewer[bot]",
            {
                "provider": "opencode",
                "commit_sha": self.HEAD,
                "status": "completed",
                "coverage": "complete",
                "unresolved_findings": False,
            },
            cid=909,
        )
        second = self._receipt(
            "pigbibi-ai-reviewer[bot]",
            {
                "provider": "deepseek",
                "commit_sha": self.HEAD,
                "status": "completed",
                "coverage": "complete",
                "unresolved_findings": False,
            },
            cid=910,
        )
        combined = {**first, "body": f"{first['body']}\n{second['body']}"}
        with mock.patch.object(gate, "paginate", return_value=[combined]):
            state, note = gate.ai_review_verdict("o/r", 7, self.HEAD, allowed_providers={"opencode", "deepseek"})
        self.assertEqual(state, "failure")
        self.assertIn("Ambiguous or disallowed", note)

    def test_policy_review_providers_includes_gemini(self):
        self.assertEqual(
            gate.policy_review_providers(
                {"codex_required": False, "ai_review_providers": ["opencode", "deepseek", "gemini"]}
            ),
            {"opencode", "deepseek", "gemini"},
        )


if __name__ == "__main__":
    unittest.main()

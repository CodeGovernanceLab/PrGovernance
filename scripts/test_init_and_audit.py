import json
import tempfile
import unittest
from pathlib import Path

from scripts.init_repo import scaffold_repo
from scripts.org_audit import evaluate_repo_snapshot


class InitRepoAndAuditTests(unittest.TestCase):
    def test_scaffold_public_python_creates_required_baseline(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp)
            created = scaffold_repo(
                target,
                repo_slug="QuantStrategyLab/SampleService",
                visibility="public",
                stack="python",
                governance_root=Path(__file__).resolve().parents[1],
                pr_governance_sha="a" * 40,
            )
            self.assertIn("AGENTS.md", created)
            self.assertIn("CLAUDE.md", created)
            self.assertIn(".ruff.toml", created)
            self.assertIn(".importlinter", created)
            self.assertIn("pyrightconfig.json", created)
            self.assertEqual((target / "CLAUDE.md").read_text(encoding="utf-8"), "@AGENTS.md\n")
            wf = (target / ".github/workflows/risk-gate.yml").read_text(encoding="utf-8")
            self.assertIn("CodeGovernanceLab/PrGovernance/pr-governance@" + "a" * 40, wf)
            # PrGovernance#64 retires the scheduled nudge, so a new repository
            # must not get a review-request workflow.
            self.assertFalse((target / ".github/workflows/review-nudge.yml").exists())
            pyright = json.loads((target / "pyrightconfig.json").read_text(encoding="utf-8"))
            self.assertEqual(pyright["include"], ["src/sampleservice"])

    def test_scaffold_private_ts_adds_githooks_and_biome(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp)
            created = scaffold_repo(
                target,
                repo_slug="Pigbibi/PrivateWeb",
                visibility="private",
                stack="ts",
                governance_root=Path(__file__).resolve().parents[1],
            )
            self.assertIn(".githooks/pre-commit", created)
            self.assertIn("governance/policy.json", created)
            self.assertIn("biome.json", created)
            self.assertFalse((target / ".github/workflows/risk-gate.yml").exists())

    def test_audit_distinguishes_missing_vs_unverified_bp_and_private_hooks(self):
        sha = "b" * 40
        finding = evaluate_repo_snapshot(
            repo="QuantStrategyLab/Example",
            archived=False,
            visibility="public",
            has_agents_md=False,
            has_claude_md=True,
            has_branch_protection=False,
            pinned_shas=["c" * 40],
            canonical_sha=sha,
            oversized_files=[("src/big.py", 51200)],
        )
        self.assertIsNotNone(finding)
        assert finding is not None
        self.assertIn("missing AGENTS.md", finding.issues)
        self.assertIn("missing branch protection", finding.issues)
        self.assertTrue(any("stale PrGovernance SHA" in i for i in finding.issues))
        self.assertTrue(any("monolith files >=40KB" in i for i in finding.issues))

        unverified = evaluate_repo_snapshot(
            repo="QuantStrategyLab/Other",
            archived=False,
            visibility="public",
            has_agents_md=True,
            has_claude_md=True,
            has_branch_protection=None,
            pinned_shas=[sha],
            canonical_sha=sha,
            oversized_files=[],
        )
        self.assertIsNotNone(unverified)
        assert unverified is not None
        self.assertIn("branch protection unverified (token lacks admin:read)", unverified.issues)

        priv = evaluate_repo_snapshot(
            repo="Pigbibi/Private",
            archived=False,
            visibility="private",
            has_agents_md=True,
            has_claude_md=True,
            has_branch_protection=None,
            pinned_shas=[],
            canonical_sha="",
            oversized_files=[],
            has_githooks=False,
            has_precommit=False,
        )
        self.assertIsNotNone(priv)
        assert priv is not None
        self.assertIn("missing .githooks", priv.issues)
        self.assertIn("missing .pre-commit-config.yaml", priv.issues)

    def test_audit_flags_high_alerts_and_stale_schedule(self):
        finding = evaluate_repo_snapshot(
            repo="QuantStrategyLab/Example",
            archived=False,
            visibility="public",
            has_agents_md=True,
            has_claude_md=True,
            has_branch_protection=True,
            pinned_shas=["b" * 40],
            canonical_sha="b" * 40,
            oversized_files=[],
            open_high_alerts=3,
            schedule_issues=("scheduled workflow 'weekly' last succeeded 72.0h ago",),
        )
        self.assertIsNotNone(finding)
        assert finding is not None
        self.assertIn("3 open high/critical code-scanning alert(s)", finding.issues)
        self.assertIn("scheduled workflow 'weekly' last succeeded 72.0h ago", finding.issues)

        never_succeeded = evaluate_repo_snapshot(
            repo="QuantStrategyLab/Other",
            archived=False,
            visibility="public",
            has_agents_md=True,
            has_claude_md=True,
            has_branch_protection=True,
            pinned_shas=["b" * 40],
            canonical_sha="b" * 40,
            oversized_files=[],
            open_high_alerts=0,
            schedule_issues=("scheduled workflow 'nightly' has no successful run",),
        )
        self.assertIsNotNone(never_succeeded)
        assert never_succeeded is not None
        self.assertIn("scheduled workflow 'nightly' has no successful run", never_succeeded.issues)
        self.assertFalse(any("code-scanning" in issue for issue in never_succeeded.issues))

    def test_private_scaffold_copies_merge_gate_and_local_tool_audit(self):
        import shutil
        import subprocess
        from unittest import mock
        from scripts.org_audit import run_local_tool_audit

        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp)
            (target / "pyproject.toml").write_text("[project]\nname='demo'\n", encoding="utf-8")
            (target / "package.json").write_text("{}\n", encoding="utf-8")
            created = scaffold_repo(
                target,
                repo_slug="Pigbibi/PrivateApp",
                visibility="private",
                stack="python",
                governance_root=Path(__file__).resolve().parents[1],
            )
            self.assertIn("governance/merge_gate.py", created)
            self.assertTrue((target / "governance/merge_gate.py").is_file())

            fake_ok = subprocess.CompletedProcess([], 0, "", "")
            with mock.patch.object(shutil, "which", side_effect=lambda cmd: f"/usr/bin/{cmd}" if cmd in {"jscpd", "vulture"} else None):
                res = run_local_tool_audit(target, runner=lambda *a, **kw: fake_ok)
            self.assertEqual(res["jscpd"], "clean")
            self.assertEqual(res["vulture"], "clean")
            self.assertEqual(res["knip"], "skipped (not installed)")

    def test_audit_flags_missing_arch_guardrail_only_above_threshold(self):
        sha = "b" * 40
        large_missing = evaluate_repo_snapshot(
            repo="QuantStrategyLab/LargeService",
            archived=False,
            visibility="public",
            has_agents_md=True,
            has_claude_md=True,
            has_branch_protection=True,
            pinned_shas=[sha],
            canonical_sha=sha,
            oversized_files=[],
            has_arch_guardrail=False,
            code_file_count=20,
        )
        self.assertIsNotNone(large_missing)
        assert large_missing is not None
        self.assertIn(
            "missing architecture guardrail (import-linter/dependency-cruiser/detekt/swiftlint/archunit)",
            large_missing.issues,
        )

        small_exempt = evaluate_repo_snapshot(
            repo="QuantStrategyLab/SmallTool",
            archived=False,
            visibility="public",
            has_agents_md=True,
            has_claude_md=True,
            has_branch_protection=True,
            pinned_shas=[sha],
            canonical_sha=sha,
            oversized_files=[],
            has_arch_guardrail=False,
            code_file_count=19,
        )
        self.assertIsNone(small_exempt)

        large_guarded = evaluate_repo_snapshot(
            repo="QuantStrategyLab/GuardedService",
            archived=False,
            visibility="public",
            has_agents_md=True,
            has_claude_md=True,
            has_branch_protection=True,
            pinned_shas=[sha],
            canonical_sha=sha,
            oversized_files=[],
            has_arch_guardrail=True,
            code_file_count=50,
        )
        self.assertIsNone(large_guarded)

    def test_audit_flags_disabled_secret_scanning_and_push_protection(self):
        sha = "b" * 40
        finding = evaluate_repo_snapshot(
            repo="CodeGovernanceLab/Example",
            archived=False,
            visibility="public",
            has_agents_md=True,
            has_claude_md=True,
            has_branch_protection=True,
            pinned_shas=[sha],
            canonical_sha=sha,
            oversized_files=[],
            secret_scanning_enabled=False,
            push_protection_enabled=False,
        )
        self.assertIsNotNone(finding)
        assert finding is not None
        self.assertIn("secret scanning disabled", finding.issues)
        self.assertIn("secret scanning push protection disabled", finding.issues)


if __name__ == "__main__":
    unittest.main()

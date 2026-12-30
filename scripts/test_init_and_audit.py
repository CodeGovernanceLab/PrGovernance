import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from scripts import init_repo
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
            # Each edit of the Coordinator state comment would otherwise start a billed job.
            self.assertIn("!startsWith(github.event.comment.body || '', '<!-- agentops-state ')", wf)
            # PrGovernance#64 retires the scheduled nudge, so a new repository
            # must not get a review-request workflow.
            self.assertFalse((target / ".github/workflows/review-nudge.yml").exists())
            pyright = json.loads((target / "pyrightconfig.json").read_text(encoding="utf-8"))
            self.assertEqual(pyright["include"], ["src/sampleservice"])

    def test_public_scaffold_includes_the_policy_the_gate_requires(self):
        with tempfile.TemporaryDirectory() as tmp:
            created = scaffold_repo(Path(tmp), repo_slug="Org/New", visibility="public")
            self.assertIn(".github/governance/policy.json", created)
            policy = json.loads((Path(tmp) / ".github/governance/policy.json").read_text(encoding="utf-8"))
            self.assertEqual(policy["ai_review"], "advisory")

    def test_branch_protection_keeps_existing_rules(self):
        def answer(returncode, stdout="", stderr=""):
            return subprocess.CompletedProcess([], returncode, stdout=stdout, stderr=stderr)

        protected = json.dumps({"required_status_checks": {"strict": False, "contexts": ["test", "Gitleaks"]},
                                "required_pull_request_reviews": {"require_code_owner_reviews": True}})
        with mock.patch.object(init_repo.subprocess, "run", side_effect=[answer(0, protected), answer(0)]) as run:
            init_repo.apply_branch_protection("Org/Repo")
        command = run.call_args.args[0]
        self.assertEqual((command[3], command[4]), ("PATCH", "repos/Org/Repo/branches/main/protection/required_status_checks"))
        self.assertEqual(json.loads(run.call_args.kwargs["input"]),
                         {"strict": False, "contexts": ["test", "Gitleaks", "pr-template", "ai-review", "risk-gate"]})
        with mock.patch.object(init_repo.subprocess, "run", side_effect=[answer(1, stderr="HTTP 404"), answer(0)]) as run:
            init_repo.apply_branch_protection("Org/Repo")
        self.assertEqual(run.call_args.args[0][3], "PUT")
        with mock.patch.object(init_repo.subprocess, "run", return_value=answer(1, stderr="HTTP 502")) as run:
            self.assertRaises(RuntimeError, init_repo.apply_branch_protection, "Org/Repo")
        self.assertEqual(run.call_count, 1)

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

    def test_audit_namespace_recognizes_rulesets_and_fail_on_findings_exit_code(self):
        import base64
        import subprocess
        from unittest import mock
        from scripts import org_audit

        sha = "b" * 40
        wf_b64 = base64.b64encode(f"uses: CodeGovernanceLab/PrGovernance/pr-governance@{sha}\n".encode()).decode()

        def fake_runner(cmd, **_kw):
            joined = " ".join(cmd)
            if "repo list" in joined:
                return subprocess.CompletedProcess(cmd, 0, json.dumps([{
                    "name": "RuleOnly", "isArchived": False, "visibility": "PUBLIC",
                    "defaultBranchRef": {"name": "main"},
                }]), "")
            if "/git/trees/main" in joined:
                return subprocess.CompletedProcess(cmd, 0, json.dumps({"tree": [
                    {"path": "AGENTS.md", "type": "blob", "size": 10},
                    {"path": "CLAUDE.md", "type": "blob", "size": 10},
                    {"path": ".github/workflows/risk-gate.yml", "type": "blob", "size": 50},
                ]}), "")
            if "/branches/main/protection" in joined:
                return subprocess.CompletedProcess(cmd, 1, "", "gh: Branch not protected (HTTP 404)")
            if "/rules/branches/main" in joined:
                return subprocess.CompletedProcess(cmd, 0, json.dumps([{"type": "required_status_checks"}]), "")
            if "/contents/.github/workflows/risk-gate.yml" in joined:
                return subprocess.CompletedProcess(cmd, 0, wf_b64 + "\n", "")
            if "/actions/workflows" in joined:
                return subprocess.CompletedProcess(cmd, 0, json.dumps([{"workflows": []}]), "")
            if "/code-scanning/alerts" in joined:
                return subprocess.CompletedProcess(cmd, 0, json.dumps([[]]), "")
            if joined.endswith("api repos/CodeGovernanceLab/RuleOnly"):
                return subprocess.CompletedProcess(cmd, 0, json.dumps({
                    "security_and_analysis": {
                        "secret_scanning": {"status": "enabled"},
                        "secret_scanning_push_protection": {"status": "enabled"},
                    }
                }), "")
            return subprocess.CompletedProcess(cmd, 1, "", "not found")

        findings = org_audit.audit_namespace("CodeGovernanceLab", sha, runner=fake_runner)
        self.assertEqual(findings, [])

        with mock.patch.object(org_audit, "audit_namespace", return_value=[org_audit.RepoFinding("o/r", ("drift",))]):
            self.assertEqual(org_audit.main(["--owners", "o", "--canonical-sha", sha]), 0)
            self.assertEqual(org_audit.main(["--owners", "o", "--canonical-sha", sha, "--fail-on-findings"]), 1)

        seen_owners: list[str] = []
        with mock.patch.object(org_audit, "audit_namespace", side_effect=lambda owner, _sha, **_kw: seen_owners.append(owner) or []):
            self.assertEqual(org_audit.main(["--canonical-sha", sha]), 0)
        self.assertEqual(
            seen_owners,
            ["CodeGovernanceLab", "Pigbibi", "PigbibiGovOps", "GdeiAssistant", "QuantStrategyLab"],
        )

    def test_evaluate_org_installations_flags_builder_actions_write_and_broad_third_party(self):
        from scripts import org_audit

        findings = org_audit.evaluate_org_installations(
            "ExampleOrg",
            [
                {
                    "app_slug": "agentops-builder",
                    "repository_selection": "all",
                    "suspended_at": None,
                    "permissions": {"actions": "write", "contents": "write", "workflows": "write"},
                },
                {
                    "app_slug": "agentops-coordinator",
                    "repository_selection": "all",
                    "suspended_at": None,
                    "permissions": {"actions": "read", "contents": "write"},
                },
                {
                    "app_slug": "third-party-connector",
                    "repository_selection": "all",
                    "suspended_at": None,
                    "permissions": {"contents": "write", "workflows": "write"},
                },
                {
                    "app_slug": "scoped-helper",
                    "repository_selection": "selected",
                    "suspended_at": None,
                    "permissions": {"contents": "write"},
                },
            ],
        )
        by_repo = {f.repo: f.issues for f in findings}
        self.assertIn("ExampleOrg/app:agentops-builder", by_repo)
        self.assertIn("ExampleOrg/app:third-party-connector", by_repo)
        self.assertNotIn("ExampleOrg/app:agentops-coordinator", by_repo)
        self.assertNotIn("ExampleOrg/app:scoped-helper", by_repo)


if __name__ == "__main__":
    unittest.main()

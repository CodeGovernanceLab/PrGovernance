import unittest

from scripts.repo_config_audit import (
    DEFAULT_REQUIRED_GOV_VARS,
    OrgVariableMeta,
    evaluate_repo_config,
    is_var_visible,
)


def ruleset(*checks, enforcement="active"):
    return {
        "name": "Default",
        "enforcement": enforcement,
        "bypass_actors": [{"actor_type": "OrganizationAdmin"}],
        "rules": [{
            "type": "required_status_checks",
            "parameters": {"required_status_checks": list(checks)},
        }],
    }


def audit(*rulesets, enforced=True, workflow=True):
    return evaluate_repo_config(
        slug="example/project", visibility="public", archived=False, actions_enabled=True,
        has_risk_gate_workflow=workflow, has_enforced_policy=enforced, uses_ai_gateway=False,
        repo_vars=frozenset(DEFAULT_REQUIRED_GOV_VARS), org_vars={},
        rulesets=list(rulesets), has_classic_branch_protection=False, pinned_shas=[], canonical_sha="",
    )


class RepoConfigAuditTests(unittest.TestCase):
    def test_unpinned_includes_missing_null_and_nonpositive_ids(self):
        result = audit(ruleset(
            {"context": "test"}, {"context": "lint", "integration_id": None},
            {"context": "build", "integration_id": 0}, {"context": "docs", "integration_id": -1},
        ), enforced=False)
        self.assertEqual(result.issues, (
            "ruleset 'Default' has 4 required check(s) not pinned to an app (test, lint, build, docs)",
        ))

    def test_mixed_pins_and_missing_governance_across_active_rulesets(self):
        result = audit(
            ruleset({"context": "test", "integration_id": 15368}, {"context": "lint"}),
            ruleset({"context": "risk-gate", "integration_id": 15368}),
            ruleset({"context": "pr-template"}, enforcement="disabled"),
        )
        self.assertEqual(result.issues, (
            "ruleset 'Default' has 1 required check(s) not pinned to an app (lint)",
            "governance checks published but not required: pr-template, ai-review",
        ))

    def test_governance_finding_needs_both_policy_and_workflow(self):
        ci = ruleset({"context": "test", "integration_id": 15368})
        self.assertIsNone(audit(ci, enforced=False))
        self.assertIsNone(audit(ci, workflow=False))
        self.assertEqual(audit(ci).issues, (
            "governance checks published but not required: risk-gate, pr-template, ai-review",
        ))

    def test_missing_governance_reported_without_any_check_ruleset(self):
        finding = evaluate_repo_config(
            slug="example/private-repo", visibility="private", archived=False, actions_enabled=True,
            has_risk_gate_workflow=True, has_enforced_policy=True, uses_ai_gateway=False,
            repo_vars=frozenset(DEFAULT_REQUIRED_GOV_VARS), org_vars={},
            rulesets=[], has_classic_branch_protection=False, pinned_shas=[], canonical_sha="",
        )
        self.assertIsNotNone(finding)
        self.assertEqual(
            finding.issues,
            ("governance checks published but not required: risk-gate, pr-template, ai-review",),
        )

    def test_release_only_ruleset_does_not_cover_default_branch(self):
        release_rs = {
            "name": "Release only",
            "target": "branch",
            "enforcement": "active",
            "conditions": {"ref_name": {"include": ["refs/heads/release"], "exclude": []}},
            "bypass_actors": [{"actor_type": "OrganizationAdmin"}],
            "rules": [{
                "type": "required_status_checks",
                "parameters": {
                    "required_status_checks": [
                        {"context": "risk-gate", "integration_id": 15368},
                        {"context": "pr-template", "integration_id": 15368},
                        {"context": "ai-review", "integration_id": 15368},
                    ],
                },
            }],
        }
        result = audit(release_rs)
        self.assertIsNotNone(result)
        self.assertIn(
            "governance checks published but not required: risk-gate, pr-template, ai-review",
            result.issues,
        )
        self.assertIn("missing default-branch protection/ruleset", result.issues)

    def test_default_branch_excluded_ruleset_does_not_cover_default_branch(self):
        excluded_rs = {
            "name": "All except default",
            "target": "branch",
            "enforcement": "active",
            "conditions": {"ref_name": {"include": ["~ALL"], "exclude": ["~DEFAULT_BRANCH"]}},
            "bypass_actors": [{"actor_type": "OrganizationAdmin"}],
            "rules": [{
                "type": "required_status_checks",
                "parameters": {
                    "required_status_checks": [
                        {"context": "risk-gate", "integration_id": 15368},
                        {"context": "pr-template", "integration_id": 15368},
                        {"context": "ai-review", "integration_id": 15368},
                    ],
                },
            }],
        }
        result = audit(excluded_rs)
        self.assertIsNotNone(result)
        self.assertIn(
            "governance checks published but not required: risk-gate, pr-template, ai-review",
            result.issues,
        )

    def test_explicit_default_branch_condition_covers_governance(self):
        main_rs = {
            "name": "Default branch",
            "target": "branch",
            "enforcement": "active",
            "conditions": {"ref_name": {"include": ["~DEFAULT_BRANCH"], "exclude": []}},
            "bypass_actors": [{"actor_type": "OrganizationAdmin"}],
            "rules": [{
                "type": "required_status_checks",
                "parameters": {
                    "required_status_checks": [
                        {"context": "risk-gate", "integration_id": 15368},
                        {"context": "pr-template", "integration_id": 15368},
                        {"context": "ai-review", "integration_id": 15368},
                    ],
                },
            }],
        }
        self.assertIsNone(audit(main_rs))

    def test_free_org_selected_var_not_visible_to_private_repo(self) -> None:
        org_vars = {
            "AI_GATEWAY_URL": OrgVariableMeta("AI_GATEWAY_URL", "selected", frozenset({"QuantInternalOps"})),
            "RISK_GATE_OWNER": OrgVariableMeta("RISK_GATE_OWNER", "all"),
            "GOVERNANCE_REVIEWERS_JSON": OrgVariableMeta("GOVERNANCE_REVIEWERS_JSON", "all"),
        }
        self.assertFalse(
            is_var_visible(
                "AI_GATEWAY_URL",
                repo_name="QuantInternalOps",
                repo_visibility="private",
                repo_vars=frozenset(),
                org_vars=org_vars,
            )
        )
        self.assertTrue(
            is_var_visible(
                "AI_GATEWAY_URL",
                repo_name="QuantInternalOps",
                repo_visibility="private",
                repo_vars=frozenset({"AI_GATEWAY_URL"}),
                org_vars=org_vars,
            )
        )
        self.assertTrue(
            is_var_visible(
                "RISK_GATE_OWNER",
                repo_name="QuantInternalOps",
                repo_visibility="private",
                repo_vars=frozenset(),
                org_vars=org_vars,
            )
        )

    def test_detects_disabled_actions_deadlock_ruleset_missing_gateway_and_stale_pin(self) -> None:
        org_vars = {
            "RISK_GATE_OWNER": OrgVariableMeta("RISK_GATE_OWNER", "selected", frozenset({"PrivateRepo"})),
        }
        finding = evaluate_repo_config(
            slug="Org/PrivateRepo",
            visibility="private",
            archived=False,
            actions_enabled=False,
            has_risk_gate_workflow=True,
            has_enforced_policy=True,
            uses_ai_gateway=True,
            repo_vars=frozenset(),
            org_vars=org_vars,
            rulesets=[
                {
                    "id": 1,
                    "name": "Protect default branch",
                    "enforcement": "active",
                    "rules": [{"type": "required_status_checks"}],
                    "bypass_actors": [],
                }
            ],
            has_classic_branch_protection=False,
            pinned_shas=["1" * 40],
            canonical_sha="2" * 40,
        )
        self.assertIsNotNone(finding)
        joined = " | ".join(finding.issues)
        self.assertIn("GitHub Actions disabled", joined)
        self.assertIn("missing visible governance var RISK_GATE_OWNER", joined)
        self.assertIn("missing visible governance var RISK_GATE_OWNER_ID", joined)
        self.assertIn("missing visible governance var RISK_GATE_COORDINATOR", joined)
        self.assertIn("missing visible governance var RISK_GATE_COORDINATOR_ID", joined)
        self.assertIn("missing visible governance var GOVERNANCE_REVIEWERS_JSON", joined)
        self.assertIn("missing visible AI_GATEWAY_URL", joined)
        self.assertIn("stale PrGovernance SHA", joined)
        self.assertNotIn("bypass", joined)  # nobody may skip the checks: that is the design

    def test_unreadable_variables_are_not_reported_as_missing(self) -> None:
        finding = evaluate_repo_config(
            slug="Org/App", visibility="public", archived=False, actions_enabled=True,
            has_risk_gate_workflow=True, has_enforced_policy=False, uses_ai_gateway=True,
            repo_vars=None, org_vars={}, rulesets=[], has_classic_branch_protection=True,
            pinned_shas=[], canonical_sha="",
        )
        self.assertEqual(finding.issues, ("Actions variables unreadable",))

    def test_clean_repo_returns_none(self) -> None:
        org_vars = {
            **{name: OrgVariableMeta(name, "all") for name in DEFAULT_REQUIRED_GOV_VARS},
            "AI_GATEWAY_URL": OrgVariableMeta("AI_GATEWAY_URL", "all"),
        }
        finding = evaluate_repo_config(
            slug="Org/CleanRepo",
            visibility="public",
            archived=False,
            actions_enabled=True,
            has_risk_gate_workflow=True,
            has_enforced_policy=True,
            uses_ai_gateway=True,
            repo_vars=frozenset(),
            org_vars=org_vars,
            rulesets=[
                ruleset({"context": "risk-gate", "integration_id": 15368}),
                ruleset(
                    {"context": "pr-template", "integration_id": 15368},
                    {"context": "ai-review", "integration_id": 15368},
                ),
            ],
            has_classic_branch_protection=False,
            pinned_shas=["a" * 40],
            canonical_sha="a" * 40,
        )
        self.assertIsNone(finding)


if __name__ == "__main__":
    unittest.main()

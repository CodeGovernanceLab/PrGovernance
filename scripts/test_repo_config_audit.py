import unittest

from scripts.repo_config_audit import OrgVariableMeta, evaluate_repo_config, is_var_visible


class RepoConfigAuditTests(unittest.TestCase):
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
        self.assertIn("missing visible governance var GOVERNANCE_REVIEWERS_JSON", joined)
        self.assertIn("missing visible AI_GATEWAY_URL", joined)
        self.assertIn("stale PrGovernance SHA", joined)
        self.assertIn("empty bypass_actors", joined)

    def test_clean_repo_returns_none(self) -> None:
        org_vars = {
            "RISK_GATE_OWNER": OrgVariableMeta("RISK_GATE_OWNER", "all"),
            "GOVERNANCE_REVIEWERS_JSON": OrgVariableMeta("GOVERNANCE_REVIEWERS_JSON", "all"),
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
                {
                    "id": 1,
                    "name": "Protect default branch",
                    "enforcement": "active",
                    "rules": [{"type": "required_status_checks"}],
                    "bypass_actors": [{"actor_type": "OrganizationAdmin"}],
                }
            ],
            has_classic_branch_protection=False,
            pinned_shas=["a" * 40],
            canonical_sha="a" * 40,
        )
        self.assertIsNone(finding)


if __name__ == "__main__":
    unittest.main()

import io
import json
import subprocess
import unittest
from contextlib import redirect_stdout
from copy import deepcopy

from scripts.pin_ruleset_checks import main

REPO = "example/project"
HEAD = "a" * 40
PULLS = "/pulls?state=closed&base=release%2Fstable&sort=updated&direction=desc&per_page=100"
RUNS = f"/commits/{HEAD}/check-runs?filter=all&per_page=100"
STATUSES = f"/commits/{HEAD}/statuses?per_page=100"


def ruleset(rid, *checks):
    return {
        "id": rid,
        "name": f"Protect {rid}",
        "target": "branch",
        "enforcement": "active",
        "conditions": {"ref_name": {"include": ["~DEFAULT_BRANCH"], "exclude": []}},
        "bypass_actors": [{"actor_type": "OrganizationAdmin", "bypass_mode": "always"}],
        "rules": [
            {"type": "deletion"},
            {"type": "required_status_checks", "parameters": {
                "strict_required_status_checks_policy": True,
                "required_status_checks": list(checks),
            }},
            {"type": "pull_request", "parameters": {"required_approving_review_count": 1}},
        ],
    }


def checks(body):
    return body["rules"][1]["parameters"]["required_status_checks"]


class FakeGh:
    def __init__(self, *details):
        self.writes = []
        self.calls = []
        self.mismatch_repo = None
        self.fail = None
        self.fail_write = False
        self.fail_reread = False
        self.data = {
            "": {"default_branch": "release/stable"},
            "/rulesets?per_page=100": [{"id": rs["id"]} for rs in details],
            PULLS: [
                {"merged_at": None},
                {"merged_at": "2026-01-01T00:00:00Z", "head": {"sha": "b" * 40}},
                {"merged_at": "2026-01-02T00:00:00Z", "head": {"sha": HEAD}},
            ],
            RUNS: {"total_count": 2, "check_runs": [
                {"name": "test", "app": {"id": 15368}},
                {"name": "lint", "app": {"id": 42}},
            ]},
            STATUSES: [
                {"context": "risk-gate", "creator": {"login": "github-actions[bot]"}},
                {"context": "ai-review", "creator": {"login": "example-bot"}},
            ],
        }
        for rs in details:
            self.data[f"/rulesets/{rs['id']}"] = deepcopy(rs)

    def __call__(self, cmd, **kwargs):
        assert cmd[:2] == ["gh", "api"]
        path = cmd[2]
        _, owner, name, *parts = path.split("/")
        suffix = "/" + "/".join(parts) if parts else ""
        self.calls.append(path)
        if suffix == self.fail or (self.fail_reread and self.writes) or (self.fail_write and len(cmd) > 3):
            return subprocess.CompletedProcess(cmd, 1, "", "private diagnostic")
        if len(cmd) > 3:
            assert cmd[3:] == ["--method", "PUT", "--input", "-"]
            body = json.loads(kwargs["input"])
            self.writes.append((path, body))
            if f"{owner}/{name}" != self.mismatch_repo:
                self.data[suffix].update(body)
            # A successful PUT response alone cannot verify the persisted state.
            return subprocess.CompletedProcess(cmd, 0, json.dumps(body), "")
        return subprocess.CompletedProcess(cmd, 0, json.dumps(self.data[suffix]), "")


def invoke(gh, *args):
    out = io.StringIO()
    with redirect_stdout(out):
        code = main(["--repo", REPO, *args], runner=gh)
    return code, out.getvalue()


class PinRulesetChecksTests(unittest.TestCase):
    def test_dry_run_shows_only_observed_changes_without_writes(self):
        gh = FakeGh(ruleset(1, {"context": "test"}, {"context": "lint"}))
        code, output = invoke(gh, "--require", "risk-gate", "--require", "ai-review")
        self.assertEqual(code, 0)
        self.assertEqual(gh.writes, [])
        self.assertIn("Protect 1 | test | unpinned | 15368", output)
        self.assertIn("Protect 1 | risk-gate | absent | 15368", output)
        self.assertIn("SKIP lint: not observed from app 15368", output)
        self.assertIn("SKIP ai-review: not observed from app 15368", output)

    def test_apply_preserves_other_fields_pins_and_unobserved_checks(self):
        original = ruleset(
            1, {"context": "test", "integration_id": None}, {"context": "lint"},
            {"context": "risk-gate", "integration_id": 42}, {"context": "ai-review"},
        )
        gh = FakeGh(original)
        code, output = invoke(gh, "--apply", "--require", "risk-gate")
        self.assertEqual(code, 0)
        expected = deepcopy(original)
        del expected["id"]
        checks(expected)[0]["integration_id"] = 15368
        path = f"repos/{REPO}/rulesets/1"
        self.assertEqual(gh.writes, [(path, expected)])
        self.assertEqual(gh.calls[-2:], [path, path])
        self.assertIn("Verified ruleset 1", output)
        self.assertEqual(invoke(gh, "--apply")[0], 0)
        self.assertEqual(len(gh.writes), 1)

    def test_require_adds_observed_status_once_to_only_eligible_ruleset(self):
        unrelated = ruleset(4)
        unrelated["rules"] = [{"type": "deletion"}]
        gh = FakeGh(
            ruleset(1, {"context": "test"}), dict(ruleset(2), target="tag"),
            dict(ruleset(3), enforcement="evaluate"), unrelated,
        )
        code, _ = invoke(gh, "--require", "risk-gate", "--require", "risk-gate", "--apply")
        self.assertEqual(code, 0)
        self.assertEqual(len(gh.writes), 1)
        self.assertEqual(checks(gh.writes[0][1]), [
            {"context": "test", "integration_id": 15368},
            {"context": "risk-gate", "integration_id": 15368},
        ])

    def test_custom_app_cannot_use_actions_status(self):
        gh = FakeGh(ruleset(1, {"context": "risk-gate"}, {"context": "lint"}))
        code, _ = invoke(gh, "--apply", "--integration-id", "42")
        self.assertEqual(code, 0)
        self.assertEqual(checks(gh.writes[0][1]), [
            {"context": "risk-gate"}, {"context": "lint", "integration_id": 42},
        ])

    def test_multiple_rulesets_skip_add_but_pin_existing_entries(self):
        gh = FakeGh(ruleset(1, {"context": "test"}), ruleset(2, {"context": "lint"}))
        code, output = invoke(gh, "--apply", "--require", "risk-gate", "--require", "test")
        self.assertEqual(code, 0)
        self.assertIn("SKIP risk-gate: multiple rulesets", output)
        self.assertNotIn("SKIP test", output)
        self.assertEqual(len(gh.writes), 1)
        self.assertEqual(checks(gh.writes[0][1]), [{"context": "test", "integration_id": 15368}])

    def test_verify_mismatch_does_not_stop_next_repo(self):
        gh = FakeGh(ruleset(1, {"context": "test"}))
        gh.mismatch_repo = REPO
        code, output = invoke(gh, "--apply", "--repo", "example/next")
        self.assertNotEqual(code, 0)
        self.assertIn("VERIFY FAILED", output)
        self.assertIn("Verified ruleset 1", output)
        self.assertEqual(gh.writes[-1][0], "repos/example/next/rulesets/1")

    def test_failed_put_or_reread_is_not_reported_as_verified(self):
        for failure in ("fail_write", "fail_reread"):
            with self.subTest(failure=failure):
                gh = FakeGh(ruleset(1, {"context": "test"}))
                setattr(gh, failure, True)
                code, output = invoke(gh, "--apply")
                self.assertNotEqual(code, 0)
                self.assertIn("VERIFY FAILED" if gh.fail_reread else "PUT failed", output)
                self.assertNotIn("Verified ruleset", output)
                self.assertNotIn("private diagnostic", output)

    def test_failed_reads_never_use_partial_evidence_or_print_stderr(self):
        for endpoint in (PULLS, RUNS, STATUSES, "/rulesets/2"):
            with self.subTest(endpoint=endpoint):
                gh = FakeGh(ruleset(1, {"context": "test"}), ruleset(2))
                gh.fail = endpoint
                code, output = invoke(gh, "--apply")
                self.assertNotEqual(code, 0)
                self.assertEqual(gh.writes, [])
                self.assertNotIn("private diagnostic", output)

    def test_truncated_or_missing_evidence_prevents_all_writes(self):
        for endpoint in (PULLS, RUNS, STATUSES):
            with self.subTest(endpoint=endpoint):
                gh = FakeGh(ruleset(1, {"context": "test"}))
                if endpoint == PULLS:
                    gh.data[PULLS] = []
                elif endpoint == RUNS:
                    gh.data[RUNS]["total_count"] += 1
                else:
                    gh.data[STATUSES] *= 50
                code, output = invoke(gh, "--apply", "--require", "risk-gate")
                self.assertNotEqual(code, 0)
                self.assertEqual(gh.writes, [])
                self.assertIn("evidence unavailable", output)
                self.assertIn("SKIP test: not observed from app 15368", output)

    def test_full_pr_page_must_establish_latest_merge(self):
        gh = FakeGh(ruleset(1, {"context": "test"}))
        gh.data[PULLS] += [{"merged_at": None, "updated_at": "2026-01-03T00:00:00Z"}] * 97
        self.assertNotEqual(invoke(gh, "--apply")[0], 0)
        self.assertEqual(gh.writes, [])
        gh.data[PULLS][-1]["updated_at"] = "2026-01-01T00:00:00Z"
        self.assertEqual(invoke(gh, "--apply")[0], 0)
        self.assertEqual(len(gh.writes), 1)

    def test_missing_bypass_actors_cannot_be_replaced_with_empty_list(self):
        rs = ruleset(1, {"context": "test"})
        del rs["bypass_actors"]
        gh = FakeGh(rs)
        self.assertNotEqual(invoke(gh, "--apply")[0], 0)
        self.assertEqual(gh.writes, [])


if __name__ == "__main__":
    unittest.main()

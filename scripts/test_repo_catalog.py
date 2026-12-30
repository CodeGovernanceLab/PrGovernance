import contextlib
import io
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from scripts import org_audit, repo_catalog, repo_config_audit

ROWS = [
    {"name": "Org/open", "private": False, "archived": False, "default_branch": "main"},
    {"name": "Org/hidden-name", "private": True, "archived": False, "default_branch": "main"},
    {"name": "Org/old", "private": True, "archived": True, "default_branch": "main"},
]


def fails(cmd, **_kw):
    return subprocess.CompletedProcess(cmd, 1, "", "HTTP 404")


def archived_runner(cmd, **_kw):
    path = next(part for part in cmd if part.startswith("repos/")) if "api" in cmd else ""
    if "Org/old/environments?" in path:
        return subprocess.CompletedProcess(cmd, 0, "prod\n", "")
    if "Org/old/actions/secrets" in path:
        return subprocess.CompletedProcess(cmd, 0, "OLD_KEY\n", "")
    if "Org/old/environments/prod/secrets" in path:
        return subprocess.CompletedProcess(cmd, 0, "", "")
    return fails(cmd)


class RepoCatalogTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "catalog.json"
        self.path.write_text(json.dumps(ROWS), encoding="utf-8")
        self.catalog = repo_catalog.load_catalog(self.path)

    def test_an_owner_that_cannot_be_listed_is_a_finding(self):
        for audit in (
            org_audit.audit_namespace("Org", "a" * 40, runner=fails),
            org_audit.audit_namespace("Other", "a" * 40, runner=fails, catalog=self.catalog),
            repo_config_audit.audit_owner_configs("Org", canonical_sha="", runner=fails),
        ):
            self.assertEqual(len(audit), 1)

    def test_private_repositories_are_audited_and_archived_ones_only_for_secrets(self):
        found = org_audit.audit_namespace("Org", "a" * 40, runner=archived_runner, catalog=self.catalog)
        self.assertEqual({f.repo: f.private for f in found}, {"Org/open": False, "Org/hidden-name": True})
        found = org_audit.audit_namespace(
            "Org", "a" * 40, runner=archived_runner, catalog=self.catalog, check_archived=True)
        old = next(f for f in found if f.repo == "Org/old")
        self.assertEqual(old.issues, ("archived, but still holds secret OLD_KEY (repository)",))
        self.assertIn("unverified", " ".join(repo_catalog.leftover_credentials("Org/x", fails)))

    def test_config_audit_includes_private_unless_told_otherwise(self):
        def names(**kw):
            with mock.patch.object(repo_config_audit, "_audit_single_repo", side_effect=lambda owner, item, **_k:
                                   repo_config_audit.ConfigFinding(item["name"], "x", ("y",))):
                return [f.repo for f in repo_config_audit.audit_owner_configs(
                    "Org", canonical_sha="", runner=fails, catalog=self.catalog, **kw)]

        self.assertEqual(names(), ["hidden-name", "open"])
        self.assertEqual(names(include_private=False), ["open"])

    def test_private_names_never_reach_an_actions_log(self):
        org = [org_audit.RepoFinding("Org/hidden-name", ("secret path",), True), org_audit.RepoFinding("Org/open", ("x",))]
        config = [repo_config_audit.ConfigFinding("Org/hidden-name", "private", ("secret path",))]
        for flag, shown in (("true", False), ("", True)):
            out = io.StringIO()
            with (
                mock.patch.dict("os.environ", GITHUB_ACTIONS=flag), contextlib.redirect_stdout(out),
                mock.patch.object(org_audit, "audit_namespace", return_value=org),
                mock.patch.object(repo_config_audit, "audit_owner_configs", return_value=config),
            ):
                org_audit.main(["--owners", "Org", "--canonical-sha", "a" * 40])
                repo_config_audit.main(["--owners", "Org"])
            self.assertEqual("hidden-name" in out.getvalue(), shown)
            self.assertEqual("secret path" in out.getvalue(), shown)
            self.assertIn("Org/open", out.getvalue())


if __name__ == "__main__":
    unittest.main()

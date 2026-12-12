import contextlib
import io
import unittest
from unittest import mock

from test_merge_gate_audit import gate


class MergeSignerTests(unittest.TestCase):
    HEAD = "a" * 40
    BASE = "c" * 40
    MERGE = "b" * 40

    def setUp(self):
        # Isolate signer authorization from review receipt validation.
        reviews = mock.patch.object(gate, "_review_verdict_for_policy", return_value=("success", ""))
        reviews.start()
        self.addCleanup(reviews.stop)

    def _fixtures(self, policy):
        pull = {
            "number": 7,
            "state": "open",
            "draft": False,
            "head": {"sha": self.HEAD, "ref": "feat/x", "repo": {"full_name": "o/r"}},
            "base": {"ref": "main"},
            "user": {"login": "contributor"},
            "changed_files": 1,
            "body": "",
            "labels": [],
        }
        app_file = {
            "filename": "app.py",
            "status": "modified",
            "additions": 1,
            "deletions": 0,
            "changes": 1,
            "patch": "@@ -1 +1 @@\n+one\n",
        }
        claude_comment = {
            "user": {"login": "claude[bot]"},
            "updated_at": "2026-11-14T09:00:00Z",
            "body": '<!-- ai-review-receipt:v1 {"review":{"provider":"claude","commit_sha":"'
            + self.HEAD
            + '","status":"completed","unresolved_findings":0,"coverage":"complete"}} -->',
        }
        tree_payload = {
            "truncated": False,
            "tree": [{"path": "app.py", "mode": "100644", "type": "blob"}],
        }
        verdict = {
            "repo": "o/r",
            "pr": 7,
            "head_sha": self.HEAD,
            "base_ref": "main",
            "policy_ref": "main",
            "base_sha": self.BASE,
            "tier": "T1",
            "codex": "success",
            "review_providers": ["claude"],
            "label": None,
            "confirmed_by_owner": False,
            "checks": "skipped",
            "required_checks": [],
            "checks_note": "not required by policy",
            "bootstrap": False,
            "body_sha256": gate.hashlib.sha256(b"").hexdigest(),
            "policy_sha256": policy["_sha256"],
            "verdict": "pass",
            "reasons": [],
            "unscanned": [],
            "merge_method": "squash",
        }
        return pull, app_file, claude_comment, tree_payload, verdict

    def test_merge_refuses_unauthorized_or_unidentified_caller_before_put(self):
        base_policy = {
            "owner_login": "owner",
            "codex_required": False,
            "ai_review_providers": ["claude"],
            "require_checks": False,
            "_source": "main",
            "_sha256": "p-signer",
        }
        pull, app_file, claude_comment, tree_payload, verdict = self._fixtures(base_policy)

        for label, user_response, policy_override in (
            ("collaborator", {"login": "collaborator"}, {}),
            ("missing_login", {}, {}),
            ("empty_login", {"login": "   "}, {}),
            ("non_dict", None, {}),
            ("api_error", gate.ApiError(403, "Resource not accessible by integration"), {}),
            ("no_policy_signer", {"login": "owner"}, {"owner_login": ""}),
        ):
            with self.subTest(case=label):
                calls = []
                active_policy = {**base_policy, **policy_override}

                def fake_request(method, path, body=None, params=None, allow=()):
                    calls.append((method, path))
                    if path == "/repos/o/r/pulls/7":
                        return pull
                    if path == "/user":
                        if isinstance(user_response, Exception):
                            raise user_response
                        return user_response
                    if path == "/repos/o/r/pulls/7/merge":
                        raise AssertionError("PUT merge must not be issued for invalid verdict signer")
                    return None

                def fake_paginate(path, params=None):
                    if path.endswith("/comments"):
                        return [claude_comment]
                    return []

                with mock.patch.object(gate, "request", side_effect=fake_request), \
                     mock.patch.object(gate, "load_policy", return_value=active_policy), \
                     mock.patch.object(gate, "verify_script", return_value=None), \
                     mock.patch.object(gate, "head_contains_base", return_value=(True, self.BASE)), \
                     mock.patch.object(gate, "shared_head", return_value=False), \
                     mock.patch.object(gate, "paginate", side_effect=fake_paginate):
                    with self.assertRaises(gate.Refusal):
                        gate.merge("o/r", dict(verdict))
                self.assertFalse(any(m == "PUT" and p.endswith("/merge") for m, p in calls))

        # CLI: --dry-run does not require /user, while non-dry-run refuses collaborator before PUT /merge.
        cli_calls = []

        def cli_request(method, path, body=None, params=None, allow=()):
            cli_calls.append((method, path))
            if path == "/repos/o/r":
                return {"default_branch": "main"}
            if path == "/repos/o/r/pulls/7":
                return pull
            if path == "/repos/o/r/branches/main":
                return {"commit": {"sha": self.BASE}}
            if path == f"/repos/o/r/compare/{self.BASE}...{self.HEAD}":
                return {"merge_base_commit": {"sha": self.BASE}, "files": [app_file]}
            if path == f"/repos/o/r/git/trees/{self.HEAD}":
                return tree_payload
            if path == "/user":
                return {"login": "collaborator"}
            if path == "/repos/o/r/pulls/7/merge":
                raise AssertionError("CLI merge must not execute PUT /merge for collaborator")
            return None

        def cli_paginate(path, params=None):
            if path.endswith("/comments"):
                return [claude_comment]
            return []

        with mock.patch.object(gate, "request", side_effect=cli_request), \
             mock.patch.object(gate, "load_policy", return_value=base_policy), \
             mock.patch.object(gate, "verify_script", return_value=None), \
             mock.patch.object(gate, "shared_head", return_value=False), \
             mock.patch.object(gate, "base_action_files", return_value=set()), \
             mock.patch.object(gate, "paginate", side_effect=cli_paginate):
            dry_out = io.StringIO()
            with mock.patch.object(gate.sys, "argv", ["merge_gate.py", "--repo", "o/r", "--pr", "7", "--dry-run"]), \
                 contextlib.redirect_stdout(dry_out):
                self.assertEqual(gate.main(), 0)
            self.assertFalse(any(p == "/user" for _, p in cli_calls))

            err = io.StringIO()
            with mock.patch.object(gate.sys, "argv", ["merge_gate.py", "--repo", "o/r", "--pr", "7"]), \
                 contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(err):
                self.assertEqual(gate.main(), 2)
            self.assertIn("not an audit-accepted verdict signer", err.getvalue())
            self.assertFalse(any(m == "PUT" and p.endswith("/merge") for m, p in cli_calls))

    def test_verdict_signer_uses_graphql_viewer_for_app_tokens(self):
        policy = {"owner_login": "owner", "verdict_signers": ["agent-app[bot]"]}
        for label, viewer, accepted in (
            ("listed_app", {"login": "agent-app[bot]"}, True),
            ("unlisted_app", {"login": "other-app[bot]"}, False),
            ("no_viewer", None, False),
        ):
            with self.subTest(case=label):
                calls = []

                def fake_request(method, path, body=None, params=None, allow=()):
                    calls.append((method, path))
                    if path == "/user":
                        raise gate.ApiError(403, "Resource not accessible by integration")
                    if path == "/graphql":
                        return {"data": {"viewer": viewer}}
                    raise AssertionError(f"unexpected {method} {path}")

                with mock.patch.object(gate, "request", side_effect=fake_request):
                    if accepted:
                        self.assertEqual(gate._require_verdict_signer(policy), "agent-app[bot]")
                    else:
                        with self.assertRaises(gate.Refusal):
                            gate._require_verdict_signer(policy)
                self.assertIn(("POST", "/graphql"), calls)

        def server_error(method, path, body=None, params=None, allow=()):
            raise gate.ApiError(500, "boom")

        with mock.patch.object(gate, "request", side_effect=server_error):
            with self.assertRaises(gate.Refusal):
                gate._require_verdict_signer(policy)

    def test_merge_and_audit_share_verdict_signers_policy(self):
        policy = {
            "owner_login": "owner",
            "verdict_signers": ["release-bot"],
            "codex_required": False,
            "ai_review_providers": ["claude"],
            "require_checks": False,
            "audit_since": "",
            "audit_ignore_prs": [],
            "_source": "main",
            "_sha256": "p-signer",
        }
        pull, _, claude_comment, _, verdict = self._fixtures(policy)

        for caller_login in ("owner", "release-bot"):
            with self.subTest(caller=caller_login):
                posted = []

                def merge_request(method, path, body=None, params=None, allow=()):
                    if path == "/repos/o/r/pulls/7":
                        return pull
                    if path == "/user":
                        return {"login": caller_login}
                    if method == "PUT" and path == "/repos/o/r/pulls/7/merge":
                        return {"merged": True, "sha": self.MERGE}
                    if method == "POST" and path == "/repos/o/r/issues/7/comments":
                        posted.append(body["body"])
                        return {"id": 1}
                    return None

                with mock.patch.object(gate, "request", side_effect=merge_request), \
                     mock.patch.object(gate, "load_policy", return_value=policy), \
                     mock.patch.object(gate, "verify_script", return_value=None), \
                     mock.patch.object(gate, "head_contains_base", return_value=(True, self.BASE)), \
                     mock.patch.object(gate, "shared_head", return_value=False), \
                     mock.patch.object(gate, "paginate", side_effect=lambda p, params=None: [claude_comment] if p.endswith("/comments") else []):
                    result = gate.merge("o/r", dict(verdict))
                self.assertEqual(result["sha"], self.MERGE)
                self.assertEqual(len(posted), 1)

                merged_pull = {
                    "number": 7,
                    "merged_at": "2026-11-14T10:00:00Z",
                    "base": {"ref": "main"},
                    "head": {"sha": self.HEAD},
                    "merge_commit_sha": self.MERGE,
                }
                audit_comments = [{"user": {"login": caller_login}, "body": posted[0]}]

                def audit_request(method, path, body=None, params=None, allow=()):
                    if path == "/repos/o/r":
                        return {"default_branch": "main"}
                    if path == "/repos/o/r/pulls":
                        return [merged_pull] if params and params.get("page") == 1 else []
                    if path == "/repos/o/r/commits":
                        return [{"sha": self.MERGE, "parents": []}]
                    return []

                with mock.patch.object(gate, "request", side_effect=audit_request), \
                     mock.patch.object(gate, "paginate", lambda path, params=None: audit_comments if path.endswith("/comments") else []), \
                     mock.patch.object(gate, "branch_activities", return_value=[]), \
                     mock.patch.object(gate, "load_policy", return_value=policy), \
                     mock.patch.object(gate, "verify_script", return_value=None):
                    self.assertEqual(gate.audit("o/r", 20, False), 0)

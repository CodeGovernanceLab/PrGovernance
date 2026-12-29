"""A changed base branch blocks a pull request only when the change can matter to it."""

import importlib.util
import re
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("merge_gate_base_drift", ROOT / "merge_gate.py")
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)

FORK, BASE, HEAD = "a" * 40, "b" * 40, "c" * 40
STALE = "Base branch advanced since this head was built; update the branch first"


def names(*paths):
    return [{"filename": path} for path in paths]


def matters(base_files, own_files, *, status="ahead", fork=FORK):
    compared = {"status": status, "files": base_files}
    with mock.patch.object(gate, "request", return_value=compared) as request:
        result = gate.base_drift_matters("o/r", BASE, {"merge_base_commit": {"sha": fork}}, own_files)
    if fork == FORK:
        request.assert_called_once_with("GET", f"/repos/o/r/compare/{FORK}...{BASE}", allow=(404, 422))
    return result


class BaseDriftTests(unittest.TestCase):
    def test_unrelated_base_changes_do_not_matter(self):
        self.assertFalse(matters(names("other.py", "docs/x.md"), names("app.py")))
        self.assertFalse(matters(names("package.json"), names("docs/x.md")))

    def test_related_base_changes_matter(self):
        self.assertTrue(matters(names("app.py"), names("app.py")))
        self.assertTrue(matters([{"filename": "new.py", "previous_filename": "app.py"}], names("app.py")))
        self.assertTrue(matters(names("app.py"), [{"filename": "new.py", "previous_filename": "app.py"}]))
        self.assertTrue(matters(names("governance/merge_gate.py"), names("docs/x.md")))
        for manifest in ("pyproject.toml", "sources/a/requirements.txt", "web/package-lock.json"):
            self.assertTrue(matters(names(manifest), names("app.py")), manifest)

    def test_unclear_evidence_matters(self):
        many = names(*(f"f{i}.py" for i in range(300)))
        for base_files in ([], None, {}, many, ["other.py"]):
            self.assertTrue(matters(base_files, names("app.py")))
        self.assertTrue(matters(names("other.py"), []))
        self.assertTrue(matters(names("other.py"), names("app.py"), status="diverged"))
        self.assertTrue(matters(names("other.py"), names("app.py"), fork="unknown"))
        with mock.patch.object(gate, "request", return_value=None):
            self.assertTrue(gate.base_drift_matters("o/r", BASE, {"merge_base_commit": {"sha": FORK}}, names("app.py")))
            self.assertTrue(gate.base_drift_matters("o/r", BASE, None, names("app.py")))

    def test_the_verdict_uses_the_rule(self):
        own = [{"filename": "app.py", "status": "modified", "changes": 1, "patch": "@@ -1 +1 @@\n-a\n+b\n"}]

        def evaluate(base_path):
            def request(method, path, **kwargs):
                if path.endswith("/branches/main"):
                    return {"commit": {"sha": BASE}}
                if path.endswith(f"/compare/{BASE}...{HEAD}"):
                    return {"merge_base_commit": {"sha": FORK}, "files": own}
                if path.endswith(f"/compare/{FORK}...{BASE}"):
                    return {"status": "ahead", "files": names(base_path)}
                raise AssertionError(path)

            with mock.patch.object(gate, "request", side_effect=request), \
                 mock.patch.object(gate, "shared_head", return_value=False), \
                 mock.patch.object(gate, "symlink_entries", return_value=([], True)):
                return gate._evaluate_diff_and_tree("o/r", 7, {"changed_files": 1}, HEAD, "main")[-1]

        self.assertEqual(evaluate("other.py"), [])
        self.assertEqual(evaluate("app.py"), [STALE])

    def test_the_merge_step_still_refuses_a_base_that_moved_after_the_verdict(self):
        verdict = {"pr": 7, "head_sha": HEAD, "base_ref": "main", "base_sha": BASE,
                   "body_sha256": gate.hashlib.sha256(b"").hexdigest(), "policy_sha256": "p"}
        pull = {"state": "open", "head": {"sha": HEAD}, "base": {"ref": "main"}, "body": ""}

        def revalidate(base_now):
            with mock.patch.object(gate, "request", return_value=pull), \
                 mock.patch.object(gate, "load_policy", return_value={"_sha256": "p"}), \
                 mock.patch.object(gate, "verify_script"), \
                 mock.patch.object(gate, "head_contains_base", return_value=(False, base_now)), \
                 mock.patch.object(gate, "shared_head", return_value=False):
                gate.revalidate("o/r", verdict)

        revalidate(BASE)
        with self.assertRaisesRegex(gate.Refusal, "Base advanced"):
            revalidate("d" * 40)

    def test_same_patterns_as_the_shared_gate(self):
        source = (ROOT.parent / "pr-governance/scripts/gate.cjs").read_text(encoding="utf-8")
        for name, pattern in (("BASE_BUILD_MANIFEST_RE", gate.BUILD_MANIFEST), ("BASE_NON_CODE_PATH_RE", gate.DRIFT_NON_CODE)):
            shared = re.search(rf"const {name} = /(.*)/i;", source).group(1)
            self.assertEqual(pattern.pattern, shared.replace("\\/", "/"))


if __name__ == "__main__":
    unittest.main()

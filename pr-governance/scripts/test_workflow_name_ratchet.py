import contextlib
import io
import subprocess
import tempfile
import unittest
from pathlib import Path

from workflow_name_ratchet import check_name, evaluate, extract_names, main


class NameRuleTests(unittest.TestCase):
    def test_extract_dot_and_bracket(self):
        text = "a: ${{ secrets.FOO_KEY }} b: ${{ vars['BAR_ID'] }} ${{ secrets.inherit }} ${{ github.token }}"
        self.assertEqual(extract_names(text), {"FOO_KEY", "BAR_ID"})

    def test_good_names_pass(self):
        for name in [
            "GITHUB_TOKEN", "DEPLOY_WIF_PROVIDER", "DEPLOY_SERVICE_ACCOUNT", "APP_PROJECT_ID",
            "CLOUDFLARE_API_TOKEN", "TELEGRAM_BOT_TOKEN", "ALERTS_TELEGRAM_CHAT_ID",
            "BUILDER_APP_ID", "BUILDER_APP_PRIVATE_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY",
        ]:
            self.assertIsNone(check_name(name), name)

    def test_bad_names_flagged(self):
        for name in [
            "myToken", "api-key", "Deploy_Key", "PROD_WORKLOAD_IDENTITY_PROVIDER",
            "PROD_WORKLOAD_IDENTITY_SERVICE_ACCOUNT", "PROD_GCP_WIF_PROVIDER", "CF_API_TOKEN",
            "TG_BOT_TOKEN", "TELEGRAM_TOKEN", "BOT_GITHUB_APP_ID", "CLAUDE_KEY", "GPT_TOKEN",
        ]:
            self.assertIsNotNone(check_name(name), name)

    def test_existing_names_grandfathered(self):
        findings = evaluate({"CF_OLD"}, {"a.yml": {"CF_OLD", "CF_NEW", "GOOD_NAME"}})
        self.assertEqual([(f, n) for f, n, _ in findings], [("a.yml", "CF_NEW")])


class GitIntegrationTests(unittest.TestCase):
    def run_git(self, repo, *args):
        subprocess.run(
            ["git", "-C", str(repo), "-c", "user.name=t", "-c", "user.email=t@example.com", *args],
            check=True, capture_output=True,
        )

    def test_main_is_advisory_and_only_checks_new_names(self):
        with tempfile.TemporaryDirectory() as tmp:
            repo = Path(tmp)
            wf = repo / ".github" / "workflows"
            wf.mkdir(parents=True)
            self.run_git(repo, "init", "-q", "-b", "main")
            (wf / "a.yml").write_text("x: ${{ secrets.CF_OLD }}\n")
            self.run_git(repo, "add", ".")
            self.run_git(repo, "commit", "-qm", "base")
            self.run_git(repo, "checkout", "-q", "-b", "pr")
            (wf / "a.yml").write_text("x: ${{ secrets.CF_OLD }} ${{ secrets.TG_TOKEN }}\n")
            self.run_git(repo, "commit", "-qam", "head")
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                code = main(["--repo", str(repo), "--base-ref", "main", "--head-ref", "pr"])
            self.assertEqual(code, 0)
            self.assertIn("::warning file=.github/workflows/a.yml::New secret/variable name TG_TOKEN", out.getvalue())
            self.assertNotIn("CF_OLD", out.getvalue())


if __name__ == "__main__":
    unittest.main()

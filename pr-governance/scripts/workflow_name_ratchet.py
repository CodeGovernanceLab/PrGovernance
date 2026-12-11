#!/usr/bin/env python3
"""Advisory naming check for secrets/vars newly referenced in workflow changes.

Only names that appear in the head workflows and nowhere in the base workflows
are checked, so existing names are grandfathered. Findings are emitted as
GitHub warning annotations and a step summary; the exit code stays 0.
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
from pathlib import Path

REF_RE = re.compile(r"""\b(?:secrets|vars)(?:\.([A-Za-z0-9_-]+)|\[\s*['"]([A-Za-z0-9_-]+)['"]\s*\])""")
UPPER_SNAKE_RE = re.compile(r"^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*$")
WORKFLOW_RE = re.compile(r"^\.github/workflows/[^/]+\.ya?ml$")

# (pattern, advice) applied in order; the first match wins.
RULES: list[tuple[re.Pattern[str], str]] = [
    (re.compile(r"_WORKLOAD_IDENTITY_PROVIDER$|_GCP_WIF_PROVIDER$"),
     "GCP OIDC provider should be <PURPOSE>_WIF_PROVIDER (deploy identities: DEPLOY_WIF_PROVIDER)"),
    (re.compile(r"_WORKLOAD_IDENTITY_SERVICE_ACCOUNT$"),
     "GCP service account should be <PURPOSE>_SERVICE_ACCOUNT (deploy identities: DEPLOY_SERVICE_ACCOUNT)"),
    (re.compile(r"^CF_"), "Cloudflare names should use the CLOUDFLARE_ prefix"),
    (re.compile(r"^TG_|^TELEGRAM_TOKEN$|_TELEGRAM_TOKEN$"),
     "Telegram names should be [<PURPOSE>_]TELEGRAM_BOT_TOKEN / [<PURPOSE>_]TELEGRAM_CHAT_ID"),
    (re.compile(r"(?:^|_)GITHUB_APP_"),
     "GitHub App names should be <PURPOSE>_APP_ID / <PURPOSE>_APP_PRIVATE_KEY"),
    (re.compile(r"^(?:CLAUDE|GPT|CHATGPT|OPENAI|ANTHROPIC|GEMINI)_(?:KEY|TOKEN)$|^(?:CLAUDE|GPT)_API_KEY$"),
     "AI keys should be ANTHROPIC_API_KEY, GEMINI_API_KEY or OPENAI_API_KEY"),
]


def extract_names(text: str) -> set[str]:
    return {m.group(1) or m.group(2) for m in REF_RE.finditer(text)} - {"inherit"}


def check_name(name: str) -> str | None:
    if not UPPER_SNAKE_RE.match(name):
        return "use UPPER_SNAKE_CASE"
    for pattern, advice in RULES:
        if pattern.search(name):
            return advice
    return None


def evaluate(base_names: set[str], head_by_file: dict[str, set[str]]) -> list[tuple[str, str, str]]:
    """Return (file, name, advice) for newly added names that break the standard."""
    findings = []
    for rel in sorted(head_by_file):
        for name in sorted(head_by_file[rel] - base_names):
            advice = check_name(name)
            if advice:
                findings.append((rel, name, advice))
    return findings


def git(repo: Path, *args: str) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(["git", "-C", str(repo), *args], capture_output=True)


def read_blob(repo: Path, ref: str, rel: str) -> str:
    proc = git(repo, "show", f"{ref}:{rel}")
    return proc.stdout.decode("utf-8", "replace") if proc.returncode == 0 else ""


def workflows_at(repo: Path, ref: str) -> list[str]:
    proc = git(repo, "ls-tree", "-r", "--name-only", ref, ".github/workflows")
    return [p for p in proc.stdout.decode().splitlines() if WORKFLOW_RE.match(p)]


def changed_workflows(repo: Path, base_ref: str, head_ref: str) -> list[str]:
    proc = git(repo, "diff", "--name-only", "--diff-filter=AM", f"{base_ref}...{head_ref}", "--", ".github/workflows")
    return [p for p in proc.stdout.decode().splitlines() if WORKFLOW_RE.match(p)]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path.cwd())
    parser.add_argument("--base-ref", required=True)
    parser.add_argument("--head-ref", default="HEAD")
    args = parser.parse_args(argv)

    base_names: set[str] = set()
    for rel in workflows_at(args.repo, args.base_ref):
        base_names |= extract_names(read_blob(args.repo, args.base_ref, rel))
    head_by_file = {
        rel: extract_names(read_blob(args.repo, args.head_ref, rel))
        for rel in changed_workflows(args.repo, args.base_ref, args.head_ref)
    }

    findings = evaluate(base_names, head_by_file)
    lines = []
    for rel, name, advice in findings:
        print(f"::warning file={rel}::New secret/variable name {name}: {advice}")
        lines.append(f"- `{name}` in `{rel}`: {advice}")
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary and lines:
        with open(summary, "a", encoding="utf-8") as fh:
            fh.write("### Secret/variable naming (advisory)\n\n" + "\n".join(lines) + "\n")
    print(f"Workflow name check (advisory): {len(head_by_file)} changed workflows, {len(findings)} naming warnings.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

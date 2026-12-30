#!/usr/bin/env python3
"""Centralized drift and monolith audit for GitHub namespaces and local private repos."""

from __future__ import annotations

import argparse
import base64
import json
import re
import subprocess
import sys
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

sys.path.insert(0, str(Path(__file__).resolve().parent))
import repo_catalog  # noqa: E402

PIN_RE = re.compile(r"CodeGovernanceLab/PrGovernance/pr-governance@([0-9a-f]{40})")


@dataclass(frozen=True)
class RepoFinding:
    repo: str
    issues: tuple[str, ...]
    private: bool = False


def evaluate_repo_snapshot(
    *,
    repo: str,
    archived: bool,
    visibility: str,
    has_agents_md: bool,
    has_claude_md: bool,
    has_branch_protection: bool | None,
    pinned_shas: list[str],
    canonical_sha: str,
    oversized_files: list[tuple[str, int]],
    max_file_bytes: int = 40960,
    has_githooks: bool | None = None,
    has_precommit: bool | None = None,
    open_high_alerts: int | None = None,
    schedule_issues: tuple[str, ...] = (),
    has_arch_guardrail: bool | None = None,
    code_file_count: int = 0,
    min_code_files_for_arch_guardrail: int = 20,
    secret_scanning_enabled: bool | None = None,
    push_protection_enabled: bool | None = None,
) -> RepoFinding | None:
    """Evaluate a repository snapshot and return drift/monolith findings if any."""
    if archived:
        return None
    issues: list[str] = []
    if not has_agents_md:
        issues.append("missing AGENTS.md")
    if not has_claude_md:
        issues.append("missing CLAUDE.md")
    if visibility.lower() == "public":
        if has_branch_protection is False:
            issues.append("missing branch protection")
        elif has_branch_protection is None:
            issues.append("branch protection unverified (token lacks admin:read)")
        if not pinned_shas:
            issues.append("missing PrGovernance workflow pin")
        elif any(sha != canonical_sha for sha in pinned_shas):
            stale = sorted({sha[:8] for sha in pinned_shas if sha != canonical_sha})
            issues.append(f"stale PrGovernance SHA ({', '.join(stale)} != {canonical_sha[:8]})")
        if secret_scanning_enabled is False:
            issues.append("secret scanning disabled")
        if push_protection_enabled is False:
            issues.append("secret scanning push protection disabled")
    else:
        if has_githooks is False:
            issues.append("missing .githooks")
        if has_precommit is False:
            issues.append("missing .pre-commit-config.yaml")
    if open_high_alerts is not None and open_high_alerts > 0:
        issues.append(f"{open_high_alerts} open high/critical code-scanning alert(s)")
    if has_arch_guardrail is False and code_file_count >= min_code_files_for_arch_guardrail:
        issues.append("missing architecture guardrail (import-linter/dependency-cruiser/detekt/swiftlint/archunit)")
    issues.extend(schedule_issues)
    big = [f"{p} ({sz // 1024}KB)" for p, sz in oversized_files if sz >= max_file_bytes]
    if big:
        issues.append(f"monolith files >=40KB: {', '.join(big[:5])}")
    return RepoFinding(repo=repo, issues=tuple(issues)) if issues else None


def _gh_json_status(args: list[str], runner: Callable[..., subprocess.CompletedProcess]) -> tuple[int, object]:
    res = runner(["gh", *args], capture_output=True, text=True, check=False)
    if res.returncode != 0 or not res.stdout.strip():
        return res.returncode, res.stderr or res.stdout
    try:
        return 0, json.loads(res.stdout)
    except json.JSONDecodeError:
        return res.returncode, None



def _parse_utc(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def _scheduled_workflow_issues(
    slug: str,
    runner: Callable[..., subprocess.CompletedProcess],
) -> tuple[str, ...]:
    """Report scheduled workflows that are disabled, failing or long silent."""
    rc, pages = _gh_json_status(
        ["api", "--paginate", "--slurp", f"repos/{slug}/actions/workflows?per_page=100"],
        runner,
    )
    if rc != 0 or not isinstance(pages, list):
        return ()
    workflows = [wf for page in pages if isinstance(page, dict) for wf in page.get("workflows", [])]
    issues: list[str] = []
    for wf in workflows:
        path = wf.get("path") or ""
        if not path.startswith(".github/workflows/"):
            continue
        rc, content = _gh_json_status(
            ["api", f"repos/{slug}/contents/{path}"],
            runner,
        )
        if rc != 0 or not isinstance(content, dict) or not content.get("content"):
            continue
        try:
            text = base64.b64decode(content["content"]).decode("utf-8", errors="ignore")
        except Exception:
            continue
        if not re.search(r"(?m)^\s*schedule\s*:", text):
            continue
        name = wf.get("name") or path
        if wf.get("state") == "disabled_inactivity":
            issues.append(f"scheduled workflow '{name}' is disabled by inactivity")
            continue
        if wf.get("state") != "active":
            continue
        rc, runs = _gh_json_status(
            ["api", f"repos/{slug}/actions/runs?event=schedule&per_page=1&workflow_id={wf.get('id')}"],
            runner,
        )
        if rc != 0 or not isinstance(runs, dict):
            continue
        rows = runs.get("workflow_runs", [])
        if not rows:
            issues.append(f"scheduled workflow '{name}' has no scheduled run")
            continue
        latest = rows[0]
        conclusion = latest.get("conclusion")
        if conclusion in {"failure", "timed_out", "cancelled", "startup_failure"}:
            issues.append(f"scheduled workflow '{name}' last run was {conclusion}")
        stamp = latest.get("updated_at") or latest.get("created_at")
        if stamp:
            age_days = (datetime.now(timezone.utc) - _parse_utc(stamp)).total_seconds() / 86400
            if age_days > 40:
                issues.append(f"scheduled workflow '{name}' has not run for {age_days:.0f} days")
    return tuple(issues)


def _open_high_alerts(
    slug: str,
    runner: Callable[..., subprocess.CompletedProcess],
) -> int | None:
    rc, pages = _gh_json_status(
        [
            "api",
            "--paginate",
            "--slurp",
            f"repos/{slug}/code-scanning/alerts?state=open&per_page=100",
        ],
        runner,
    )
    if rc != 0 or not isinstance(pages, list):
        return None
    alerts = [alert for page in pages if isinstance(page, list) for alert in page]
    return sum(
        1
        for alert in alerts
        if (alert.get("rule") or {}).get("security_severity_level") in {"high", "critical"}
    )

_CODE_EXTS = (".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".java", ".kt", ".swift", ".go", ".rs")
_IGNORED_PARTS = {".git", "node_modules", "vendor", "dist", "build", ".venv", "venv", "Pods", "target", "external"}


def _count_code_files_and_guardrail(paths: dict[str, int] | list[str]) -> tuple[int, bool]:
    """Count non-test/non-vendor code files and detect static architecture guardrail configs."""
    code_count = 0
    has_guardrail = False
    for rel in paths:
        p = Path(rel)
        parts_lower = {part.lower() for part in p.parts}
        if any(part in _IGNORED_PARTS for part in p.parts):
            continue
        name_lower = p.name.lower()
        if (
            name_lower in {".importlinter", "importlinter.toml", ".swiftlint.yml"}
            or "dependency-cruiser" in name_lower
            or "depcruise" in name_lower
            or name_lower.startswith("knip.")
            or "detekt" in name_lower
            or "archunit" in name_lower
            or "archtest" in name_lower
        ):
            has_guardrail = True
        if (
            p.suffix.lower() in _CODE_EXTS
            and ".generated." not in name_lower
            and not name_lower.endswith((".min.js", ".d.ts"))
            and "test" not in parts_lower
            and "tests" not in parts_lower
            and "__tests__" not in parts_lower
            and not any(k in name_lower for k in ("test_", "_test.", ".test.", ".spec."))
        ):
            code_count += 1
    return code_count, has_guardrail


def _has_branch_protection(
    slug: str, branch: str, runner: Callable[..., subprocess.CompletedProcess]
) -> bool | None:
    """Return None when the token cannot tell."""
    bp_rc, bp = _gh_json_status(["api", f"repos/{slug}/branches/{branch}/protection"], runner)
    if bp_rc == 0 and isinstance(bp, dict) and "required_status_checks" in bp:
        return True
    rs_rc, rules = _gh_json_status(["api", f"repos/{slug}/rules/branches/{branch}"], runner)
    if rs_rc == 0 and isinstance(rules, list) and any(r.get("type") == "required_status_checks" for r in rules):
        return True
    return False if isinstance(bp, str) and "404" in bp else None


def _secret_scanning(
    slug: str, runner: Callable[..., subprocess.CompletedProcess]
) -> tuple[bool | None, bool | None, tuple[str, ...]]:
    """Return the state of scanning and push protection, None when unknown."""
    rc, meta = _gh_json_status(["api", f"repos/{slug}"], runner)
    if rc != 0:
        return None, None, (f"repository metadata unreadable (rc={rc})",)
    security = (meta.get("security_and_analysis") or {}) if isinstance(meta, dict) else {}

    def enabled(key: str) -> bool | None:
        return security[key].get("status") == "enabled" if isinstance(security.get(key), dict) else None

    return enabled("secret_scanning"), enabled("secret_scanning_push_protection"), ()


def _pinned_shas(slug: str, paths: dict[str, int], runner: Callable[..., subprocess.CompletedProcess]) -> list[str]:
    pinned: list[str] = []
    for name in ("risk-gate.yml", "gitleaks.yml", "engineering-governance.yml"):
        path = f".github/workflows/{name}"
        if path not in paths:
            continue
        raw = runner(["gh", "api", f"repos/{slug}/contents/{path}", "--jq", ".content"], capture_output=True, text=True, check=False)
        if raw.returncode == 0 and raw.stdout.strip():
            pinned.extend(PIN_RE.findall(base64.b64decode(raw.stdout.strip()).decode("utf-8", errors="ignore")))
    return pinned


def _audit_repository(
    owner: str, item: dict, canonical_sha: str, runner: Callable[..., subprocess.CompletedProcess]
) -> RepoFinding | None:
    """Audit one active repository."""
    private = repo_catalog.is_private(item)
    name = item["name"]
    slug = f"{owner}/{name}"
    branch = (item.get("defaultBranchRef") or {}).get("name") or "main"
    _, tree = _gh_json_status(["api", f"repos/{slug}/git/trees/{branch}?recursive=1"], runner)
    entries = tree.get("tree", []) if isinstance(tree, dict) else []
    paths = {e["path"]: int(e.get("size") or 0) for e in entries if e.get("type") == "blob"}

    has_bp = _has_branch_protection(slug, branch, runner)
    ss_enabled, pp_enabled, extra_issues = _secret_scanning(slug, runner)
    pinned_shas = _pinned_shas(slug, paths, runner)
    oversized = [(p, sz) for p, sz in paths.items() if p.endswith((".py", ".ts", ".js", ".vue", ".java")) and sz >= 40960]
    code_file_count, has_arch_guardrail = _count_code_files_and_guardrail(paths)
    schedule_issues = (*_scheduled_workflow_issues(slug, runner), *extra_issues)
    high_alerts = _open_high_alerts(slug, runner)
    finding = evaluate_repo_snapshot(
        repo=slug,
        archived=False,
        visibility="private" if private else "public",
        has_agents_md="AGENTS.md" in paths,
        has_claude_md="CLAUDE.md" in paths,
        has_branch_protection=has_bp,
        pinned_shas=pinned_shas,
        canonical_sha=canonical_sha,
        oversized_files=oversized,
        open_high_alerts=high_alerts,
        schedule_issues=schedule_issues,
        has_arch_guardrail=has_arch_guardrail,
        code_file_count=code_file_count,
        secret_scanning_enabled=ss_enabled,
        push_protection_enabled=pp_enabled,
        has_githooks=".githooks/pre-commit" in paths,
        has_precommit=".pre-commit-config.yaml" in paths,
    )
    return replace(finding, private=private) if finding else None


def audit_namespace(
    owner: str,
    canonical_sha: str,
    runner: Callable[..., subprocess.CompletedProcess] = subprocess.run,
    catalog: list[dict] | None = None,
    check_archived: bool = False,
) -> list[RepoFinding]:
    """Audit every active repository in an owner/org namespace via gh CLI."""
    try:
        repos = repo_catalog.list_repositories(owner, runner, catalog)
    except repo_catalog.Unreadable as exc:
        return [RepoFinding(owner, (str(exc),))]
    findings: list[RepoFinding | None] = []
    for item in repos:
        if not item.get("isArchived"):
            findings.append(_audit_repository(owner, item, canonical_sha, runner))
        elif check_archived:
            slug = f"{owner}/{item['name']}"
            left = repo_catalog.leftover_credentials(slug, runner)
            findings.append(RepoFinding(slug, left, repo_catalog.is_private(item)) if left else None)
    return [f for f in findings if f]


def audit_private_dir(root: Path) -> list[RepoFinding]:
    """Audit local private repository checkouts for hooks, configs, and monoliths."""
    findings: list[RepoFinding] = []
    if not root.is_dir():
        return findings
    for child in sorted(root.iterdir()):
        if not child.is_dir() or not (child / ".git").exists():
            continue
        oversized = []
        for ext in ("*.py", "*.ts", "*.js", "*.vue", "*.java"):
            for p in child.rglob(ext):
                if any(part in {".git", "node_modules", ".venv", "dist", "external"} for part in p.parts):
                    continue
                sz = p.stat().st_size
                if sz >= 40960:
                    oversized.append((str(p.relative_to(child)), sz))
        finding = evaluate_repo_snapshot(
            repo=child.name,
            archived=False,
            visibility="private",
            has_agents_md=(child / "AGENTS.md").is_file(),
            has_claude_md=(child / "CLAUDE.md").is_file(),
            has_branch_protection=None,
            pinned_shas=[],
            canonical_sha="",
            oversized_files=oversized,
            has_githooks=(child / ".githooks/pre-commit").is_file(),
            has_precommit=(child / ".pre-commit-config.yaml").is_file(),
        )
        if finding:
            findings.append(finding)
    return findings


def run_local_tool_audit(
    repo_dir: Path,
    runner: Callable[..., subprocess.CompletedProcess] = subprocess.run,
) -> dict[str, str]:
    """Run optional local duplication/dead-code checks (jscpd, vulture, knip) when tools exist."""
    import shutil

    results: dict[str, str] = {}
    if shutil.which("jscpd"):
        res = runner(
            ["jscpd", "--silent", "--min-lines", "10", "--ignore", "**/.git/**,**/node_modules/**,**/.venv/**,**/external/**", str(repo_dir)],
            capture_output=True, text=True, check=False,
        )
        results["jscpd"] = "clean" if res.returncode == 0 else f"findings (rc={res.returncode})"
    else:
        results["jscpd"] = "skipped (not installed)"

    if (repo_dir / "pyproject.toml").is_file() or any(repo_dir.glob("src/**/*.py")):
        if shutil.which("vulture"):
            target = str(repo_dir / "src") if (repo_dir / "src").is_dir() else str(repo_dir)
            res = runner(["vulture", target, "--min-confidence", "80"], capture_output=True, text=True, check=False)
            lines = [ln for ln in (res.stdout or "").splitlines() if ln.strip()]
            results["vulture"] = "clean" if res.returncode == 0 else f"{len(lines)} candidate(s)"
        else:
            results["vulture"] = "skipped (not installed)"

    if (repo_dir / "package.json").is_file():
        if shutil.which("knip"):
            res = runner(["knip", "--no-progress"], cwd=str(repo_dir), capture_output=True, text=True, check=False)
            results["knip"] = "clean" if res.returncode == 0 else f"findings (rc={res.returncode})"
        else:
            results["knip"] = "skipped (not installed)"
    return results


_HIGH_WRITE_APP_PERMS = frozenset({"actions", "contents", "workflows", "secrets", "organization_secrets"})
_READONLY_ACTIONS_APPS = frozenset({"agentops-builder", "agentops-coordinator"})


def evaluate_org_installations(
    org: str,
    installations: list[dict],
    *,
    readonly_actions_apps: frozenset[str] = _READONLY_ACTIONS_APPS,
    allowed_all_repo_write_slugs: frozenset[str] = frozenset(
        {"agentops-builder", "agentops-coordinator", "agentops-ci"}
    ),
) -> list[RepoFinding]:
    """Audit organization GitHub App installations for least-privilege drift."""
    findings: list[RepoFinding] = []
    for inst in installations:
        if inst.get("suspended_at"):
            continue
        slug = str(inst.get("app_slug") or "")
        perms = inst.get("permissions") or {}
        if not slug or not isinstance(perms, dict):
            continue
        issues: list[str] = []
        if slug in readonly_actions_apps and perms.get("actions") == "write":
            issues.append(f"app '{slug}' must keep actions: read (found actions: write)")
        if inst.get("repository_selection") == "all" and slug not in allowed_all_repo_write_slugs:
            risky = sorted(k for k in _HIGH_WRITE_APP_PERMS if perms.get(k) == "write")
            if risky:
                issues.append(
                    f"app '{slug}' has all-repo write permissions ({', '.join(risky)})"
                )
        if issues:
            findings.append(RepoFinding(repo=f"{org}/app:{slug}", issues=tuple(issues)))
    return findings


def audit_org_installations(
    org: str,
    runner: Callable[..., subprocess.CompletedProcess] = subprocess.run,
) -> list[RepoFinding]:
    """Fetch organization GitHub App installations and evaluate permission drift."""
    rc, payload = _gh_json_status(["api", f"orgs/{org}/installations?per_page=100"], runner)
    if rc != 0 or not isinstance(payload, dict):
        return []
    return evaluate_org_installations(org, list(payload.get("installations") or []))


def _print_findings(findings: list[RepoFinding]) -> None:
    hidden = [f for f in findings if f.private and repo_catalog.hide_private()]
    for f in findings:
        if f not in hidden:
            print(f"- {f.repo}: {'; '.join(f.issues)}")
    if hidden:
        print(f"- private repositories with findings: {len(hidden)} (names are shown only outside GitHub Actions)")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Weekly centralized governance drift audit.")
    parser.add_argument(
        "--owners",
        nargs="+",
        default=["CodeGovernanceLab", "Pigbibi", "PigbibiGovOps", "GdeiAssistant", "QuantStrategyLab"],
    )
    parser.add_argument("--canonical-sha", required=True)
    parser.add_argument("--private-dir", type=Path, default=None, help="Optional directory of local private repo checkouts")
    parser.add_argument("--run-tools", action="store_true", help="Run installed local static tools (jscpd/vulture/knip) on --private-dir repos")
    parser.add_argument("--audit-apps", action="store_true", help="Audit organization GitHub App installations for least-privilege drift")
    parser.add_argument("--fail-on-findings", action="store_true", help="Exit non-zero when any governance drift finding is detected")
    parser.add_argument("--catalog", type=Path, default=None, help="JSON file written by `agentops-builder catalog`")
    parser.add_argument("--check-archived", action="store_true", help="Report secrets left in archived repositories (needs an admin token)")
    args = parser.parse_args(argv)

    catalog = repo_catalog.load_catalog(args.catalog) if args.catalog else None
    all_findings: list[RepoFinding] = []
    for owner in args.owners:
        all_findings.extend(audit_namespace(owner, args.canonical_sha, catalog=catalog, check_archived=args.check_archived))
        if args.audit_apps:
            all_findings.extend(audit_org_installations(owner))
    if args.private_dir is not None:
        all_findings.extend(audit_private_dir(args.private_dir))
        if args.run_tools and args.private_dir.is_dir():
            for child in sorted(args.private_dir.iterdir()):
                if child.is_dir() and (child / ".git").exists():
                    summary = run_local_tool_audit(child)
                    print(f"[tools] {child.name}: {json.dumps(summary, ensure_ascii=False)}")

    _print_findings(all_findings)
    print(f"Total repos with findings: {len(all_findings)}")
    return 1 if (args.fail_on_findings and all_findings) else 0


if __name__ == "__main__":
    raise SystemExit(main())

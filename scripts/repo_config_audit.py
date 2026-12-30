#!/usr/bin/env python3
"""Read-only cross-org GitHub config, variable visibility, Actions, and Ruleset audit.

Checks both public and private active repositories without ever reading or
printing secret values or variable values:
  1. GitHub Actions enabled (`actions/permissions` -> `enabled == true`).
  2. Default-branch Ruleset / branch protection presence and deadlock check
     (`required_status_checks` with empty `bypass_actors` when `policy.json`
     is in enforce mode).
  3. Governance variable visibility (`RISK_GATE_OWNER`, `RISK_GATE_OWNER_ID`,
     `RISK_GATE_COORDINATOR`, `RISK_GATE_COORDINATOR_ID`,
     `GOVERNANCE_REVIEWERS_JSON`) accounting for GitHub Free orgs not delivering
     `visibility=selected` org variables to private repositories.
  4. Central AI gateway variable visibility (`AI_GATEWAY_URL`) on repositories
     whose workflows invoke `gateway-token` or reference `AI_GATEWAY_URL`.
  5. `CodeGovernanceLab/PrGovernance` workflow SHA pin drift.
"""

from __future__ import annotations

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import fnmatch
import json
import re
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

sys.path.insert(0, str(Path(__file__).resolve().parent))
import repo_catalog  # noqa: E402

PIN_RE = re.compile(r"CodeGovernanceLab/PrGovernance/pr-governance@([0-9a-f]{40})")
GATEWAY_REF_RE = re.compile(r"(CodeGovernanceLab/AiTaskService/\.github/actions/gateway-token|\bAI_GATEWAY_URL\b)")
DEFAULT_REQUIRED_GOV_VARS = (
    "RISK_GATE_OWNER",
    "RISK_GATE_OWNER_ID",
    "RISK_GATE_COORDINATOR",
    "RISK_GATE_COORDINATOR_ID",
    "GOVERNANCE_REVIEWERS_JSON",
)
GOVERNANCE_CHECKS = ("risk-gate", "pr-template", "ai-review")


@dataclass(frozen=True)
class OrgVariableMeta:
    name: str
    visibility: str  # "all", "private", "selected"
    selected_repos: frozenset[str] = frozenset()


@dataclass(frozen=True)
class ConfigFinding:
    repo: str
    visibility: str
    issues: tuple[str, ...]


def is_var_visible(
    var_name: str,
    *,
    repo_name: str,
    repo_visibility: str,
    repo_vars: frozenset[str],
    org_vars: dict[str, OrgVariableMeta],
    free_org_selected_blocks_private: bool = True,
) -> bool:
    """Return True if var_name is delivered to the repository's Actions runs."""
    if var_name in repo_vars:
        return True
    meta = org_vars.get(var_name)
    if meta is None:
        return False
    vis = meta.visibility.lower()
    is_private = repo_visibility.lower() == "private"
    if vis == "all":
        return True
    if vis == "private":
        return is_private
    if vis == "selected":
        if is_private and free_org_selected_blocks_private:
            return False
        return repo_name in meta.selected_repos
    return False


def _required_checks(rs: dict) -> list[dict] | None:
    rules = [
        rule for rule in (rs.get("rules") or [])
        if isinstance(rule, dict) and rule.get("type") == "required_status_checks"
    ]
    if not rules:
        return None
    return [
        check for rule in rules
        for check in ((rule.get("parameters") or {}).get("required_status_checks") or [])
    ]


def _matches_ref_patterns(patterns: list[str], branch_ref: str) -> bool:
    for pattern in patterns:
        if pattern in ("~DEFAULT_BRANCH", "~ALL", branch_ref):
            return True
        if not pattern.startswith("~") and fnmatch.fnmatchcase(branch_ref, pattern):
            return True
    return False


def _applies_to_default_branch(rs: dict, default_branch: str) -> bool:
    target = rs.get("target")
    if target is not None and target != "branch":
        return False
    conditions = rs.get("conditions")
    if not isinstance(conditions, dict):
        return True
    ref_name = conditions.get("ref_name")
    if not isinstance(ref_name, dict):
        return True
    branch_ref = f"refs/heads/{default_branch}"
    include = [str(p) for p in (ref_name.get("include") or [])]
    exclude = [str(p) for p in (ref_name.get("exclude") or [])]
    return _matches_ref_patterns(include, branch_ref) and not _matches_ref_patterns(exclude, branch_ref)


def _audit_required_checks(
    rulesets: list[dict],
    has_enforced_policy: bool,
    has_risk_gate_workflow: bool,
    issues: list[str],
    default_branch: str = "main",
) -> bool:
    """Report active check rules and return whether any default-branch check rule exists."""
    required = set()
    has_default_branch_rule = False
    for rs in rulesets:
        if rs.get("enforcement") != "active":
            continue
        checks = _required_checks(rs)
        if checks is None:
            continue
        applies_default = _applies_to_default_branch(rs, default_branch)
        if applies_default:
            has_default_branch_rule = True
            required.update(check["context"] for check in checks)
        name = rs.get("name", rs.get("id"))
        unpinned = [check["context"] for check in checks if not _is_pinned(check)]
        if unpinned:
            issues.append(
                f"ruleset '{name}' has {len(unpinned)} required check(s) not pinned to an app ({', '.join(unpinned)})"
            )

    if has_enforced_policy and has_risk_gate_workflow:
        missing = [context for context in GOVERNANCE_CHECKS if context not in required]
        if missing:
            issues.append(f"governance checks published but not required: {', '.join(missing)}")
    return has_default_branch_rule


def _is_pinned(check: dict) -> bool:
    app_id = check.get("integration_id")
    return type(app_id) is int and app_id > 0


def _variable_issues(
    governance_vars: tuple[str, ...], uses_ai_gateway: bool, *, repo_vars: frozenset[str] | None, **where
) -> list[str]:
    if repo_vars is None:
        return ["Actions variables unreadable"]
    issues = []
    for var_name in governance_vars:
        if is_var_visible(var_name, repo_vars=repo_vars, **where):
            continue
        meta = where["org_vars"].get(var_name)
        selected = where["repo_visibility"].lower() == "private" and meta and meta.visibility.lower() == "selected"
        hint = " (org var is selected; private repos on Free orgs need a repo var)" if selected else ""
        issues.append(f"missing visible governance var {var_name}{hint}")
    if uses_ai_gateway and not is_var_visible("AI_GATEWAY_URL", repo_vars=repo_vars, **where):
        issues.append("missing visible AI_GATEWAY_URL for gateway workflow")
    return issues


def _fetch_repo_vars(slug: str, runner: Callable[..., subprocess.CompletedProcess]) -> frozenset[str] | None:
    """Names of the repository variables, or None when the token may not read them."""
    rc, payload = _gh_json(["api", f"repos/{slug}/actions/variables?per_page=100"], runner)
    if rc != 0 or not isinstance(payload, dict):
        return None
    return frozenset(str(v["name"]) for v in payload.get("variables") or [] if v.get("name"))


def evaluate_repo_config(
    *,
    slug: str,
    visibility: str,
    archived: bool,
    actions_enabled: bool | None,
    has_risk_gate_workflow: bool,
    has_enforced_policy: bool,
    uses_ai_gateway: bool,
    repo_vars: frozenset[str] | None,
    org_vars: dict[str, OrgVariableMeta],
    rulesets: list[dict] | None,
    has_classic_branch_protection: bool | None,
    pinned_shas: list[str],
    canonical_sha: str,
    default_branch: str = "main",
    required_gov_vars: tuple[str, ...] = DEFAULT_REQUIRED_GOV_VARS,
    free_org_selected_blocks_private: bool = True,
) -> ConfigFinding | None:
    """Evaluate a repository's GitHub config snapshot and return findings."""
    if archived:
        return None
    repo_name = slug.split("/", 1)[-1]
    issues: list[str] = []

    if actions_enabled is False:
        issues.append("GitHub Actions disabled")
    elif actions_enabled is None:
        issues.append("GitHub Actions permission state unreadable")

    issues.extend(
        _variable_issues(
            required_gov_vars if has_risk_gate_workflow else (),
            uses_ai_gateway,
            repo_name=repo_name,
            repo_visibility=visibility,
            repo_vars=repo_vars,
            org_vars=org_vars,
            free_org_selected_blocks_private=free_org_selected_blocks_private,
        )
    )

    if canonical_sha and pinned_shas:
        stale = sorted({sha[:8] for sha in pinned_shas if sha != canonical_sha})
        if stale:
            issues.append(f"stale PrGovernance SHA ({', '.join(stale)} != {canonical_sha[:8]})")

    has_rsc_ruleset = _audit_required_checks(
        rulesets or [], has_enforced_policy, has_risk_gate_workflow, issues, default_branch=default_branch
    )
    if visibility.lower() == "public" and not has_rsc_ruleset and has_classic_branch_protection is False:
        issues.append("missing default-branch protection/ruleset")

    return ConfigFinding(repo=slug, visibility=visibility, issues=tuple(issues)) if issues else None


def _gh_json(args: list[str], runner: Callable[..., subprocess.CompletedProcess]) -> tuple[int, object]:
    res = runner(["gh", *args], capture_output=True, text=True, check=False)
    if res.returncode != 0 or not res.stdout.strip():
        return res.returncode, None
    try:
        return 0, json.loads(res.stdout)
    except json.JSONDecodeError:
        return 1, None


def _fetch_org_vars(owner: str, runner: Callable[..., subprocess.CompletedProcess]) -> dict[str, OrgVariableMeta]:
    rc, payload = _gh_json(["api", f"orgs/{owner}/actions/variables?per_page=100"], runner)
    if rc != 0 or not isinstance(payload, dict):
        return {}
    result: dict[str, OrgVariableMeta] = {}
    for item in payload.get("variables") or []:
        name = str(item.get("name") or "")
        vis = str(item.get("visibility") or "all").lower()
        if not name:
            continue
        selected: set[str] = set()
        if vis == "selected":
            s_rc, s_payload = _gh_json(
                ["api", f"orgs/{owner}/actions/variables/{name}/repositories?per_page=100"], runner
            )
            if s_rc == 0 and isinstance(s_payload, dict):
                selected = {str(r.get("name") or "") for r in (s_payload.get("repositories") or [])}
        result[name] = OrgVariableMeta(name=name, visibility=vis, selected_repos=frozenset(selected))
    return result


def _fetch_gateway_repos(owner: str, runner: Callable[..., subprocess.CompletedProcess]) -> frozenset[str]:
    """Return repository names under owner that reference the central AI gateway action."""
    rc, payload = _gh_json(
        ["search", "code", "gateway-token", "--owner", owner, "--limit", "100", "--json", "repository"],
        runner,
    )
    if rc != 0 or not isinstance(payload, list):
        return frozenset()
    names: set[str] = set()
    for item in payload:
        repo = item.get("repository") if isinstance(item, dict) else None
        if isinstance(repo, dict) and repo.get("name"):
            names.add(str(repo["name"]))
    return frozenset(names)


def _audit_single_repo(
    owner: str,
    item: dict,
    *,
    canonical_sha: str,
    org_vars: dict[str, OrgVariableMeta],
    gateway_repos: frozenset[str],
    runner: Callable[..., subprocess.CompletedProcess],
) -> ConfigFinding | None:
    vis = str(item.get("visibility") or "public").lower()
    repo_name = str(item["name"])
    slug = f"{owner}/{repo_name}"
    branch = (item.get("defaultBranchRef") or {}).get("name") or "main"

    act_rc, act_perm = _gh_json(["api", f"repos/{slug}/actions/permissions"], runner)
    actions_enabled = (
        bool(act_perm.get("enabled"))
        if (act_rc == 0 and isinstance(act_perm, dict) and "enabled" in act_perm)
        else None
    )

    repo_vars = _fetch_repo_vars(slug, runner)
    wf_rc, wf_list = _gh_json(["api", f"repos/{slug}/contents/.github/workflows"], runner)
    wf_entries = wf_list if (wf_rc == 0 and isinstance(wf_list, list)) else []
    wf_names = {str(e.get("name") or "") for e in wf_entries if str(e.get("name") or "").endswith((".yml", ".yaml"))}
    has_risk_gate = bool(wf_names & {"risk-gate.yml", "engineering-governance.yml"})
    uses_gateway = repo_name in gateway_repos
    pinned_shas: list[str] = []
    used_vars: set[str] = set()

    # Check governance workflows for PrGovernance SHA pins
    for name in sorted(wf_names & {"risk-gate.yml", "gitleaks.yml", "engineering-governance.yml", "autoland.yml"}):
        c_rc, c_obj = _gh_json(["api", f"repos/{slug}/contents/.github/workflows/{name}"], runner)
        if c_rc == 0 and isinstance(c_obj, dict) and c_obj.get("content"):
            text = base64.b64decode(c_obj["content"]).decode("utf-8", errors="ignore")
            pinned_shas.extend(PIN_RE.findall(text))
            used_vars.update(re.findall(r"\bvars\.([A-Z_]+)", text))
            if GATEWAY_REF_RE.search(text):
                uses_gateway = True

    has_enforced_policy = False
    for pol_path in (".github/governance/policy.json", "governance/policy.json"):
        p_rc, p_obj = _gh_json(["api", f"repos/{slug}/contents/{pol_path}"], runner)
        if p_rc == 0 and isinstance(p_obj, dict) and p_obj.get("content"):
            try:
                pol = json.loads(base64.b64decode(p_obj["content"]).decode("utf-8", errors="ignore"))
                if pol.get("mode") == "enforce":
                    has_enforced_policy = True
                    break
            except json.JSONDecodeError:
                pass

    rs_rc, rs_list = _gh_json(["api", f"repos/{slug}/rulesets"], runner)
    detailed_rulesets: list[dict] = []
    if rs_rc == 0 and isinstance(rs_list, list):
        for rs in rs_list:
            rid = rs.get("id")
            if rid is None:
                continue
            d_rc, d_obj = _gh_json(["api", f"repos/{slug}/rulesets/{rid}"], runner)
            if d_rc == 0 and isinstance(d_obj, dict):
                detailed_rulesets.append(d_obj)

    bp_rc, bp_obj = _gh_json(["api", f"repos/{slug}/branches/{branch}/protection"], runner)
    has_classic_bp: bool | None = True if (bp_rc == 0 and isinstance(bp_obj, dict)) else False

    return evaluate_repo_config(
        slug=slug,
        visibility=vis,
        archived=False,
        actions_enabled=actions_enabled,
        has_risk_gate_workflow=has_risk_gate,
        has_enforced_policy=has_enforced_policy,
        uses_ai_gateway=uses_gateway,
        repo_vars=repo_vars,
        org_vars=org_vars,
        rulesets=detailed_rulesets,
        has_classic_branch_protection=has_classic_bp,
        pinned_shas=pinned_shas,
        canonical_sha=canonical_sha,
        default_branch=branch,
        required_gov_vars=tuple(name for name in DEFAULT_REQUIRED_GOV_VARS if name in used_vars),
    )


def audit_owner_configs(
    owner: str,
    *,
    canonical_sha: str,
    include_private: bool = True,
    catalog: list[dict] | None = None,
    max_workers: int = 8,
    runner: Callable[..., subprocess.CompletedProcess] = subprocess.run,
) -> list[ConfigFinding]:
    """Audit all active repositories in an owner/org namespace."""
    try:
        repos = repo_catalog.list_repositories(owner, runner, catalog)
    except repo_catalog.Unreadable as exc:
        return [ConfigFinding(owner, "unknown", (str(exc),))]
    org_vars = _fetch_org_vars(owner, runner)
    gateway_repos = _fetch_gateway_repos(owner, runner)
    targets = [
        item
        for item in repos
        if not item.get("isArchived")
        and (include_private or not repo_catalog.is_private(item))
    ]
    findings: list[ConfigFinding] = []
    with ThreadPoolExecutor(max_workers=max(1, max_workers)) as pool:
        for finding in pool.map(
            lambda item: _audit_single_repo(
                owner,
                item,
                canonical_sha=canonical_sha,
                org_vars=org_vars,
                gateway_repos=gateway_repos,
                runner=runner,
            ),
            targets,
        ):
            if finding:
                findings.append(finding)
    return sorted(findings, key=lambda f: f.repo)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Read-only cross-org GitHub config & Ruleset audit.")
    parser.add_argument(
        "--owners",
        nargs="+",
        default=["CodeGovernanceLab", "QuantStrategyLab", "Pigbibi", "PigbibiGovOps", "GdeiAssistant"],
    )
    parser.add_argument("--canonical-sha", default="", help="Expected 40-char PrGovernance SHA")
    parser.add_argument("--public-only", action="store_true", help="Leave out private repositories")
    parser.add_argument("--catalog", type=Path, default=None, help="JSON file written by `agentops-builder catalog`")
    parser.add_argument("--fail-on-findings", action="store_true", help="Exit non-zero when any finding is detected")
    args = parser.parse_args(argv)

    catalog = repo_catalog.load_catalog(args.catalog) if args.catalog else None
    all_findings: list[ConfigFinding] = []
    for owner in args.owners:
        all_findings.extend(
            audit_owner_configs(owner, canonical_sha=args.canonical_sha, include_private=not args.public_only, catalog=catalog)
        )
    for f in all_findings:
        if f.visibility not in ("public", "unknown") and repo_catalog.hide_private():
            print("- [private] a private repository has findings (its name is shown only outside GitHub Actions)")
            continue
        print(f"- [{f.visibility}] {f.repo}: {'; '.join(f.issues)}")
    print(f"Total repos with config findings: {len(all_findings)}")
    return 1 if (args.fail_on_findings and all_findings) else 0


if __name__ == "__main__":
    raise SystemExit(main())

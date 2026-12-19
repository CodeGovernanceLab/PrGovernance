#!/usr/bin/env python3
"""Preview or apply app pins for required checks observed on the latest merged PR."""

from __future__ import annotations

import argparse
import json
import subprocess
from copy import deepcopy
from typing import Callable
from urllib.parse import quote

ACTIONS_ID = 15368
FIELDS = ("name", "target", "enforcement", "conditions", "bypass_actors", "rules")
READ_ERRORS = (OSError, ValueError, KeyError, TypeError, AttributeError, RuntimeError)
Runner = Callable[..., subprocess.CompletedProcess]


def _api(path: str, runner: Runner, body: dict | None = None):
    cmd = ["gh", "api", path]
    if body is not None:
        cmd.extend(["--method", "PUT", "--input", "-"])
    result = runner(
        cmd, input=json.dumps(body) if body is not None else None,
        capture_output=True, text=True, check=False,
    )
    if result.returncode:
        raise RuntimeError(f"gh api {'PUT' if body is not None else 'GET'} failed")
    if body is None:
        return json.loads(result.stdout)


def _rulesets(repo: str, runner: Runner) -> dict[int, dict]:
    summaries = _api(f"{repo}/rulesets?per_page=100", runner)
    if len(summaries) >= 100:
        raise RuntimeError("possibly truncated ruleset list")
    result = {}
    for summary in summaries:
        rid = summary["id"]
        detail = _api(f"{repo}/rulesets/{rid}", runner)
        if detail["enforcement"] != "active" or detail["target"] != "branch":
            continue
        if any(rule["type"] == "required_status_checks" for rule in detail["rules"]):
            # Never substitute empty bypass actors or conditions for missing fields.
            result[rid] = {key: detail[key] for key in FIELDS}
    return result


def _latest_head(repo: str, branch: str, runner: Runner) -> str:
    path = f"{repo}/pulls?state=closed&base={quote(branch, safe='')}&sort=updated&direction=desc&per_page=100"
    pulls = _api(path, runner)
    merged = [pr for pr in pulls if pr["merged_at"]]
    if not merged:
        raise RuntimeError("no merged PR found")
    latest = max(merged, key=lambda pr: pr["merged_at"])
    # A later merge must also have a later update, even if old PRs got comments.
    if len(pulls) >= 100 and latest["merged_at"] <= pulls[-1]["updated_at"]:
        raise RuntimeError("cannot determine latest merge from first page")
    return latest["head"]["sha"]


def _observed(repo: str, branch: str, app_id: int, runner: Runner) -> set[str]:
    head = _latest_head(repo, branch, runner)
    commit = f"{repo}/commits/{head}"
    runs = _api(f"{commit}/check-runs?filter=all&per_page=100", runner)
    statuses = _api(f"{commit}/statuses?per_page=100", runner)
    if not isinstance(statuses, list) or len(runs["check_runs"]) != runs["total_count"] or len(statuses) >= 100:
        raise RuntimeError("possibly truncated check runs or statuses")
    names = {
        run["name"] for run in runs["check_runs"]
        if (run.get("app") or {}).get("id") == app_id
    }
    if app_id == ACTIONS_ID:
        names.update(
            status["context"] for status in statuses
            if (status.get("creator") or {}).get("login") == "github-actions[bot]"
        )
    return names


def _checks(body: dict) -> list[dict]:
    rule, = [r for r in body["rules"] if r["type"] == "required_status_checks"]
    return rule["parameters"]["required_status_checks"]


def _plan(
    rulesets: dict[int, dict], observed: set[str], app_id: int, require: list[str]
) -> dict[int, dict]:
    planned = deepcopy(rulesets)
    required = set()
    print("Ruleset | Context | Before | After")
    for body in planned.values():
        for check in _checks(body):
            context = check["context"]
            required.add(context)
            if check.get("integration_id") is not None:
                continue
            if context not in observed:
                print(f"SKIP {context}: not observed from app {app_id}")
                continue
            check["integration_id"] = app_id
            print(f"{body['name']} | {context} | unpinned | {app_id}")

    for context in dict.fromkeys(require):
        if context in required:
            continue
        if len(planned) != 1:
            print(f"SKIP {context}: multiple rulesets require checks")
        elif context not in observed:
            print(f"SKIP {context}: not observed from app {app_id}")
        else:
            body = next(iter(planned.values()))
            _checks(body).append({"context": context, "integration_id": app_id})
            print(f"{body['name']} | {context} | absent | {app_id}")

    return {rid: body for rid, body in planned.items() if body != rulesets[rid]}


def _process_repo(slug: str, args: argparse.Namespace, runner: Runner) -> None:
    repo = f"repos/{slug}"
    branch = _api(repo, runner)["default_branch"]
    rulesets = _rulesets(repo, runner)
    if not rulesets:
        print("SKIP: no active branch ruleset with required checks")
        return
    try:
        observed = _observed(repo, branch, args.integration_id, runner)
    except READ_ERRORS:
        print("SKIP: evidence unavailable")
        _plan(rulesets, set(), args.integration_id, args.require)
        raise
    changes = _plan(rulesets, observed, args.integration_id, args.require)
    if not changes:
        print("No changes")
    if not args.apply:
        return
    for rid, body in changes.items():
        path = f"{repo}/rulesets/{rid}"
        _api(path, runner, body)
        try:
            actual = _api(path, runner)
            verified = all(actual[key] == body[key] for key in FIELDS)
        except READ_ERRORS:
            verified = False
        if not verified:
            raise RuntimeError(f"VERIFY FAILED for ruleset {rid}")
        print(f"Verified ruleset {rid}")


def main(argv: list[str] | None = None, runner: Runner = subprocess.run) -> int:
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--repo", action="append", required=True, metavar="OWNER/REPO")
    parser.add_argument("--integration-id", type=int, default=ACTIONS_ID)
    parser.add_argument("--require", action="append", default=[], metavar="CONTEXT")
    parser.add_argument("--apply", action="store_true", help="Write and verify the planned changes")
    args = parser.parse_args(argv)
    if args.integration_id <= 0:
        parser.error("--integration-id must be positive")

    failed = False
    for slug in args.repo:
        print(f"{slug} ({'apply' if args.apply else 'dry-run'})")
        try:
            _process_repo(slug, args, runner)
        except RuntimeError as exc:
            print(f"ERROR: {exc}")
            failed = True
        except READ_ERRORS:
            print("ERROR: gh unavailable or incomplete API response")
            failed = True
    return int(failed)


if __name__ == "__main__":
    raise SystemExit(main())

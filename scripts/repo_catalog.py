"""Repository lists for the audits: complete, or reported as unreadable.

The list comes from `gh repo list`, or from a file written by `agentops-builder catalog`
on a host whose own identity cannot list private repositories.
"""

from __future__ import annotations

import json
import os
import subprocess
from collections.abc import Callable, Mapping
from pathlib import Path

LIST_LIMIT = 1000


class Unreadable(Exception):
    """The repositories of an owner could not be listed, so an audit would miss some."""


def load_catalog(path: Path) -> list[dict]:
    """Read the broker's list and return it in the shape of `gh repo list`."""
    return [
        {
            "owner": row["name"].split("/")[0],
            "name": row["name"].split("/")[1],
            "isArchived": row["archived"],
            "visibility": "PRIVATE" if row["private"] else "PUBLIC",
            "defaultBranchRef": {"name": row["default_branch"]},
        }
        for row in json.loads(path.read_text(encoding="utf-8"))
    ]


def list_repositories(
    owner: str,
    runner: Callable[..., subprocess.CompletedProcess] = subprocess.run,
    catalog: list[dict] | None = None,
) -> list[dict]:
    """Return every repository of an owner, archived and private ones included."""
    if catalog is not None:
        rows = [row for row in catalog if row["owner"].lower() == owner.lower()]
        if not rows:
            raise Unreadable(f"{owner} is not in the catalog")
        return rows
    fields = "name,isArchived,visibility,defaultBranchRef"
    res = runner(
        ["gh", "repo", "list", owner, "--limit", str(LIST_LIMIT), "--json", fields],
        capture_output=True, text=True, check=False,
    )
    try:
        rows = json.loads(res.stdout) if res.returncode == 0 else None
    except json.JSONDecodeError:
        rows = None
    if not isinstance(rows, list):
        raise Unreadable(f"the repositories of {owner} could not be listed")
    return rows


def is_private(item: dict) -> bool:
    """Treat everything that is not plainly public as private."""
    return str(item.get("visibility") or "").lower() != "public"


def hide_private(env: Mapping[str, str] = os.environ) -> bool:
    """GitHub Actions logs and summaries of a public repository can be read by anyone."""
    return env.get("GITHUB_ACTIONS") == "true"


def leftover_credentials(
    slug: str,
    runner: Callable[..., subprocess.CompletedProcess] = subprocess.run,
) -> tuple[str, ...]:
    """Name the secrets an archived repository still holds. Values are never readable."""

    def names(path: str, key: str) -> list[str] | None:
        res = runner(
            ["gh", "api", "--paginate", f"repos/{slug}/{path}?per_page=100", "--jq", f".{key}[].name"],
            capture_output=True, text=True, check=False,
        )
        return res.stdout.split("\n")[:-1] if res.returncode == 0 else None

    found: list[str] = []
    environments = names("environments", "environments")
    places = [("repository", "actions/secrets")]
    places += [(f"environment {name}", f"environments/{name}/secrets") for name in environments or []]
    unread = environments is None
    for label, path in places:
        secrets = names(path, "secrets")
        unread = unread or secrets is None
        found += [f"archived, but still holds secret {secret} ({label})" for secret in secrets or []]
    if unread:
        found.append("archived, secrets unverified (token lacks admin:read)")
    return tuple(found)

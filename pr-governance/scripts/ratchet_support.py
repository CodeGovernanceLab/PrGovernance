"""Small helpers shared by the copy and silent-error ratchets."""

from __future__ import annotations

import re
import subprocess
import sys
from collections import defaultdict
from pathlib import Path

from test_integrity_ratchet import git_diff_added

TEST_PATH_RE = re.compile(
    r"(^|/)(tests?|__tests__|e2e|fixtures|mocks?|androidTest|[^/]*Tests)/"
    r"|(^|/)(test|mock)[_-][^/]*$|[._-](test|spec|mock)\.[^/]+$|(Tests?|Spec)\.(java|kt|swift)$"
)


def is_test_path(rel_path: str) -> bool:
    return bool(TEST_PATH_RE.search(rel_path))


def blob_text(repo: Path, ref: str, rel_path: str) -> str:
    """Return the text of one file at a commit, or an empty text when it is absent."""
    proc = subprocess.run(["git", "-C", str(repo), "show", f"{ref}:{rel_path}"], capture_output=True)
    return proc.stdout.decode("utf-8", errors="replace") if proc.returncode == 0 else ""


def fork_point(repo: Path, base_ref: str, head_ref: str) -> str:
    """Return the commit where the head left the base."""
    return subprocess.run(
        ["git", "-C", str(repo), "merge-base", base_ref, head_ref], capture_output=True, text=True, check=True,
    ).stdout.strip()


def added_lines(repo: Path, base_ref: str, head_ref: str) -> dict[str, set[int]]:
    """Return the numbers of the added lines of each file."""
    added: dict[str, set[int]] = defaultdict(set)
    for path, number, _text in git_diff_added(repo, base_ref, head_ref):
        added[path].add(number)
    return added


def _escape(text: str, *, prop: bool = False) -> str:
    text = text.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
    return text.replace(":", "%3A").replace(",", "%2C") if prop else text


def report(title: str, findings: list[tuple[str, int, str]], *, report_only: bool) -> int:
    """Print each (path, line, message) as a GitHub annotation and return the exit code."""
    level = "warning" if report_only else "error"
    for path, line, message in findings:
        print(f"::{level} file={_escape(path, prop=True)},line={line},title={title}::{_escape(message)}")
        print(f"{level.upper()}: {path}:{line}: {message}", file=sys.stderr)
    print(f"{title} ratchet: {len(findings)} new finding(s){', not blocking' if report_only else ''}.")
    return 1 if findings and not report_only else 0

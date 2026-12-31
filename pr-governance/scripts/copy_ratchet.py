#!/usr/bin/env python3
"""Find code that a pull request copies instead of sharing.

A copy is a run of at least `--min-lines` meaningful lines that the pull request adds and
that also stands somewhere else in the repository. Blank lines, comments, imports and lone
brackets do not count. Moved code is not a copy: the number of places has to grow. Tests,
mocks and generated files are left out. Code that was copied before is never reported.
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from collections import defaultdict
from pathlib import Path

from file_size_ratchet import is_ignored_path
from ratchet_support import is_test_path, report
from test_integrity_ratchet import git_diff_added

CODE_EXTS = {
    ".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".vue",
    ".sh", ".go", ".rs", ".java", ".kt", ".swift",
}
NOISE_RE = re.compile(
    r"^(?:#|//|/\*|\*|<!--|import\b|from\s+\S+\s+import\b|package\b|using\b|@\w+$|[\W_]*$)"
)
MIN_CHARS = 200
HINT = "Move the shared part into one function or module and call it from both places."
Line = tuple[int, str]


def meaningful_lines(text: str) -> list[Line]:
    """Return (line number, text without outer and repeated spaces) of the lines that count."""
    result = []
    for number, raw in enumerate(text.splitlines(), 1):
        line = " ".join(raw.split())
        if not NOISE_RE.match(line):
            result.append((number, line))
    return result


def _windows(lines: list[Line], size: int):
    for start in range(len(lines) - size + 1):
        key = "\n".join(text for _number, text in lines[start:start + size])
        if len(key) >= MIN_CHARS:
            yield start, key


def _count(files: dict[str, list[Line]], wanted: set[str], size: int) -> dict[str, list[tuple[str, int]]]:
    """Return the non-overlapping places of each wanted window."""
    places: dict[str, list[tuple[str, int]]] = defaultdict(list)
    for path, lines in files.items():
        for start, key in _windows(lines, size):
            if key not in wanted:
                continue
            last = places[key][-1] if places[key] else None
            if last is None or last[0] != path or start - last[1] >= size:
                places[key].append((path, start))
    return places


def _added_windows(
    head_lines: dict[str, list[Line]], added: dict[str, set[int]], size: int
) -> list[tuple[str, int, str]]:
    """Return (path, start, key) of the windows that consist of added lines only."""
    result = []
    for path, numbers in added.items():
        lines = head_lines.get(path, [])
        for start, key in _windows(lines, size):
            if all(number in numbers for number, _text in lines[start:start + size]):
                result.append((path, start, key))
    return result


def _first_of_each_block(windows: list[tuple[str, int, str]], size: int) -> list[tuple[str, int, str]]:
    """Neighbouring windows belong to one copied block; keep its first window."""
    result = []
    last: tuple[str, int] | None = None
    for path, start, key in windows:
        if last is None or last[0] != path or start > last[1] + size:
            result.append((path, start, key))
        last = (path, start)
    return result


def new_copies(
    base: dict[str, str], head: dict[str, str], added: dict[str, set[int]], min_lines: int
) -> list[tuple[str, int, str]]:
    """Compare two trees (path to text) and return (path, line, message) for each new copy."""
    head_lines = {path: meaningful_lines(text) for path, text in head.items()}
    candidates = _added_windows(head_lines, added, min_lines)
    after = _count(head_lines, {key for _path, _start, key in candidates}, min_lines)
    copied = {key for key, places in after.items() if len(places) > 1}
    if not copied:
        return []
    before = _count({path: meaningful_lines(text) for path, text in base.items()}, copied, min_lines)
    grown = [item for item in candidates if item[2] in copied and len(after[item[2]]) > len(before.get(item[2], []))]

    findings: list[tuple[str, int, str]] = []
    named: set[tuple[str, int]] = set()
    for path, start, key in _first_of_each_block(grown, min_lines):
        others = [place for place in after[key] if place[0] != path or abs(place[1] - start) >= min_lines]
        if (path, start) in named or not others:
            continue
        other_path, other_start = others[0]
        # Both sides may be new; name the pair once.
        named.update((other_path, other_start + shift) for shift in range(-min_lines, min_lines + 1))
        line = head_lines[path][start][0]
        other_line = head_lines[other_path][other_start][0]
        findings.append((path, line, f"copy of {other_path}:{other_line} ({min_lines} or more equal lines). {HINT}"))
    return findings


def _tree(repo: Path, ref: str) -> dict[str, str]:
    listing = subprocess.run(
        ["git", "-C", str(repo), "ls-tree", "-r", "-z", ref], capture_output=True, check=True
    ).stdout.decode("utf-8", errors="replace")
    wanted: list[tuple[str, str]] = []
    for entry in listing.split("\0"):
        meta, _tab, path = entry.partition("\t")
        fields = meta.split()
        if len(fields) == 3 and fields[1] == "blob" and fields[0] != "120000":
            if Path(path).suffix.lower() in CODE_EXTS and not is_ignored_path(path) and not is_test_path(path):
                wanted.append((fields[2], path))
    data = subprocess.run(
        ["git", "-C", str(repo), "cat-file", "--batch"],
        input="".join(f"{oid}\n" for oid, _path in wanted).encode(), capture_output=True, check=True,
    ).stdout
    texts: dict[str, str] = {}
    position = 0
    for _oid, path in wanted:
        end = data.index(b"\n", position)
        size = int(data[position:end].split()[2])
        texts[path] = data[end + 1:end + 1 + size].decode("utf-8", errors="replace")
        position = end + size + 2
    return texts


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path.cwd())
    parser.add_argument("--base-ref", required=True)
    parser.add_argument("--head-ref", default="HEAD")
    parser.add_argument("--min-lines", type=int, default=10)
    parser.add_argument("--report-only", action="store_true", help="Warn instead of failing.")
    args = parser.parse_args(argv)

    fork = subprocess.run(
        ["git", "-C", str(args.repo), "merge-base", args.base_ref, args.head_ref],
        capture_output=True, text=True, check=True,
    ).stdout.strip()
    added: dict[str, set[int]] = defaultdict(set)
    for path, number, _text in git_diff_added(args.repo, args.base_ref, args.head_ref):
        added[path].add(number)
    findings = new_copies(_tree(args.repo, fork), _tree(args.repo, args.head_ref), added, args.min_lines)
    return report("Copied code", findings, report_only=args.report_only)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

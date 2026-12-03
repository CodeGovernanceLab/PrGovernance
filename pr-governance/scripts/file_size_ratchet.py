#!/usr/bin/env python3
"""File size ratchet check: prevent new god files and stop existing large files from growing."""

from __future__ import annotations

import argparse
import subprocess
import sys
from pathlib import Path

DEFAULT_CODE_EXTS = {".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".sh", ".go", ".rs", ".java", ".kt", ".swift"}
IGNORED_DIR_PARTS = {"node_modules", "vendor", "dist", "build", ".venv", "venv", "__pycache__", ".git", "test-results"}


def is_ignored_path(rel_path: str, code_exts: set[str] = DEFAULT_CODE_EXTS) -> bool:
    p = Path(rel_path)
    if any(part in IGNORED_DIR_PARTS for part in p.parts):
        return True
    name = p.name.lower()
    if ".generated." in name or name.endswith(".min.js") or name.endswith(".d.ts"):
        return True
    return p.suffix.lower() not in code_exts


def count_lines_in_bytes(data: bytes) -> int:
    if not data:
        return 0
    return data.count(b"\n") + (0 if data.endswith(b"\n") else 1)


def git_blob_lines(repo: Path, ref: str, rel_path: str) -> int | None:
    proc = subprocess.run(
        ["git", "-C", str(repo), "show", f"{ref}:{rel_path}"],
        capture_output=True,
    )
    if proc.returncode != 0:
        return None
    return count_lines_in_bytes(proc.stdout)


def changed_files(repo: Path, base_ref: str, head_ref: str) -> list[tuple[str, str]]:
    proc = subprocess.run(
        ["git", "-C", str(repo), "diff", "--name-status", f"{base_ref}...{head_ref}"],
        capture_output=True,
        text=True,
        check=True,
    )
    results: list[tuple[str, str]] = []
    for line in proc.stdout.splitlines():
        if not line.strip():
            continue
        parts = line.split("\t")
        status = parts[0]
        if status.startswith("D"):
            continue
        rel = parts[-1]
        results.append((status, rel))
    return results


def evaluate_ratchet(
    *,
    entries: list[tuple[str, str, int | None, int]],
    max_lines: int = 600,
) -> list[str]:
    """Evaluate (status, rel_path, base_lines, head_lines) and return violation messages."""
    violations: list[str] = []
    for status, rel_path, base_lines, head_lines in entries:
        if is_ignored_path(rel_path):
            continue
        if base_lines is None:
            if head_lines > max_lines:
                violations.append(
                    f"NEW FILE TOO LARGE: {rel_path} has {head_lines} lines (limit {max_lines}). Split into focused modules."
                )
        elif head_lines > max_lines:
            if base_lines <= max_lines:
                violations.append(
                    f"CROSSED LIMIT: {rel_path} grew from {base_lines} to {head_lines} lines (limit {max_lines})."
                )
            elif head_lines > base_lines:
                delta = head_lines - base_lines
                violations.append(
                    f"RATCHET VIOLATION: oversized file {rel_path} grew by +{delta} lines ({base_lines} -> {head_lines}, limit {max_lines}). Extract new logic into a separate module."
                )
    return violations


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path.cwd())
    parser.add_argument("--base-ref", required=True)
    parser.add_argument("--head-ref", default="HEAD")
    parser.add_argument("--max-lines", type=int, default=600)
    args = parser.parse_args(argv)

    entries: list[tuple[str, str, int | None, int]] = []
    for status, rel in changed_files(args.repo, args.base_ref, args.head_ref):
        if is_ignored_path(rel):
            continue
        base_lines = None if status.startswith("A") else git_blob_lines(args.repo, args.base_ref, rel)
        head_lines = git_blob_lines(args.repo, args.head_ref, rel)
        if head_lines is None:
            continue
        entries.append((status, rel, base_lines, head_lines))

    violations = evaluate_ratchet(entries=entries, max_lines=args.max_lines)
    if violations:
        for v in violations:
            print(f"ERROR: {v}", file=sys.stderr)
        return 1
    print(f"File size ratchet passed ({len(entries)} changed code files checked, max_lines={args.max_lines}).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

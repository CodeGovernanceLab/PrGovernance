#!/usr/bin/env python3
"""Test & lint integrity ratchet: block newly added unreasoned test skips and bare check suppressions."""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from pathlib import Path

CODE_EXTS = {".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".go", ".rs", ".java", ".kt", ".swift"}
IGNORED_DIR_PARTS = {"node_modules", "vendor", "dist", "build", ".venv", "venv", "__pycache__", ".git", "test-results"}
SELF_NAMES = {"test_integrity_ratchet.py", "test_test_integrity_ratchet.py"}

# Bare lint/type suppressions without a specific rule or error code.
BARE_NOQA_RE = re.compile(r"#\s*noqa\b(?!\s*:\s*[A-Za-z0-9_,-]+)")
BARE_TYPE_IGNORE_RE = re.compile(r"#\s*type:\s*ignore\b(?!\s*\[[^\]]+\])")
BARE_ESLINT_DISABLE_RE = re.compile(r"(?://|/\*)\s*eslint-disable(?:-next-line|-line)?\s*(?:\*/)?\s*$")

# Unreasoned test skips / trivial placeholder assertions in test files.
PY_SKIP_DECORATOR_BARE_RE = re.compile(r"^\s*@(?:pytest\.mark\.skip|unittest\.skip)\s*(?:\(\s*\))?\s*$")
PY_SKIP_EMPTY_REASON_RE = re.compile(
    r"^\s*@(?:pytest\.mark\.skip|unittest\.skip)\(\s*(?:reason\s*=\s*)?['\"]\s*['\"]\s*\)\s*$"
)
PY_SKIP_CALL_EMPTY_RE = re.compile(r"\bpytest\.skip\(\s*(?:['\"]\s*['\"])?\s*\)")
JS_SKIP_RE = re.compile(r"\b(?:it|test|describe)\.skip\s*\(")
JS_SKIP_REASON_RE = re.compile(r"//\s*skip-reason:\s*\S+", re.IGNORECASE)
BARE_ASSERT_TRUE_RE = re.compile(r"^\s*assert\s+True\s*$")


def is_ignored_path(rel_path: str) -> bool:
    p = Path(rel_path)
    if any(part in IGNORED_DIR_PARTS for part in p.parts):
        return True
    name = p.name.lower()
    if name in SELF_NAMES or ".generated." in name or name.endswith(".min.js") or name.endswith(".d.ts"):
        return True
    return p.suffix.lower() not in CODE_EXTS


def is_test_file(rel_path: str) -> bool:
    p = Path(rel_path)
    name = p.name.lower()
    if any(part.lower() in {"test", "tests", "__tests__"} for part in p.parts[:-1]):
        return True
    return (
        name.startswith("test_")
        or name.startswith("test-")
        or name.endswith("_test.py")
        or name.endswith("_test.go")
        or ".test." in name
        or ".spec." in name
    )


def parse_added_lines(diff_text: str) -> list[tuple[str, int, str]]:
    """Parse unified=0 git diff into (rel_path, line_no, added_line_text)."""
    added: list[tuple[str, int, str]] = []
    current_file: str | None = None
    line_no = 0
    for raw in diff_text.splitlines():
        if raw.startswith("+++ b/"):
            current_file = raw[6:]
            continue
        if raw.startswith("+++ /dev/null"):
            current_file = None
            continue
        if raw.startswith("@@ "):
            m = re.search(r"\+(\d+)", raw)
            line_no = int(m.group(1)) if m else 0
            continue
        if current_file is None:
            continue
        if raw.startswith("+") and not raw.startswith("+++"):
            added.append((current_file, line_no, raw[1:]))
            line_no += 1
    return added


def evaluate_added_lines(added_lines: list[tuple[str, int, str]]) -> list[str]:
    """Evaluate newly added lines and return deterministic integrity violations."""
    violations: list[str] = []
    for rel_path, line_no, text in added_lines:
        if is_ignored_path(rel_path):
            continue
        suffix = Path(rel_path).suffix.lower()

        if suffix == ".py":
            if BARE_NOQA_RE.search(text):
                violations.append(
                    f"{rel_path}:{line_no}: bare '# noqa' added; specify an explicit rule code (e.g. '# noqa: E501')."
                )
            if BARE_TYPE_IGNORE_RE.search(text):
                violations.append(
                    f"{rel_path}:{line_no}: bare '# type: ignore' added; specify an explicit error code (e.g. '# type: ignore[arg-type]')."
                )
        elif suffix in {".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"}:
            if BARE_ESLINT_DISABLE_RE.search(text):
                violations.append(
                    f"{rel_path}:{line_no}: bare eslint-disable added; disable only a specific rule."
                )

        if not is_test_file(rel_path):
            continue

        if suffix == ".py":
            if PY_SKIP_DECORATOR_BARE_RE.match(text) or PY_SKIP_EMPTY_REASON_RE.match(text) or PY_SKIP_CALL_EMPTY_RE.search(text):
                violations.append(
                    f"{rel_path}:{line_no}: unreasoned test skip added; provide an explicit non-empty reason."
                )
            if BARE_ASSERT_TRUE_RE.match(text):
                violations.append(
                    f"{rel_path}:{line_no}: trivial 'assert True' added in test file; assert real behavior."
                )
        elif suffix in {".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"}:
            if JS_SKIP_RE.search(text) and not JS_SKIP_REASON_RE.search(text):
                violations.append(
                    f"{rel_path}:{line_no}: unreasoned JS/TS test skip added; append '// skip-reason: <why>'."
                )

    return violations


def git_diff_added(repo: Path, base_ref: str, head_ref: str) -> list[tuple[str, int, str]]:
    proc = subprocess.run(
        ["git", "-C", str(repo), "diff", "--unified=0", "--no-color", f"{base_ref}...{head_ref}"],
        capture_output=True,
        text=True,
        check=True,
    )
    return parse_added_lines(proc.stdout)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path.cwd())
    parser.add_argument("--base-ref", required=True)
    parser.add_argument("--head-ref", default="HEAD")
    args = parser.parse_args(argv)

    added = git_diff_added(args.repo, args.base_ref, args.head_ref)
    violations = evaluate_added_lines(added)
    if violations:
        for v in violations:
            print(f"ERROR: {v}", file=sys.stderr)
        return 1
    print(f"Test integrity ratchet passed ({len(added)} added lines checked).")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

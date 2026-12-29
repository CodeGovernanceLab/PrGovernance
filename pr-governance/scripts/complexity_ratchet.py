#!/usr/bin/env python3
"""Cyclomatic complexity ratchet check for Python diffs."""

from __future__ import annotations

import argparse
import ast
import subprocess
import sys
from pathlib import Path

from file_size_ratchet import changed_files, is_ignored_path


def _is_wildcard_case(case: ast.match_case) -> bool:
    return (
        case.guard is None
        and isinstance(case.pattern, ast.MatchAs)
        and case.pattern.pattern is None
        and case.pattern.name is None
    )


def _node_complexity(body: list[ast.stmt]) -> int:
    """Compute McCabe cyclomatic complexity for a function body without nested scopes."""
    score = 1
    stack: list[ast.AST] = list(body)
    while stack:
        node = stack.pop()
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            # Score nested functions and classes independently.
            continue
        if isinstance(node, (ast.If, ast.IfExp, ast.For, ast.AsyncFor, ast.While, ast.ExceptHandler)):
            score += 1
        elif isinstance(node, ast.BoolOp):
            score += max(0, len(node.values) - 1)
        elif isinstance(node, ast.comprehension):
            score += len(node.ifs)
        elif isinstance(node, ast.match_case) and not _is_wildcard_case(node):
            score += 1
        stack.extend(ast.iter_child_nodes(node))
    return score


DEFAULT_COMPLEXITY_HINT = (
    "Decompose branching or sequential phases into small, pure helper functions with explicit inputs and unit tests."
)


def extract_function_metrics(source: str) -> dict[str, tuple[int, int]]:
    """Return {qualname: (mccabe_complexity, line_count)} for every Python function/method."""
    tree = ast.parse(source)
    results: dict[str, tuple[int, int]] = {}
    counts: dict[str, int] = {}

    def walk(nodes: list[ast.stmt], prefix: tuple[str, ...]) -> None:
        for stmt in nodes:
            if isinstance(stmt, ast.ClassDef):
                walk(stmt.body, (*prefix, stmt.name))
            elif isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
                raw_name = ".".join((*prefix, stmt.name))
                seen = counts.get(raw_name, 0) + 1
                counts[raw_name] = seen
                qualname = raw_name if seen == 1 else f"{raw_name}#{seen}"
                end_lineno = getattr(stmt, "end_lineno", stmt.lineno) or stmt.lineno
                line_count = max(1, end_lineno - stmt.lineno + 1)
                results[qualname] = (_node_complexity(stmt.body), line_count)
                walk(stmt.body, (*prefix, stmt.name))
            else:
                # Inspect compound statements (e.g. if/try blocks at module or function scope) for nested defs.
                for child in ast.iter_child_nodes(stmt):
                    if isinstance(child, ast.stmt):
                        walk([child], prefix)

    walk(tree.body, ())
    return results


def extract_function_complexities(source: str) -> dict[str, int]:
    """Return {qualname: complexity} for every function/method in Python source."""
    return {name: cc for name, (cc, _lines) in extract_function_metrics(source).items()}


def _git_blob_bytes(repo: Path, ref: str, rel_path: str) -> bytes | None:
    proc = subprocess.run(
        ["git", "-C", str(repo), "show", f"{ref}:{rel_path}"],
        capture_output=True,
    )
    if proc.returncode != 0:
        return None
    return proc.stdout


def _parse_blob_metrics(data: bytes, rel_path: str, ref_label: str) -> dict[str, tuple[int, int]] | None:
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        print(f"WARNING: skipping non-UTF-8 Python file {rel_path} at {ref_label}.", file=sys.stderr)
        return None
    try:
        return extract_function_metrics(text)
    except SyntaxError as exc:
        print(f"WARNING: skipping unparseable Python file {rel_path} at {ref_label}: {exc.msg}.", file=sys.stderr)
        return None


def evaluate_complexity_ratchet(
    *,
    entries: list[tuple[str, str, int | None, int]],
    max_complexity: int = 15,
    remediation_hint: str = "",
) -> list[str]:
    """Evaluate (rel_path, qualname, base_cc, head_cc) and return violation messages."""
    hint = remediation_hint.strip() or DEFAULT_COMPLEXITY_HINT
    violations: list[str] = []
    for rel_path, qualname, base_cc, head_cc in entries:
        if is_ignored_path(rel_path, code_exts={".py"}):
            continue
        if base_cc is None:
            if head_cc > max_complexity:
                violations.append(
                    f"NEW FUNCTION TOO COMPLEX: {rel_path}:{qualname} has complexity {head_cc} (limit {max_complexity}). {hint}"
                )
        elif head_cc > max_complexity:
            if base_cc <= max_complexity:
                violations.append(
                    f"CROSSED COMPLEXITY LIMIT: {rel_path}:{qualname} grew from {base_cc} to {head_cc} (limit {max_complexity}). {hint}"
                )
            elif head_cc > base_cc:
                delta = head_cc - base_cc
                violations.append(
                    f"COMPLEXITY RATCHET VIOLATION: {rel_path}:{qualname} grew by +{delta} ({base_cc} -> {head_cc}, limit {max_complexity}). {hint}"
                )
    return violations


def evaluate_function_length_ratchet(
    *,
    entries: list[tuple[str, str, int | None, int]],
    max_function_lines: int = 80,
    remediation_hint: str = "",
) -> list[str]:
    """Evaluate (rel_path, qualname, base_lines, head_lines) and return violation messages."""
    if max_function_lines <= 0:
        return []
    hint = remediation_hint.strip() or DEFAULT_COMPLEXITY_HINT
    violations: list[str] = []
    for rel_path, qualname, base_lines, head_lines in entries:
        if is_ignored_path(rel_path, code_exts={".py"}):
            continue
        if base_lines is None:
            if head_lines > max_function_lines:
                violations.append(
                    f"NEW FUNCTION TOO LONG: {rel_path}:{qualname} has {head_lines} lines (limit {max_function_lines}). {hint}"
                )
        elif head_lines > max_function_lines:
            if base_lines <= max_function_lines:
                violations.append(
                    f"CROSSED FUNCTION LENGTH LIMIT: {rel_path}:{qualname} grew from {base_lines} to {head_lines} lines (limit {max_function_lines}). {hint}"
                )
            elif head_lines > base_lines:
                delta = head_lines - base_lines
                violations.append(
                    f"FUNCTION LENGTH RATCHET VIOLATION: {rel_path}:{qualname} grew by +{delta} lines ({base_lines} -> {head_lines}, limit {max_function_lines}). {hint}"
                )
    return violations


def collect_diff_metrics(
    repo: Path,
    base_ref: str,
    head_ref: str,
) -> tuple[list[tuple[str, str, int | None, int]], list[tuple[str, str, int | None, int]], int]:
    """Collect function complexity and line-length entries across changed Python files."""
    cc_entries: list[tuple[str, str, int | None, int]] = []
    len_entries: list[tuple[str, str, int | None, int]] = []
    files_checked = 0
    for status, source, rel in changed_files(repo, base_ref, head_ref):
        if is_ignored_path(rel, code_exts={".py"}):
            continue
        head_bytes = _git_blob_bytes(repo, head_ref, rel)
        if head_bytes is None:
            continue
        head_map = _parse_blob_metrics(head_bytes, rel, head_ref)
        if head_map is None:
            continue

        base_map: dict[str, tuple[int, int]]
        if status.startswith("A"):
            base_map = {}
        else:
            base_bytes = _git_blob_bytes(repo, base_ref, source)
            if base_bytes is None:
                base_map = {}
            else:
                parsed_base = _parse_blob_metrics(base_bytes, source, base_ref)
                if parsed_base is None:
                    # Skip diffing against an unparseable historical base blob.
                    continue
                base_map = parsed_base

        files_checked += 1
        for qualname, (head_cc, head_lines) in head_map.items():
            base_pair = base_map.get(qualname)
            cc_entries.append((rel, qualname, None if base_pair is None else base_pair[0], head_cc))
            len_entries.append((rel, qualname, None if base_pair is None else base_pair[1], head_lines))
    return cc_entries, len_entries, files_checked


def collect_diff_entries(
    repo: Path,
    base_ref: str,
    head_ref: str,
) -> tuple[list[tuple[str, str, int | None, int]], int]:
    """Collect function complexity entries across changed Python files."""
    cc_entries, _len_entries, files_checked = collect_diff_metrics(repo, base_ref, head_ref)
    return cc_entries, files_checked


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path.cwd())
    parser.add_argument("--base-ref", required=True)
    parser.add_argument("--head-ref", default="HEAD")
    parser.add_argument("--max-complexity", type=int, default=15)
    parser.add_argument("--max-function-lines", type=int, default=80, help="Max lines per function (0 disables).")
    parser.add_argument("--report-only", action="store_true", help="Warn instead of failing on violations.")
    parser.add_argument("--hint", default="", help="Custom remediation guidance appended to violation messages.")
    args = parser.parse_args(argv)

    cc_entries, len_entries, files_checked = collect_diff_metrics(args.repo, args.base_ref, args.head_ref)
    violations = evaluate_complexity_ratchet(
        entries=cc_entries,
        max_complexity=args.max_complexity,
        remediation_hint=args.hint,
    )
    violations.extend(
        evaluate_function_length_ratchet(
            entries=len_entries,
            max_function_lines=args.max_function_lines,
            remediation_hint=args.hint,
        )
    )
    if violations:
        prefix = "WARNING" if args.report_only else "ERROR"
        for violation in violations:
            print(f"{prefix}: {violation}", file=sys.stderr)
        return 0 if args.report_only else 1
    print(
        f"Complexity ratchet passed ({files_checked} Python files, {len(cc_entries)} functions checked, "
        f"max_complexity={args.max_complexity}, max_function_lines={args.max_function_lines})."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

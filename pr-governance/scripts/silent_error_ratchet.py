#!/usr/bin/env python3
"""Find newly added handlers that catch every error and say nothing.

A handler counts as silent when it catches everything (`except:`, `except Exception`,
`suppress(Exception)`, an empty `catch`) and only passes, continues or returns a constant.
A comment inside the handler that says why is enough to keep it.
"""

from __future__ import annotations

import argparse
import ast
import re
import subprocess
import sys
from collections import Counter
from pathlib import Path

from file_size_ratchet import changed_files, is_ignored_path
from ratchet_support import blob_text, is_test_path, report

BRACE_EXTS = {".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".vue", ".java", ".kt", ".swift"}
EMPTY_CATCH_RE = re.compile(r"\bcatch\b\s*(\([^)]*\))?\s*\{\s*\}")
TYPED_EXTS = {".java", ".kt"}
BROAD_TYPE_RE = re.compile(r"\b(?:Exception|Throwable)\b")
EMPTY_PROMISE_CATCH_RE = re.compile(r"\.catch\(\s*(?:\(\s*\w*\s*\)|\w+)\s*=>\s*\{\s*\}\s*\)")
BROAD = {"Exception", "BaseException"}
HINT = "Catch the expected error type, report the error, or say in a comment inside the handler why it may be ignored."


def _names(node: ast.expr | None) -> set[str]:
    items = node.elts if isinstance(node, ast.Tuple) else [node]
    return {getattr(item, "attr", getattr(item, "id", "")) for item in items if item is not None}


def _says_nothing(stmt: ast.stmt) -> bool:
    if isinstance(stmt, (ast.Pass, ast.Continue, ast.Break)):
        return True
    if isinstance(stmt, ast.Expr):
        return isinstance(stmt.value, ast.Constant)
    if not isinstance(stmt, ast.Return):
        return False
    value = stmt.value
    if value is None or isinstance(value, ast.Constant):
        return True
    return ast.unparse(value) in {"[]", "()", "{}"}


def _is_suppress_all(node: ast.AST) -> bool:
    if not isinstance(node, (ast.With, ast.AsyncWith)):
        return False
    for item in node.items:
        call = item.context_expr
        if isinstance(call, ast.Call) and "suppress" in _names(call.func):
            if any(_names(arg) & BROAD for arg in call.args):
                return True
    return False


def _python_handlers(source: str) -> list[tuple[int, str]]:
    try:
        tree = ast.parse(source)
    except (SyntaxError, ValueError):
        return []
    lines = source.splitlines()
    found: list[tuple[int, str]] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.Try):
            for handler in node.handlers:
                broad = handler.type is None or bool(_names(handler.type) & BROAD)
                text = "\n".join(lines[handler.lineno - 1:handler.end_lineno])
                if broad and "#" not in text and all(_says_nothing(stmt) for stmt in handler.body):
                    tried = ast.unparse(ast.Module(body=node.body, type_ignores=[]))
                    found.append((handler.lineno, f"{tried}\n{text.strip()}"))
        elif _is_suppress_all(node) and "#" not in "\n".join(lines[node.lineno - 1:node.end_lineno]):
            found.append((node.lineno, ast.unparse(node)))
    return found


def _brace_handlers(source: str, *, typed: bool) -> list[tuple[int, str]]:
    found: list[tuple[int, str]] = []
    for pattern in (EMPTY_CATCH_RE, EMPTY_PROMISE_CATCH_RE):
        for match in pattern.finditer(source):
            if typed and not BROAD_TYPE_RE.search(match.group(0)):
                continue
            before = [line.strip() for line in source[:match.start()].splitlines()[-3:]]
            found.append((source.count("\n", 0, match.start()) + 1, " ".join([*before, match.group(0)])))
    return found


def silent_handlers(rel_path: str, source: str) -> list[tuple[int, str]]:
    """Return (line, identity) of each silent handler; the identity survives a move."""
    suffix = Path(rel_path).suffix.lower()
    if suffix == ".py":
        return _python_handlers(source)
    return _brace_handlers(source, typed=suffix in TYPED_EXTS) if suffix in BRACE_EXTS else []


def new_silent_handlers(files: list[tuple[str, str, str]]) -> list[tuple[str, int, str]]:
    """Compare (path, base source, head source) of all changed files together."""
    before: Counter[str] = Counter()
    for path, base, _head in files:
        before.update(identity for _line, identity in silent_handlers(path, base))
    found: list[tuple[str, int, str]] = []
    for path, _base, head in files:
        for line, identity in silent_handlers(path, head):
            if before[identity] > 0:
                before[identity] -= 1
            else:
                found.append((path, line, f"this handler hides every error. {HINT}"))
    return found


def _deleted_files(repo: Path, base_ref: str, head_ref: str) -> list[str]:
    diff = ["git", "-C", str(repo), "diff", "--find-renames", "-l0", "--diff-filter=D", "--name-only", "-z"]
    out = subprocess.run([*diff, f"{base_ref}...{head_ref}"], capture_output=True, check=True).stdout
    return [path for path in out.decode("utf-8", errors="replace").split("\0") if path]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path.cwd())
    parser.add_argument("--base-ref", required=True)
    parser.add_argument("--head-ref", default="HEAD")
    parser.add_argument("--report-only", action="store_true", help="Warn instead of failing.")
    args = parser.parse_args(argv)

    files: list[tuple[str, str, str]] = []
    for status, source, rel in changed_files(args.repo, args.base_ref, args.head_ref):
        if is_ignored_path(rel) or is_test_path(rel):
            continue
        base = "" if status.startswith("A") else blob_text(args.repo, args.base_ref, source)
        files.append((rel, base, blob_text(args.repo, args.head_ref, rel)))
    # A handler that moved out of a deleted file is not new.
    files += [(path, blob_text(args.repo, args.base_ref, path), "")
              for path in _deleted_files(args.repo, args.base_ref, args.head_ref)]
    return report("Silent error", new_silent_handlers(files), report_only=args.report_only)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

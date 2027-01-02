#!/usr/bin/env python3
"""Find newly added handlers that catch every error and say nothing.

A handler counts as silent when it catches everything (`except:`, `except Exception`,
`suppress(Exception)`, an empty `catch`) and only passes, continues or returns a constant.
A comment inside the handler that says why is enough to keep it. Only growth counts: editing
the code around an old handler, or moving it, reports nothing.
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
from ratchet_support import added_lines, blob_text, fork_point, is_test_path, report

BRACE_EXTS = {".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".vue", ".java", ".kt", ".swift"}
EMPTY_CATCH_RE = re.compile(r"\bcatch\b\s*(\([^)]*\))?\s*\{\s*\}")
TYPED_EXTS = {".java", ".kt"}
BROAD_TYPE_RE = re.compile(r"\b(?:Exception|Throwable)\b")
EMPTY_PROMISE_CATCH_RE = re.compile(r"\.catch\(\s*(?:\(\s*\w*\s*\)|\w+)\s*=>\s*\{\s*\}\s*\)")
# Comments and strings, longest form first. Quotes end with the line, so an apostrophe in text stays harmless.
TEXT_RE = re.compile(
    r"//[^\n]*|/\*.*?\*/"
    r'|""".*?"""|"(?:\\.|[^"\\\n])*"'
    r"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`",
    re.DOTALL,
)
Handler = tuple[int, int, str]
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


def _explained(lines: list[str], node: ast.stmt | ast.ExceptHandler) -> bool:
    """Tell whether a comment stands inside the handler, also after its last statement."""
    if "#" in "\n".join(lines[node.lineno - 1:node.end_lineno]):
        return True
    for line in lines[node.end_lineno:]:
        text = line.strip()
        if text:
            return text.startswith("#") and len(line) - len(line.lstrip()) > node.col_offset
    return False


def _python_handlers(source: str) -> list[Handler]:
    try:
        tree = ast.parse(source)
    except (SyntaxError, ValueError):
        return []
    lines = source.splitlines()
    found: list[Handler] = []
    for node in ast.walk(tree):
        if isinstance(node, ast.ExceptHandler):
            broad = node.type is None or bool(_names(node.type) & BROAD)
            silent = broad and all(_says_nothing(stmt) for stmt in node.body)
        else:
            silent = _is_suppress_all(node)
        if silent and not _explained(lines, node):
            last = node.end_lineno if isinstance(node, ast.ExceptHandler) else node.lineno
            found.append((node.lineno, last, " ".join(" ".join(lines[node.lineno - 1:last]).split())))
    return found


def _blank_text(match: re.Match[str]) -> str:
    """Hide the content but keep one mark and every line break, so a commented catch is not empty."""
    return "#" + "".join(char if char == "\n" else " " for char in match.group(0)[1:])


def _brace_handlers(source: str, *, typed: bool) -> list[Handler]:
    source = TEXT_RE.sub(_blank_text, source)
    found: list[Handler] = []
    for pattern in (EMPTY_CATCH_RE, EMPTY_PROMISE_CATCH_RE):
        for match in pattern.finditer(source):
            if typed and not BROAD_TYPE_RE.search(match.group(0)):
                continue
            first = source.count("\n", 0, match.start()) + 1
            found.append((first, first + match.group(0).count("\n"), "".join(match.group(0).split())))
    return found


def silent_handlers(rel_path: str, source: str) -> list[Handler]:
    """Return (first line, last line, text) of each silent handler."""
    suffix = Path(rel_path).suffix.lower()
    if suffix == ".py":
        return _python_handlers(source)
    return _brace_handlers(source, typed=suffix in TYPED_EXTS) if suffix in BRACE_EXTS else []


def new_silent_handlers(
    files: list[tuple[str, str, str]], added: dict[str, set[int]]
) -> list[tuple[str, int, str]]:
    """Compare (path, base source, head source) of all changed files together.

    A handler is new when it stands on an added line and its text occurs more often than before.
    """
    growth: Counter[str] = Counter()
    for path, base, head in files:
        growth.update(text for _first, _last, text in silent_handlers(path, head))
        growth.subtract(text for _first, _last, text in silent_handlers(path, base))
    found: list[tuple[str, int, str]] = []
    for path, _base, head in files:
        for first, last, text in silent_handlers(path, head):
            if growth[text] > 0 and added.get(path, set()).intersection(range(first, last + 1)):
                growth[text] -= 1
                found.append((path, first, f"this handler hides every error. {HINT}"))
    return found


def _deleted_files(repo: Path, base_ref: str, head_ref: str) -> list[str]:
    diff = ["git", "-C", str(repo), "diff", "--find-renames", "-l0", "--diff-filter=D", "--name-only", "-z"]
    out = subprocess.run([*diff, base_ref, head_ref], capture_output=True, check=True).stdout
    return [path for path in out.decode("utf-8", errors="replace").split("\0") if path]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--repo", type=Path, default=Path.cwd())
    parser.add_argument("--base-ref", required=True)
    parser.add_argument("--head-ref", default="HEAD")
    parser.add_argument("--report-only", action="store_true", help="Warn instead of failing.")
    args = parser.parse_args(argv)

    # The target branch may have moved on; only the point where the branch left it counts.
    base_ref = fork_point(args.repo, args.base_ref, args.head_ref)
    files: list[tuple[str, str, str]] = []
    for status, source, rel in changed_files(args.repo, base_ref, args.head_ref):
        if is_ignored_path(rel) or is_test_path(rel):
            continue
        base = "" if status.startswith("A") else blob_text(args.repo, base_ref, source)
        files.append((rel, base, blob_text(args.repo, args.head_ref, rel)))
    # A handler that moved out of a deleted file is not new.
    files += [(path, blob_text(args.repo, base_ref, path), "")
              for path in _deleted_files(args.repo, base_ref, args.head_ref)]
    added = added_lines(args.repo, base_ref, args.head_ref)
    return report("Silent error", new_silent_handlers(files, added), report_only=args.report_only)


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

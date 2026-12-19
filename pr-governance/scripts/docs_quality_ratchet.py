#!/usr/bin/env python3
"""Cross-organization documentation quality ratchet for pull requests.

Blocks newly introduced documentation anti-patterns without failing on legacy debt:
  1. Absolute local host paths (/Users/..., /home/..., C:\\Users\\...)
  2. Dated diary headings in non-changelog/non-archive operational docs
  3. Internal sprint/audit tags (e.g. A1-04, z119, accept-final) in prose
  4. AI filler / marketing puffery in prose
  5. Optional English-only prose enforcement (--language en)
  6. Active doc line-count ratchet (--max-lines, default 300; existing oversized
     docs cannot grow taller)
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from pathlib import Path

IGNORED_DIR_PARTS = {
    "node_modules", "vendor", "dist", "build", ".venv", "venv",
    "__pycache__", ".git", "test-results",
}
HISTORICAL_DIR_PARTS = {"archive", "archives", "adr", "adrs", "research", "evidence"}
HISTORICAL_NAMES = {"changelog.md", "history.md", "releases.md"}
SELF_NAMES = {"docs_quality_ratchet.py", "test_docs_quality_ratchet.py"}

ABS_HOST_PATH_RE = re.compile(
    r"(?:(?<![A-Za-z0-9_.-])/(?:Users|home)/[A-Za-z0-9._-]+/|(?<![A-Za-z0-9_.-])[A-Za-z]:\\Users\\[A-Za-z0-9._-]+\\)"
)
DIARY_HEADING_RE = re.compile(r"^#{1,4}\s+.*(?<!\d)20\d{2}-\d{2}-\d{2}(?!\d)")
AUDIT_TAG_RE = re.compile(r"\b(?:A[1-4]-\d{2}|z\d{3}|accept-final|Wave\s+[1-5])\b")
AI_FILLER_RE = re.compile(
    r"\b(?:seamless|cutting-edge|world-class|next-generation|state-of-the-art|best-in-class"
    r"|it is worth noting|it's worth noting|let's dive in|needless to say"
    r"|at the end of the day|serves as a testament)\b",
    re.IGNORECASE,
)
CJK_RE = re.compile(r"[\u4e00-\u9fff]")
INLINE_CODE_RE = re.compile(r"`[^`]*`")
URL_RE = re.compile(r"https?://\S+")


def is_doc_path(rel_path: str) -> bool:
    p = Path(rel_path)
    if any(part in IGNORED_DIR_PARTS for part in p.parts):
        return False
    if p.name.lower() in SELF_NAMES:
        return False
    return p.suffix.lower() == ".md"


def is_historical_doc(rel_path: str) -> bool:
    p = Path(rel_path)
    parts_lower = {part.lower() for part in p.parts[:-1]}
    if parts_lower & HISTORICAL_DIR_PARTS:
        return True
    if p.name.lower() in HISTORICAL_NAMES:
        return True
    # Quant research subdirectories such as docs/quant/* hold frozen study ledgers.
    if "quant" in parts_lower and "docs" in parts_lower:
        return True
    return False


def strip_inline_code_and_urls(line: str) -> str:
    return URL_RE.sub("", INLINE_CODE_RE.sub("", line))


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


def fenced_lines_in_text(text: str) -> set[int]:
    """Return 1-based line numbers that lie inside fenced code blocks."""
    inside: set[int] = set()
    in_fence = False
    for idx, line in enumerate(text.splitlines(), start=1):
        stripped = line.lstrip()
        if stripped.startswith("```") or stripped.startswith("~~~"):
            in_fence = not in_fence
            inside.add(idx)
            continue
        if in_fence:
            inside.add(idx)
    return inside


def evaluate_added_lines(
    added_lines: list[tuple[str, int, str]],
    *,
    language: str = "any",
    fenced_by_file: dict[str, set[int]] | None = None,
) -> list[str]:
    """Evaluate newly added Markdown lines and return deterministic violations."""
    violations: list[str] = []
    fenced_map = fenced_by_file or {}
    for rel_path, line_no, text in added_lines:
        if not is_doc_path(rel_path):
            continue

        if ABS_HOST_PATH_RE.search(text):
            violations.append(
                f"{rel_path}:{line_no}: absolute local host path added; use a repo-relative path or placeholder."
            )

        if line_no in fenced_map.get(rel_path, set()):
            continue

        historical = is_historical_doc(rel_path)
        prose = strip_inline_code_and_urls(text)

        if not historical and DIARY_HEADING_RE.match(text):
            violations.append(
                f"{rel_path}:{line_no}: dated diary heading added in an active doc; update current truth in place or use CHANGELOG/archive."
            )

        if not historical and AUDIT_TAG_RE.search(prose):
            violations.append(
                f"{rel_path}:{line_no}: internal audit/sprint tag added in active doc prose; keep audit notes in PRs/issues/archive."
            )

        if AI_FILLER_RE.search(prose):
            violations.append(
                f"{rel_path}:{line_no}: marketing/AI filler phrase added; state the concrete fact directly."
            )

        if language == "en" and not historical and CJK_RE.search(prose):
            violations.append(
                f"{rel_path}:{line_no}: non-English CJK text added in English-only documentation (--language en)."
            )

    return violations


def evaluate_line_counts(
    changed_files: list[str],
    *,
    max_lines: int,
    base_counts: dict[str, int | None],
    head_counts: dict[str, int],
) -> list[str]:
    """Ratchet active Markdown file lengths: new files <= max_lines, oversized files cannot grow."""
    if max_lines <= 0:
        return []
    violations: list[str] = []
    for rel_path in sorted(set(changed_files)):
        if not is_doc_path(rel_path) or is_historical_doc(rel_path):
            continue
        head_n = head_counts.get(rel_path, 0)
        if head_n <= max_lines:
            continue
        base_n = base_counts.get(rel_path)
        if base_n is None:
            violations.append(
                f"{rel_path}: new active doc has {head_n} lines (limit {max_lines}); split or keep concise."
            )
        elif head_n > base_n:
            violations.append(
                f"{rel_path}: oversized active doc grew from {base_n} to {head_n} lines (limit {max_lines}); shrink or split instead of appending."
            )
    return violations


def git_show_text(repo: Path, ref: str, rel_path: str) -> str | None:
    proc = subprocess.run(
        ["git", "-C", str(repo), "show", f"{ref}:{rel_path}"],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        return None
    return proc.stdout


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Cross-org documentation quality ratchet")
    parser.add_argument("--repo", type=Path, default=Path.cwd())
    parser.add_argument("--base-ref", required=True)
    parser.add_argument("--head-ref", default="HEAD")
    parser.add_argument("--language", choices=("any", "en"), default="any")
    parser.add_argument("--max-lines", type=int, default=300)
    parser.add_argument("--report-only", action="store_true")
    args = parser.parse_args(argv)

    proc = subprocess.run(
        ["git", "-C", str(args.repo), "diff", "--unified=0", "--no-color", f"{args.base_ref}...{args.head_ref}", "--", "*.md"],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        print(f"ERROR: git diff failed: {proc.stderr.strip()}", file=sys.stderr)
        return 2

    added_lines = parse_added_lines(proc.stdout)
    changed_docs = sorted({rel for rel, _, _ in added_lines if is_doc_path(rel)})

    fenced_by_file: dict[str, set[int]] = {}
    base_counts: dict[str, int | None] = {}
    head_counts: dict[str, int] = {}
    for rel in changed_docs:
        head_txt = git_show_text(args.repo, args.head_ref, rel)
        if head_txt is not None:
            fenced_by_file[rel] = fenced_lines_in_text(head_txt)
            head_counts[rel] = len(head_txt.splitlines())
        base_txt = git_show_text(args.repo, args.base_ref, rel)
        base_counts[rel] = None if base_txt is None else len(base_txt.splitlines())

    violations = evaluate_added_lines(
        added_lines,
        language=args.language,
        fenced_by_file=fenced_by_file,
    )
    violations.extend(
        evaluate_line_counts(
            changed_docs,
            max_lines=args.max_lines,
            base_counts=base_counts,
            head_counts=head_counts,
        )
    )

    if not violations:
        print("docs_quality_ratchet: OK (no newly added documentation quality violations)")
        return 0

    prefix = "WARNING (report-only)" if args.report_only else "ERROR"
    print(f"{prefix}: docs_quality_ratchet found {len(violations)} violation(s):", file=sys.stderr)
    for item in violations:
        print(f"  - {item}", file=sys.stderr)
    return 0 if args.report_only else 1


if __name__ == "__main__":
    raise SystemExit(main())

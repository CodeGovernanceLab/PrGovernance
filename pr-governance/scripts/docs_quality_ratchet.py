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
  7. A deleted or renamed file that an active doc still names in backticks
  8. AGENTS.md over 8,000 characters, unless it was longer before (one long line
     escapes a line limit)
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
MAX_AGENTS_CHARS = 8000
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


FENCE_OPEN_RE = re.compile(r"^(`{3,}|~{3,})")


def _decode_c_quoted_path(quoted: str) -> str:
    """Decode Git's C-quoted UTF-8 filename literal (without surrounding quotes)."""
    out = bytearray()
    idx = 0
    escapes = {"n": 10, "r": 13, "t": 9, "\\": 92, '"': 34}
    while idx < len(quoted):
        ch = quoted[idx]
        if ch == "\\" and idx + 1 < len(quoted):
            nxt = quoted[idx + 1]
            if nxt in escapes:
                out.append(escapes[nxt])
                idx += 2
                continue
            if idx + 3 < len(quoted) and all(c in "01234567" for c in quoted[idx + 1 : idx + 4]):
                out.append(int(quoted[idx + 1 : idx + 4], 8))
                idx += 4
                continue
        out.extend(ch.encode("utf-8"))
        idx += 1
    return out.decode("utf-8", errors="replace")


def _parse_plus_header(raw: str) -> str | None:
    """Extract repo-relative path from a unified diff '+++ ' header."""
    rest = raw[4:].rstrip("\t")
    if rest == "/dev/null":
        return None
    if rest.startswith('"') and rest.endswith('"') and len(rest) >= 2:
        rest = _decode_c_quoted_path(rest[1:-1])
    if rest.startswith("b/"):
        return rest[2:]
    return None


def parse_added_lines(diff_text: str) -> list[tuple[str, int, str]]:
    """Parse unified=0 git diff into (rel_path, line_no, added_line_text)."""
    added: list[tuple[str, int, str]] = []
    current_file: str | None = None
    in_hunk = False
    line_no = 0
    for raw in diff_text.splitlines():
        if raw.startswith("diff --git "):
            current_file = None
            in_hunk = False
            continue
        if raw.startswith("+++ "):
            current_file = _parse_plus_header(raw)
            in_hunk = False
            continue
        if raw.startswith("@@ "):
            m = re.search(r"\+(\d+)", raw)
            line_no = int(m.group(1)) if m else 0
            in_hunk = current_file is not None
            continue
        if not in_hunk or current_file is None:
            continue
        if raw.startswith("+"):
            added.append((current_file, line_no, raw[1:]))
            line_no += 1
    return added


def fenced_lines_in_text(text: str) -> set[int]:
    """Return 1-based line numbers that lie inside fenced code blocks."""
    inside: set[int] = set()
    fence_char: str | None = None
    fence_len = 0
    for idx, line in enumerate(text.splitlines(), start=1):
        stripped = line.lstrip()
        if fence_char is None:
            m = FENCE_OPEN_RE.match(stripped)
            if m:
                marker = m.group(1)
                # Backtick info strings cannot contain backticks per CommonMark.
                if marker[0] != "`" or "`" not in stripped[len(marker):]:
                    fence_char = marker[0]
                    fence_len = len(marker)
                    inside.add(idx)
            continue
        inside.add(idx)
        close_run = stripped.rstrip()
        if len(close_run) >= fence_len and set(close_run) == {fence_char}:
            fence_char = None
            fence_len = 0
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


def evaluate_agents_size(path: str, base_text: str | None, head_text: str) -> list[str]:
    """Agent instructions are read in every session, so their total length counts, not their lines."""
    size = len(head_text)
    if Path(path).name != "AGENTS.md" or size <= max(MAX_AGENTS_CHARS, len(base_text or "")):
        return []
    return [f"{path}: {size} characters (limit {MAX_AGENTS_CHARS}); remove rules that a check already enforces."]


def removed_paths(repo: Path, base_ref: str, head_ref: str) -> list[str]:
    """Old paths of the files that this pull request deletes or renames."""
    proc = subprocess.run(
        ["git", "-C", str(repo), "diff", "--name-status", "-z", "-M", "--diff-filter=DR", base_ref, head_ref],
        capture_output=True, text=True, errors="surrogateescape", check=True,
    )
    fields, paths = iter(proc.stdout.split("\0")), []
    for status in fields:
        if status:
            paths.append(next(fields))
            if status.startswith("R"):
                next(fields)
    return paths


def evaluate_removed_paths(repo: Path, removed: list[str], head_ref: str) -> list[str]:
    """Active docs that still name a removed file in backticks."""
    if not removed:
        return []
    proc = subprocess.run(
        ["git", "-C", str(repo), "grep", "-z", "-n", "-I", "-F", "-f", "-", head_ref, "--", "*.md"],
        input="".join(f"`{path}`\n" for path in removed),
        capture_output=True, text=True, errors="surrogateescape", check=False,
    )
    if proc.returncode > 1:
        raise RuntimeError(f"git grep failed: {proc.stderr.strip()}")
    violations: list[str] = []
    for hit in proc.stdout.splitlines():
        name, line_no, text = hit.split("\0", 2)
        rel_path = name.removeprefix(f"{head_ref}:")
        if not is_doc_path(rel_path) or is_historical_doc(rel_path):
            continue
        for path in removed:
            if f"`{path}`" in text:
                violations.append(
                    f"{rel_path}:{line_no}: names `{path}`, which this pull request removes or renames; update the text."
                )
    return violations


def git_merge_base(repo: Path, base_ref: str, head_ref: str) -> str:
    proc = subprocess.run(
        ["git", "-C", str(repo), "merge-base", base_ref, head_ref],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode == 0 and proc.stdout.strip():
        return proc.stdout.strip()
    return base_ref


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

    merge_base = git_merge_base(args.repo, args.base_ref, args.head_ref)
    proc = subprocess.run(
        [
            "git", "-C", str(args.repo), "-c", "core.quotepath=false",
            "diff", "--unified=0", "--no-color", f"{merge_base}..{args.head_ref}",
        ],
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
    agents_size: list[str] = []
    for rel in changed_docs:
        head_txt = git_show_text(args.repo, args.head_ref, rel)
        if head_txt is not None:
            fenced_by_file[rel] = fenced_lines_in_text(head_txt)
            head_counts[rel] = len(head_txt.splitlines())
        base_txt = git_show_text(args.repo, merge_base, rel)
        base_counts[rel] = None if base_txt is None else len(base_txt.splitlines())
        agents_size.extend(evaluate_agents_size(rel, base_txt, head_txt or ""))

    violations = agents_size + evaluate_removed_paths(
        args.repo, removed_paths(args.repo, merge_base, args.head_ref), args.head_ref
    )
    violations += evaluate_added_lines(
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

#!/usr/bin/env python3
"""Local governance for repositories without server-side branch protection.

The private repositories run on a plan that provides neither protected branches
nor secret scanning, and hosted Actions may be blocked by billing. The checks a
public repository enforces in Actions therefore run here instead: staged
secrets, commit messages, direct or forced pushes to a protected branch, and a
publication audit over tracked files.

The push scan warns and skips when Gitleaks is unavailable. The rules are
intentionally conservative: a false positive costs one rewrite, a false negative
publishes a credential.
"""

import argparse
import codecs
import importlib.util
import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from hook_install import (
    check_drift,
    git,
    git_output,
    install,
    repository_root,
    run,
    scanner_files,
    vendor,
    verify,
)

DEFAULT_CONFIG = {
    "protected_branches": ["main", "master"],
    "max_header": 72,
    "commit_types": ["feat", "fix", "docs", "refactor", "test", "chore",
                     "perf", "ci", "build", "revert"],
    "ignore_paths": [],
    "allow_values": [],
}

CREDENTIAL_ASSIGNMENT = (
    r"(?i)(?<![A-Za-z0-9_])[\"']?[A-Za-z0-9_.-]*"
    r"(?:api[_-]?key|secret|token|password|passwd)"
    r"(?:[_-]?(?:access[_-]?key|key[_-]?base|value|hash|token|secret))*"
    r"[\"']?\s*[:=]\s*"
)
QUOTED_VALUE = r"(?P<value>(?:\\.|(?!(?P=q))[^\\\n]){16,})(?P=q)(?![A-Za-z0-9_])"
SECRET_RULES = [
    ("private-key", re.compile(
        r"-----BEGIN (?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY-----")),
    ("github-token", re.compile(
        r"\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})")),
    ("aws-access-key", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("slack-token", re.compile(
        r"\b(?:xox[baprs]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,})")),
    ("credential-assignment", re.compile(CREDENTIAL_ASSIGNMENT + r"(?P<q>['\"]{3})" + QUOTED_VALUE)),
    ("credential-assignment", re.compile(CREDENTIAL_ASSIGNMENT + r"(?P<q>['\"])" + QUOTED_VALUE)),
    ("environment-fallback", re.compile(
        r"(?i)(?:os\.)?(?:getenv|environ\.get)\(\s*(['\"])(?P<name>[^'\"]+)\1\s*,\s*"
        r"(?P<q>['\"])" + QUOTED_VALUE)),
]

PLACEHOLDER = re.compile(
    r"(?i)(?:\bexample\b|\bsample\b|\bsynthetic\b|\bdummy\b|\bplaceholder\b"
    r"|\bchange[_-]?me\b|\bredacted\b|your[_-]?(?:token|key|secret))")
ANGLE_PLACEHOLDER = re.compile(r"<[^>]+>")
SENSITIVE_FILE = re.compile(
    r"(^|/)(?:\.env(?:\.[^/]+)?|id_(?:rsa|dsa|ecdsa|ed25519)|credentials\.json"
    r"|[^/]+\.(?:pem|key|p12|pfx|keystore|jks|bks))$", re.IGNORECASE)
SENSITIVE_EXEMPT = re.compile(
    r"(?i)(?:^|/)(?:\.env\.(?:example|sample|template)|[^/]+\.example\.[^/]+"
    r"|[^/]*_example\.[^/]+)$")
KEY_CONTAINER = re.compile(
    r"[^/]+\.(?:pem|key|p12|pfx|keystore|jks|bks)$", re.IGNORECASE)
SHELL_DELIMITER = re.compile(r"\$\{|}")
SHELL_VARIABLE = re.compile(r"\$(?:\{|[A-Za-z_]\w*)")
SHELL_FALLBACK = re.compile(r"[A-Za-z_][A-Za-z0-9_]*:?[=+-](.*)$", re.S)
SHELL_REFERENCE = re.compile(r'^\$(?:\{[^"\']*\}|[A-Za-z_][A-Za-z0-9_]*)$')
CREDENTIAL_NAME = re.compile(r"(?i)api[_-]?key|secret|token|password|passwd")


def is_sensitive(path):
    return bool(SENSITIVE_FILE.search(path)) and (
        bool(KEY_CONTAINER.search(path)) or not SENSITIVE_EXEMPT.search(path))


def exempt(value):
    return (bool(ANGLE_PLACEHOLDER.fullmatch(value))
            or bool(PLACEHOLDER.search(value)))


def _expansion_end(text, start):
    """Find the closing brace of a shell expansion, allowing nested defaults."""
    depth = 1
    for token in SHELL_DELIMITER.finditer(text, start):
        depth += 1 if token.group() == "${" else -1
        if depth == 0:
            return token.start()
    return len(text)


def shell_fallbacks(text):
    """Collect literal fragments, ignoring variable names and :? or ? diagnostics."""
    literals = []
    start = 0
    while variable := SHELL_VARIABLE.search(text, start):
        if start < variable.start():
            literals.append(text[start:variable.start()])
        start = variable.end()
        if variable.group() == "${":
            end = _expansion_end(text, start)
            fallback = SHELL_FALLBACK.match(text[start:end])
            if fallback:
                literals.extend(shell_fallbacks(fallback.group(1)))
            start = end + 1
    if start < len(text):
        literals.append(text[start:])
    return literals


def shell_reference_is_safe(value):
    return bool(SHELL_REFERENCE.match(value)) and all(
        exempt(literal) for literal in shell_fallbacks(value))


ZERO_SHA = re.compile(r"^0+$")
CONVENTIONAL = r"^(?:%s)(?:\([^)]+\))?!?: .+"


def config(root):
    root = repository_root(root)
    common = git("-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir")
    policy = Path(common.stdout.strip()) / "governance" / "governance.json"
    values = {key: list(value) if isinstance(value, list) else value
              for key, value in DEFAULT_CONFIG.items()}
    if common.returncode == 0 and policy.is_file():
        loaded = json.loads(policy.read_text())
        if not isinstance(loaded, dict):
            raise SystemExit("governance: .githooks/governance.json must be an object")
        values.update(loaded)
    for key in ("protected_branches", "commit_types", "ignore_paths", "allow_values"):
        listed = values[key]
        if not isinstance(listed, list) or not all(isinstance(item, str) and item for item in listed):
            raise SystemExit(f"governance: {key} must be a list of non-empty strings")
    if not isinstance(values["max_header"], int) or values["max_header"] < 1:
        raise SystemExit("governance: max_header must be a positive integer")
    return values


def _secret_rule(line, allow):
    for rule, pattern in SECRET_RULES:
        for match in pattern.finditer(line):
            if rule == "environment-fallback" and not CREDENTIAL_NAME.search(match.group("name")):
                continue
            value = match.group("value") if "value" in pattern.groupindex else match.group()
            if value not in allow and not exempt(value) and not shell_reference_is_safe(value):
                return rule
    return None


def scan_text(text, allow=()):
    findings = []
    for number, line in enumerate(text.splitlines(), 1):
        rule = _secret_rule(line, allow)
        if rule:
            findings.append((number, rule))
    return findings


def tracked_entries(root, staged, changed_only):
    """Return (path, blob sha) for the index or for the committed tree."""
    changed = None
    if staged and changed_only:
        changed = set(filter(None, git_output(
            root, "diff", "--cached", "--name-only", "-z", "--diff-filter=ACMRT").split("\0")))
    if staged:
        records = git_output(root, "ls-files", "-s", "-z")
    else:
        records = git_output(root, "ls-tree", "-r", "-z", "--full-tree", "HEAD")
    entries = []
    for record in records.split("\0"):
        if not record:
            continue
        meta, path = record.split("\t", 1)
        # ls-files gives mode/sha/stage, ls-tree gives mode/type/sha.
        mode, second, third = meta.split()
        if mode != "160000" and (changed is None or path in changed):
            entries.append((path, second if staged else third))
    return entries


def read_objects(root, shas):
    unique = sorted(set(shas))
    if not unique:
        return {}
    result = subprocess.run(("git", "-C", root, "cat-file", "--batch"),
                            input="".join(sha + "\n" for sha in unique).encode(),
                            capture_output=True, check=False)
    if result.returncode != 0:
        raise SystemExit("governance: cannot read tracked objects: "
                         + result.stderr.decode("utf-8", "replace").strip())
    data = result.stdout
    objects = {}
    index = 0
    for sha in unique:
        end = data.find(b"\n", index)
        if end < 0:
            raise SystemExit("governance: truncated object stream")
        header = data[index:end].decode("utf-8", "replace").split()
        index = end + 1
        if len(header) < 3:
            raise SystemExit(f"governance: object {sha} is missing from the object database")
        size = int(header[2])
        content = data[index:index + size]
        index += size + 1
        if header[1] != "blob":
            raise SystemExit(f"governance: object {sha} is a {header[1]}, not a blob")
        objects[sha] = content
    return objects


def text_of(content):
    if content.startswith(codecs.BOM_UTF16_LE) or content.startswith(codecs.BOM_UTF16_BE):
        return content.decode("utf-16", errors="replace")
    if b"\x00" in content:
        half = len(content) // 2
        even = content[0::2].count(0)
        odd = content[1::2].count(0)
        if half and max(even, odd) / half > 0.3:
            encoding = "utf-16-le" if odd > even else "utf-16-be"
            return content.decode(encoding, errors="replace")
        if content.count(0) / len(content) > 0.3:
            return None
        content = content.replace(b"\x00", b"")
    return content.decode("utf-8", errors="replace")


def ignored(path, prefixes):
    return any(path == prefix or (prefix.endswith("/") and path.startswith(prefix))
               for prefix in prefixes)


def audit(root, staged, settings, changed_only=False):
    root = repository_root(root)
    findings = []
    entries = [(path, sha) for path, sha in tracked_entries(root, staged, changed_only)
               if not ignored(path, settings["ignore_paths"])]
    sensitive_paths = {path for path, _ in entries if is_sensitive(path)}
    findings.extend(f"{path}: sensitive file is tracked" for path in sorted(sensitive_paths))
    candidates = [(path, sha) for path, sha in entries if path not in sensitive_paths]
    objects = read_objects(root, [sha for _path, sha in candidates])
    allow = settings.get("allow_values", ())
    for path, sha in candidates:
        content = text_of(objects[sha])
        if content is None:
            continue
        for number, rule in scan_text(content, allow):
            findings.append(f"{path}:{number}: {rule}")
    return findings


def check_header(message, settings):
    first = message.splitlines()[0] if message else ""
    if first.startswith("Merge ") or first.startswith('Revert "'):
        return None
    if len(first) > settings["max_header"]:
        return f"commit header is {len(first)} characters (max {settings['max_header']})"
    pattern = CONVENTIONAL % "|".join(re.escape(t) for t in settings["commit_types"])
    if not re.match(pattern, first):
        return "commit header must be `<type>(<scope>): <summary>` with a conventional type"
    return None


def protected_push(lines, settings, is_ancestor):
    problems = []
    for line in lines:
        parts = line.split()
        if len(parts) != 4:
            continue
        _local_ref, local_sha, remote_ref, remote_sha = parts
        branch = remote_ref.removeprefix("refs/heads/")
        if remote_ref.startswith("refs/heads/") and branch in settings["protected_branches"]:
            problems.append(f"direct push to protected branch {branch}; open a pull request")
        if remote_ref.startswith("refs/tags/"):
            if not ZERO_SHA.match(remote_sha) and remote_sha != local_sha:
                problems.append(f"refusing to move or delete tag {remote_ref}; tags are immutable")
            continue
        if ZERO_SHA.match(local_sha) or ZERO_SHA.match(remote_sha):
            continue
        if not is_ancestor(remote_sha, local_sha):
            problems.append(f"non-fast-forward push to {remote_ref}; rebase instead of force-pushing")
    return problems


def hook_pre_commit(root):
    problems = audit(root, True, config(root), changed_only=True)
    ruff_bin = shutil.which("ruff")
    if not ruff_bin:
        return problems
    staged_py = [
        path for path in git_output(root, "diff", "--cached", "--name-only", "--diff-filter=ACM", "-z").split("\0")
        if path.endswith(".py")
    ]
    if not staged_py:
        return problems
    res = run(ruff_bin, "check", "--quiet", *staged_py, cwd=root)
    if res.returncode != 0:
        detail = (res.stdout or res.stderr).strip()
        problems.append(f"ruff check failed on staged Python files:\n{detail}" if detail else "ruff check failed")
    return problems


def hook_commit_msg(root, message_file):
    if not message_file:
        return ["commit-msg hook needs the message file"]
    text = Path(message_file).read_text().splitlines()
    # `git commit -v` appends the diff below this marker; Git drops it from the message.
    scissors = "# ------------------------ >8 ------------------------"
    if scissors in text:
        text = text[:text.index(scissors)]
    lines = [(number, line) for number, line in enumerate(text, 1) if not line.startswith("#")]
    error = check_header(lines[0][1] if lines else "", config(root))
    problems = [error] if error else []
    for number, line in lines[1:]:
        if len(line) > 100:
            problems.append(f"commit body/footer line {number} is {len(line)} characters (max 100)")
    return problems


def tracks_push_target(root, remote, url):
    # Git supplies the URL as both arguments for a push without a named remote.
    if not remote or not url or remote == url:
        return False
    if git("-C", root, "config", "--get-all", f"remote.{remote}.pushurl").returncode != 1:
        return False
    fetch = git("-C", root, "remote", "get-url", "--all", "--", remote)
    return fetch.returncode == 0 and fetch.stdout.splitlines() == [url]


def scan_push(root, updates, remote, url):
    binary = shutil.which("gitleaks")
    if not binary:
        print("governance: warning: gitleaks not found; skipping push secret scan", file=sys.stderr)
        return []
    script, rules = scanner_files(Path(__file__).resolve().parent)
    if not script.is_file() or not rules.is_file():
        return ["missing secret_scan.py or .gitleaks.toml; install from PrGovernance/local"]
    spec = importlib.util.spec_from_file_location("secret_scan", script)
    scanner = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(scanner)
    tracked = [f"--remotes={remote}"] if tracks_push_target(root, remote, url) else []
    for head, old in updates:
        # The old tip comes directly from the push target, even with a pushurl.
        previous = [] if ZERO_SHA.match(old) else [old]
        revisions = git_output(root, "rev-list", "--boundary", head, "--not",
                               *tracked, *previous, "--").splitlines()
        if not revisions:
            continue
        bases = [rev[1:] for rev in revisions if rev.startswith("-")]
        if len(bases) == 1:
            found = scanner.range_scan(binary, bases[0], head, root=root, config=rules)
        else:
            # The range CLI requires one base. Include root commits on an
            # empty remote and exclude every boundary on a multi-base push.
            opts = " ".join(["--diff-merges=first-parent", head, *("^" + base for base in bases)])
            with tempfile.TemporaryDirectory() as directory:
                found = scanner.scan(binary, "git", root, Path(directory) / "range.json",
                                     config=rules, log_opts=opts)
        if found:
            return ["Gitleaks found credentials in outgoing commits; push blocked"]
    return []


def hook_pre_push(root, lines, remote=None, url=None):
    settings = config(root)

    def is_ancestor(old, new):
        return git("-C", root, "merge-base", "--is-ancestor", old, new).returncode == 0

    problems = protected_push(lines, settings, is_ancestor)
    if problems:
        return problems
    updates = []
    for line in lines:
        parts = line.split()
        if len(parts) == 4 and not ZERO_SHA.match(parts[1]) and parts[1] != parts[3]:
            updates.append((parts[1], parts[3]))
    if not updates:
        return []
    try:
        return scan_push(root, updates, remote, url)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError):
        return ["secret scan failed; push blocked, raw output suppressed"]


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command",
                        choices=["audit", "pre-commit", "commit-msg", "pre-push", "install",
                                 "vendor", "verify", "check-drift"])
    parser.add_argument("argument", nargs="?")
    parser.add_argument("push_url", nargs="?")
    parser.add_argument("--staged", action="store_true",
                        help="audit the index instead of the committed tree")
    parser.add_argument("--root", default=".")
    parser.add_argument("--source", help="directory to install the hooks from or compare against")
    parser.add_argument("--include-merge-gate", action="store_true",
                        help="with install or verify, include merge_gate.py, "
                             "test_merge_gate*.py, and check_hygiene.py inside the installed "
                             ".git/governance directory")
    options = parser.parse_args(argv)
    root = repository_root(str(Path(options.root).resolve()))
    commands = {
        "audit": lambda: audit(root, options.staged, config(root)),
        "pre-commit": lambda: hook_pre_commit(root),
        "commit-msg": lambda: hook_commit_msg(root, options.argument),
        "pre-push": lambda: hook_pre_push(root, sys.stdin.read().splitlines(), options.argument, options.push_url),
        "install": lambda: install(root, options.source, include_merge_gate=options.include_merge_gate),
        "verify": lambda: verify(root, options.source, include_merge_gate=options.include_merge_gate),
        "vendor": lambda: vendor(root, options.source),
        "check-drift": lambda: check_drift(root, options.source),
    }
    problems = commands[options.command]()
    for problem in problems:
        print(f"governance: {problem}", file=sys.stderr)
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

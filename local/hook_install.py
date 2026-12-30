"""Install, verify, copy and compare the governance hooks of a repository.

`governance.py` is the command line; this module also holds its Git helpers. Both files
belong together: `install` and `vendor` always copy the two.
"""
import difflib
import hashlib
import os
import shlex
import shutil
import subprocess
from pathlib import Path

HOOK_NAMES = frozenset("""
applypatch-msg pre-applypatch post-applypatch pre-commit pre-merge-commit
prepare-commit-msg commit-msg post-commit pre-rebase post-checkout post-merge
pre-push pre-receive update proc-receive post-receive post-update
reference-transaction push-to-checkout pre-auto-gc post-rewrite
sendemail-validate fsmonitor-watchman p4-changelist p4-prepare-changelist
p4-post-changelist p4-pre-submit post-index-change
""".split())


def run(*args, cwd=None, input_text=None):
    return subprocess.run(args, cwd=cwd, input=input_text, capture_output=True,
                          text=True, check=False)


def git(*args, input_text=None):
    return run("git", *args, input_text=input_text)


def git_output(root, *args):
    result = git("-C", root, *args)
    if result.returncode != 0:
        raise SystemExit(f"governance: git {' '.join(args)} failed: {result.stderr.strip()}")
    return result.stdout


HOOK_FILES = ("governance.py", "pre-commit", "commit-msg", "pre-push")
MERGE_GATE_FILES = (
    ("merge_gate.py", "governance/merge_gate.py"),
    ("test_merge_gate.py", "governance/tests/test_merge_gate.py"),
    ("test_merge_gate_receipts.py", "governance/tests/test_merge_gate_receipts.py"),
    ("test_merge_gate_audit.py", "governance/tests/test_merge_gate_audit.py"),
    ("check_hygiene.py", "scripts/check_hygiene.py"),
)
DRIFT_FILES = (
    ("governance.py", ".githooks/governance.py"),
    ("hook_install.py", ".githooks/hook_install.py"),
    *MERGE_GATE_FILES,
)


def scanner_files(source):
    if source.name == "local":
        action = source.parent / "pr-governance"
        return action / "scripts/secret_scan.py", action / ".gitleaks.toml"
    return source / "secret_scan.py", source / ".gitleaks.toml"


def hook_sources(source):
    return [source / name for name in (*HOOK_FILES, "hook_install.py")] + list(scanner_files(source))


def tracked_hooks(root_path, source_dir):
    """(source, path in the repository) of the hook files, when the repository keeps its own copy."""
    if not (root_path / ".githooks" / "governance.py").is_file():
        return []
    return [(path, f".githooks/{path.name}") for path in hook_sources(source_dir)]


def _missing_files(paths):
    return [f"missing file {path.name} in {path.parent}" for path in paths if not path.is_file()]


def _common_git_dir(root):
    common = git_output(root, "rev-parse", "--path-format=absolute", "--git-common-dir")
    return Path(common.strip())


def _hook_worktrees(root, layout):
    enabled = git("-C", root, "config", "--bool", "--get", "extensions.worktreeConfig")
    if enabled.stdout.strip() != "true":
        return [root]
    return [str(path) for path in layout[2] if path.is_dir()]


def _hook_path(worktree, target):
    result = git("-C", worktree, "config", "--path", "--get", "core.hooksPath")
    configured = result.stdout.strip()
    return configured, bool(configured) and Path(configured).resolve() == target.resolve()


def _verify_merge_gate(root, target, source):
    problems = []
    for name, dest_rel in MERGE_GATE_FILES:
        installed = target / name
        if installed.is_symlink() or not installed.is_file():
            problems.append(f"{installed} is missing or not a regular file; run install --include-merge-gate")
            continue
        if source is not None:
            expected = source / name
            if not expected.is_file():
                problems.append(f"missing file {name} in {source}")
                continue
        else:
            expected = root / dest_rel
            if not expected.exists() and not expected.is_symlink():
                continue
            error = _validate_regular_destination(root, dest_rel)
            if error:
                problems.append(f"{dest_rel} invalid destination: {error}")
                continue
        if installed.read_bytes() != expected.read_bytes():
            problems.append(f"{installed} differs from {expected}; run install --include-merge-gate")
    return problems


def _verify_files(files, target):
    problems = []
    for path in files:
        installed = target / path.name
        if installed.is_symlink() or not installed.is_file():
            problems.append(f"{installed} is missing; run install")
            continue
        if installed.read_bytes() != path.read_bytes():
            problems.append(f"{installed} differs from {path}; run install")
        if path.name in HOOK_FILES and not os.access(installed, os.X_OK):
            problems.append(f"{installed} is not executable; run install")
    return problems


def _verify_policy(policy, target):
    installed = target / "governance.json"
    if installed.is_symlink() or not installed.is_file():
        return [f"{installed} is missing; run install"]
    if installed.read_text() != (policy.read_text() if policy.is_file() else "{}\n"):
        expected = policy if policy.is_file() else "the default policy"
        return [f"{installed} differs from {expected}; run install"]
    return []


def verify(root, source=None, include_merge_gate=False):
    root = repository_root(root)
    hook_source = Path(source) if source else Path(root) / ".githooks"
    files = hook_sources(hook_source)
    missing = _missing_files(files)
    if missing:
        return missing
    target = _common_git_dir(root) / "governance"
    problems = _verify_files(files, target) + _verify_policy(hook_source / "governance.json", target)
    check_gate = include_merge_gate or any(
        (target / src_name).exists() or (target / src_name).is_symlink()
        for src_name, _ in MERGE_GATE_FILES
    )
    if check_gate:
        problems.extend(_verify_merge_gate(Path(root), target, hook_source if source is not None else None))
    for worktree in _hook_worktrees(root, repository_layout(root)):
        configured, matches = _hook_path(worktree, target)
        if not matches:
            problems.append(f"core.hooksPath for {worktree} is {configured or 'unset'}, "
                            f"not {target}; run install")
    return problems


def inside(path, base):
    return path == base or base in path.parents


def repository_layout(root):
    common = _common_git_dir(root).resolve()
    git_dir = Path(git_output(root, "rev-parse", "--path-format=absolute",
                              "--absolute-git-dir").strip()).resolve()
    roots = []
    listed = git("-C", root, "worktree", "list", "--porcelain", "-z")
    if listed.returncode == 0:
        roots.extend(Path(field[len("worktree "):]).resolve()
                     for field in listed.stdout.split("\0")
                     if field.startswith("worktree "))
    current = Path(root).resolve()
    if current not in roots:
        roots.append(current)
    return common, git_dir, roots


def worktree_controlled(path, layout):
    common, git_dir, roots = layout
    resolved = path.resolve()
    if inside(resolved, git_dir) or inside(resolved, common):
        return False
    return any(inside(resolved, base) for base in roots)


def previous_hooks(root, target, layout):
    result = git("-C", root, "config", "--path", "--get", "core.hooksPath")
    value = result.stdout.strip()
    if result.returncode == 0 and value:
        path = Path(root) / value
    else:
        default = git("-C", root, "rev-parse", "--path-format=absolute", "--git-path", "hooks")
        if default.returncode != 0:
            return None
        path = Path(default.stdout.strip())
    path = path.resolve()
    if path == target.resolve() or not path.is_dir() or worktree_controlled(path, layout):
        return None
    return path


def inherited_hooks(worktrees, target, layout, skip):
    sources = {}
    for root in worktrees:
        directory = previous_hooks(root, target, layout)
        if directory is None:
            continue
        for entry in directory.iterdir():
            if not entry.is_file() or not os.access(entry, os.X_OK):
                continue
            if entry.name not in HOOK_NAMES or entry.name in skip or worktree_controlled(entry, layout):
                continue
            known = sources.get(entry.name)
            if known is not None and known.resolve() != entry.resolve():
                return None, [f"{entry.name} is inherited from both {known.resolve()} and "
                              f"{entry.resolve()}; keep a single hook directory"]
            sources[entry.name] = entry
    return sources, []


def _validate_regular_destination(root_path, dest_rel):
    current = root_path
    for part in Path(dest_rel).parts[:-1]:
        current = current / part
        if current.is_symlink() or (current.exists() and not current.is_dir()):
            return f"{current} is not a regular directory"
    dest = root_path / dest_rel
    if dest.is_symlink() or (dest.exists() and not dest.is_file()):
        return f"{dest} is not a regular file"
    return None


def _diff_summary(src_label, dst_label, src_bytes, dst_bytes, max_lines=20):
    src_lines = src_bytes.decode("utf-8", errors="replace").splitlines()
    dst_lines = dst_bytes.decode("utf-8", errors="replace").splitlines()
    diff = list(difflib.unified_diff(
        src_lines, dst_lines, fromfile=src_label, tofile=dst_label, lineterm="", n=2,
    ))
    if not diff:
        return "line-ending or trailing-newline difference"
    added = sum(1 for line in diff if line.startswith("+") and not line.startswith("+++"))
    removed = sum(1 for line in diff if line.startswith("-") and not line.startswith("---"))
    summary = f"+{added}/-{removed} lines"
    preview = "\n".join(diff[:max_lines])
    if len(diff) > max_lines:
        preview += f"\n... ({len(diff) - max_lines} more diff lines)"
    return f"{summary}\n{preview}"


def _vendor_paths(root, source):
    root_path = Path(repository_root(root))
    source_dir = Path(source) if source else Path(__file__).resolve().parent
    error = None
    if not root_path.is_dir():
        error = f"target root does not exist: {root_path}"
    elif not source_dir.is_dir():
        error = f"source directory does not exist: {source_dir}"
    return root_path, source_dir, error


def check_drift(root, source=None):
    """Compare vendored governance files in root against canonical local/ sources."""
    root_path, source_dir, error = _vendor_paths(root, source)
    if error:
        return [error]
    problems = []
    for src_name, dest_rel in DRIFT_FILES:
        src_path = source_dir / src_name
        if not src_path.is_file():
            problems.append(f"missing canonical file {src_name} in {source_dir}")
            continue
        src_bytes = src_path.read_bytes()
        src_sha = hashlib.sha256(src_bytes).hexdigest()
        dest_error = _validate_regular_destination(root_path, dest_rel)
        if dest_error:
            problems.append(f"{dest_rel} invalid destination: {dest_error} (expected sha256 {src_sha})")
            continue
        dst_path = root_path / dest_rel
        if not dst_path.is_file():
            problems.append(f"{dest_rel} is missing or not a regular file (expected sha256 {src_sha})")
            continue
        dst_bytes = dst_path.read_bytes()
        dst_sha = hashlib.sha256(dst_bytes).hexdigest()
        if dst_sha != src_sha:
            summary = _diff_summary(f"canonical/{src_name}", dest_rel, src_bytes, dst_bytes)
            problems.append(
                f"{dest_rel} drifted from {src_path} "
                f"(sha256 actual={dst_sha} expected={src_sha}; {summary})"
            )
    return problems


def vendor(root, source=None):
    """Copy the canonical merge gate, and the hooks when the repository tracks them, into its worktree."""
    root_path, source_dir, error = _vendor_paths(root, source)
    if error:
        return [error]
    copies = [(source_dir / name, dest) for name, dest in MERGE_GATE_FILES] + tracked_hooks(root_path, source_dir)
    missing = [f"missing canonical file {path.name} in {path.parent}" for path, _ in copies if not path.is_file()]
    if missing:
        return missing
    # Validate the entire destination set before copying the first file.
    dest_errors = [error for _, dest in copies if (error := _validate_regular_destination(root_path, dest))]
    if dest_errors:
        return dest_errors
    for path, dest_rel in copies:
        dest = root_path / dest_rel
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, dest)
        dest.chmod(0o755 if path.name in HOOK_FILES else 0o644)
    return []


def _enable_hooks(root, worktrees, target):
    result = git("-C", root, "config", "core.hooksPath", str(target))
    if result.returncode != 0:
        return [f"git config failed: {result.stderr.strip()}"]
    for worktree in worktrees:
        if not Path(worktree).is_dir():
            continue
        _, matches = _hook_path(worktree, target)
        if matches:
            continue
        worktree_set = git("-C", worktree, "config", "--worktree",
                           "core.hooksPath", str(target))
        configured, matches = _hook_path(worktree, target)
        if worktree_set.returncode != 0 or not matches:
            return [f"core.hooksPath for {worktree} is overridden by worktree or "
                    f"environment config: {configured or 'unset'}"]
    return []


def _copy_hooks(files, source, target):
    target.mkdir(parents=True, exist_ok=True)
    for path in files:
        shutil.copyfile(path, target / path.name)
        if path.name in HOOK_FILES:
            (target / path.name).chmod(0o755)
    policy = source / "governance.json"
    (target / "governance.json").write_text(policy.read_text() if policy.is_file() else "{}\n")


def _write_shims(sources, target):
    for name, inherited in sorted(sources.items()):
        shim = target / name
        error = _validate_regular_destination(target, name)
        if error:
            return [error]
        content = f"#!/bin/sh\nexec {shlex.quote(str(inherited))} \"$@\"\n"
        if not shim.exists() or shim.read_text() != content:
            shim.write_text(content)
            shim.chmod(0o755)
    return []


def install(root, source=None, include_merge_gate=False):
    root = repository_root(root)
    source = Path(source) if source else Path(root) / ".githooks"
    files = hook_sources(source)
    gate_files = [source / name for name, _ in MERGE_GATE_FILES] if include_merge_gate else []
    required = files + gate_files
    missing = _missing_files(required)
    if missing:
        return missing
    target = _common_git_dir(root) / "governance"
    if target.is_symlink() or (target.exists() and not target.is_dir()):
        return [f"{target} is not a regular directory"]
    for path in required:
        error = _validate_regular_destination(target, path.name)
        if error:
            return [error]
    layout = repository_layout(root)
    worktrees = _hook_worktrees(root, layout)
    sources, conflicts = inherited_hooks(worktrees, target, layout, HOOK_FILES)
    if conflicts:
        return conflicts
    _copy_hooks(files, source, target)
    problems = _write_shims(sources, target) or _enable_hooks(root, worktrees, target)
    if problems:
        return problems
    for path in gate_files:
        shutil.copyfile(path, target / path.name)
    return []


def repository_root(path):
    result = git("-C", path, "rev-parse", "--show-toplevel")
    return result.stdout.strip() if result.returncode == 0 else path

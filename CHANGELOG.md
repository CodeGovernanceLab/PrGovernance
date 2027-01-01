# Changelog

## v3.15.0

- New check for copied code: a pull request that adds 10 or more lines which already stand
  elsewhere in the repository gets a warning with both places. Moved code does not count.
- New check for silenced errors: a new handler that catches everything and says nothing gets
  a warning. A comment inside the handler that gives the reason is enough.
- `mode: scan` now also runs the structural checks on pull requests, so a repository gets
  them with the version update, inside its required `Gitleaks` job. `ratchet: "false"` turns them off.
- `mode: ratchet` also runs the documentation check, and all checks run even when one fails.
- The documentation check blocks a pull request that removes a file which a document still names,
  and limits `AGENTS.md` by characters as well as by lines.
- `governance.py` is split: the checks stay, installing, copying and comparing moved to
  `hook_install.py`. The commands and results are the same. Private repositories that keep
  a copy of the hooks refuse files over 600 lines, and the old file had 796.

## v3.14.0

- The Git hooks run the leak guard of the machine when it is installed (AgentOps
  `guards/`), so that every coding tool is checked, not only those with hooks of their own.
- `governance.py vendor` also updates the hooks of a repository that tracks them. Nine
  private repositories still had the hooks of November, because it copied only the merge gate.
- When a comment, label or review arrives while the gate runs, the gate reads the
  evidence again, up to three times. Before, it set all three checks to `error` until the
  next run, and an approval given in those seconds was refused.
- `repo_config_audit.py` says when it cannot read the variables of a repository instead
  of calling them missing, checks only the variables that the governance workflows use,
  and no longer warns about check rules without an exception: nobody may skip them.
- `merge_gate.py` and `governance.py` are about 270 lines shorter with the same decisions.
  The audit of direct pushes no longer stops at a commit with an empty message.

## v3.13.0

- The shared Gitleaks rules find Interactive Brokers account numbers. New commits and
  published files with one are blocked. The scan of the complete history only counts
  them, because an old commit cannot be corrected without rewriting it.
- `org_audit.py` and `repo_config_audit.py` read private repositories by default and
  report an owner whose repositories cannot be listed instead of skipping it. In GitHub
  Actions, private repositories appear only as a number. `--catalog` takes the list of
  `agentops-builder catalog`, `--check-archived` reports secrets left in archived
  repositories, and `--public-only` replaces `--include-private`.
- The retired repositories `Pigbibi/TelecomMonthlyClaim`, `HkEquityStrategies` and
  `HkEquitySnapshotPipelines` are no longer in the managed lists.
- A pull request that adds an empty file is judged like any other. Before, it stopped
  with `DIFF_EVIDENCE_INVALID`, because GitHub sends no diff for such a file.
- `local/merge_gate.py` uses the same rule for a moved base branch as the shared action:
  a pull request has to be updated only when the base changed its files, a build
  manifest or the gate itself. Before, every commit on the base branch blocked it.

## v3.12.0

- Changes to workflows and `.github/governance/` no longer always need the Owner where
  the Coordinator identity is configured: the Coordinator judges what the change does,
  and only its own `agent-approved` counts. A file named by itself in
  `owner_approval_paths` still needs `owner-approved`.
- The file size and complexity ratchets compare a renamed file with the file it came
  from. A move is no longer reported as a new large file; growth still is.
- All policy tiers (`governance`, `strict`, `standard`, `relaxed`) now set
  `ai_review: "advisory"`, and `local/merge_gate.py` accepts
  `"ai_review": "advisory"` in `governance/policy.json` while keeping existing
  `codex_required` / `ai_review_providers` defaults when omitted.
- Listed private repository `Pigbibi/TelecomMonthlyClaim` in `updated_by_hand`
  so the weekly release train defers it on HTTP 404 instead of failing.
- Registered `shared_module_paths` in `gate.cjs` and `policy.schema.json`, and
  aligned the `autoland` schema block with current Autoland settings.
- Added `PigbibiGovOps` to `org_audit.py` default owners and added
  `RISK_GATE_OWNER_ID`, `RISK_GATE_COORDINATOR`, and `RISK_GATE_COORDINATOR_ID`
  to `repo_config_audit.py` default required governance variables.

## v3.11.0

- The `governance` tier uses `ai_review: "advisory"` and no longer blocks on
  open review threads.
- In this repository only the gate, the policy files, the workflows and the approval
  scripts need `owner-approved`. Other `scripts/` merge once the checks pass.
- A change that only moves workflow actions to new commit SHAs no longer needs the
  Owner where the Coordinator identity is configured. It stays R2 and needs the
  Coordinator's `agent-approved`.

## v3.10.0

- `ai_review: "block-severe"` passes without a receipt but blocks on severe
  unresolved findings (#130). The five governance repositories use it with P1.
- `agent-approved` can be bound to the Coordinator identity (#130). The release
  train adds the two workflow variables that consumers need.
- Verified Dependabot pull requests that only move actions to new full commit SHAs
  need no pull request template (#132).
- The release train reports unreadable policies and pull request lists as failures
  (#133), and a tier sync can no longer switch an approval rule off.

## v3.8.0 and v3.9.0

- See the GitHub releases.

## v3.7.0

- `owner-approved` carry-forward is now decided by the PR's own diff. A
  head-bound approval carries across verified base merges only when
  `merge-base(base, head)..head` is byte-identical for the approved and the new
  head (blob ids, hunk start lines and hunk function context excluded). It
  replaces the changed-file blob fingerprint. Conflict-resolution edits, new
  commits and unfetchable approved heads never carry. The carry is named in the
  gate status (old head, new head, patch-id); labels and events are untouched.
  `local/merge_gate.py` is unchanged and still requires a head-bound label.
- The shared action defaults to advisory AI review, including for existing
  policies that omit `ai_review`. Set `"ai_review": "required"` to retain
  v3.6.0 receipt, severity and thread enforcement.
- Keep the `ai-review` status required in branch protection. In advisory mode
  it reports missing or expired evidence, or the finding count and highest
  severity. Risk tiers, label binding and Owner approval rules are unchanged.

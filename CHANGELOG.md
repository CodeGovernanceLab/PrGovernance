# Changelog

## Unreleased

- The governance tier uses `ai_review: "advisory"` and no longer blocks on open
  review threads: findings are advice in every repository.
- In this repository only the gate, the policy files, the workflows and the approval
  scripts need `owner-approved`. Other `scripts/` merge once the checks pass.

## v3.10.0 (unreleased)

- `ai_review: "block-severe"` passes without a receipt but blocks on severe
  unresolved findings (#130). The five governance repositories use it with P1.
- `agent-approved` can be bound to the Coordinator identity (#130). The release
  train adds the two workflow variables that consumers need.
- Verified Dependabot pull requests that only move actions to new full commit SHAs
  need no pull request template (#132).
- The release train reports unreadable policies and pull request lists as failures
  (#133), and a tier sync can no longer switch an approval rule off.
- A change that only moves workflow actions to new commit SHAs no longer needs the
  Owner where the Coordinator identity is configured. It stays R2 and needs the
  Coordinator's `agent-approved`.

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

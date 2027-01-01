# Organization PR governance

One composite action and its caller workflow templates shared by governed public
repositories across the organizations. AI review defaults to `advisory`
(`policy.default.json`): findings and missing receipts are reported on
`ai-review` without blocking merges unless a repository explicitly sets
`"ai_review": "block-severe"` or `"ai_review": "required"`. No workflow
identifies or depends on the agent that wrote a pull request.

## What is enforced

A pull request may merge when all of these hold:

- `pr-template` — the body fills the AI assistance, what changed and how
  verified sections. Verified `dependabot[bot]` pull requests that modify only
  dependency manifests, lockfiles or full-SHA action pins (including when updated via verified
  `web-flow` base-branch merge commits) are exempt from the template body
  requirement.
- `ai-review` reports feedback from configured reviewers. Default `ai_review` is
  `advisory` (never blocks). Set `"ai_review": "block-severe"` to pass when no
  receipt exists while blocking on severe unresolved findings, or `"required"`
  to enforce receipts, severity thresholds, and unresolved threads. Supported
  markers: `ai-review-receipt:v1`, `codex-review-receipt:v1`,
  `codex-review-state:v1`.
- `risk-gate` checks template completion, relevant base freshness, path risk,
  and head-bound clearing labels (`owner-approved` or `agent-approved`) per
  policy.
- `Gitleaks` — no credential in the commits the pull request adds.
- Repository-specific checks (`test`, `Documentation check`, `Repository
  hygiene`, `Commit message convention`, …) stay in each repository.

Branch protection, not this action, is the merge constraint. The action only
publishes evidence; it cannot merge, label, or write repository contents.

The gate applies to repositories that build, deploy or run code. A repository
that only publishes a static site through a `pages` workflow keeps that
deployment workflow and is exempt from the gate.

## Secret and variable naming (advisory)

The reusable hygiene workflow warns when a pull request adds a new
`secrets.X` or `vars.X` reference that breaks this standard. Existing names are
grandfathered.

The step only emits annotations and a step summary and never fails the check.
Disable it with `run_secret_name_check: false`.

- `UPPER_SNAKE_CASE` only.
- GCP OIDC: `<PURPOSE>_WIF_PROVIDER`, `<PURPOSE>_SERVICE_ACCOUNT`,
  `<PURPOSE>_PROJECT_ID`; deploy identities use `DEPLOY_*`. New
  `*_WORKLOAD_IDENTITY_PROVIDER`, `*_WORKLOAD_IDENTITY_SERVICE_ACCOUNT` and
  `*_GCP_WIF_PROVIDER` names are flagged.
- Cloudflare: `CLOUDFLARE_*` (not `CF_*`).
- Telegram: `[<PURPOSE>_]TELEGRAM_BOT_TOKEN` and `[<PURPOSE>_]TELEGRAM_CHAT_ID`
  (not `TG_*` or `TELEGRAM_TOKEN`).
- GitHub App: `<PURPOSE>_APP_ID`, `<PURPOSE>_APP_PRIVATE_KEY` (not
  `*_GITHUB_APP_*`).
- AI keys: `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENAI_API_KEY` (not aliases
  such as `CLAUDE_KEY` or `GPT_TOKEN`).

Script: `pr-governance/scripts/workflow_name_ratchet.py`. It is advisory while
the rules are new; make it blocking once the warnings are clean.

## Risk tiers

| Tier | Typical paths | Requirement |
| --- | --- | --- |
| R0 | prose, docs | template |
| R1 | ordinary source | template |
| R2 | auth, secrets, deploy, runtime, strategy, config, manifests | template and head-bound clearance per policy |

The tiers come from the engine's path rules plus the repository's `r2_paths`.
`r0_paths` can only lower a path that has no sensitive token.

A verified Dependabot update is not hand-edited configuration, so two narrow
exemptions keep routine maintenance moving. An update confined to the manifests
the repository lists in `.github/scripts/dependabot-policy.json` under `files`
is R1. A verified repin in a workflow that is unprivileged at the PR head is R1 as
well, without listing it: explicit top-level `permissions` with no write scope, no
`secrets` context except `secrets.GITHUB_TOKEN`, no environment, OIDC,
`pull_request_target`, `workflow_run` or self-hosted runner, and every remote `uses:` pinned. This is
judged on every evaluation, so a workflow that gains a secret loses the exemption.

A repin of `CodeGovernanceLab/PrGovernance` itself is R1 in any workflow: the gate cannot
be upgraded through a label the gated version refuses to grant. Everything else
a dependency bot touches keeps its normal tier.

### Clearing labels, `owner_approval_paths`, and Autoland

R0 and R1 pull requests do not require a clearing label. R2 pull requests require
a head-bound clearing label (`owner-approved` or `agent-approved`) unless
`require_clearing_label_on_r2` is `false`.

- **`owner-approved`** (owner only; agents must never add or remove it) clears
  any R2 pull request. A head-bound `owner-approved` label also carries forward
  across up to 10 verified bot or `web-flow` base-branch merges only when the
  PR's own diff (`merge-base(base, head)..head`) is byte-identical for the
  approved head and the new head, and no force-push or base-ref change occurred
  after labeling (`scripts/carry_forward.cjs`). The diff id drops only blob ids
  of text files, hunk start lines and hunk function context; any other
  difference, such as a conflict-resolution edit, whitespace or a new commit,
  voids the carry. An unfetchable approved head never carries. The gate status
  names the carry: `cleared by owner-approved (carried <old>-><new>, patch-id <id>)`.
- **`agent-approved`** (Coordinator Autoland after CI passes; when
  `RISK_GATE_COORDINATOR_ID`/`RISK_GATE_COORDINATOR` or `policy.coordinator` is
  set, only that actor ID is accepted) clears non-redline R2 pull requests.
- **`require_owner_approval_on_r2` + `owner_approval_paths`**:
  - When `require_owner_approval_on_r2` is `true` and `owner_approval_paths` is
    configured (an array of narrow trust-root paths), **only** changes touching
    `owner_approval_paths` or mandatory core redlines require `owner-approved`:
    `.github/workflows/`, `.github/governance/`, `pr-governance/`, `governance/`,
    `CODEOWNERS`, non-example `.env*`, secret/IaC files (`.tf`, `.tfvars`,
    `.pem`, `.key`, `.p12`, `.pfx`), or added test-skip directives in test files.
    Exception: when the Coordinator identity is configured, changes below
    `.github/workflows/` and `.github/governance/` clear with its `agent-approved`. The
    Coordinator judges the effect and gives that label only to a change without new
    access, a deployment or a looser rule; anything else goes to the Owner. A file that
    `owner_approval_paths` names by itself always needs the Owner.
  - All other R2 changes — including ordinary business code and funds-path code
    outside `owner_approval_paths` — clear with `agent-approved` after CI passes
    and do not require Owner approval at the risk gate.
  - When `require_owner_approval_on_r2` is `true` without `owner_approval_paths`,
    every R2 pull request requires `owner-approved`.
- **Autoland interaction**: Coordinator Autoland evaluates open pull requests
  immediately when the webhook router dispatches PR, review-comment, or CI
  events (with a periodic router-cron reconcile fallback). After CI is green on a
  compliant non-redline R2 PR, Autoland adds `agent-approved` and merges; PRs
  hitting owner redlines or RED-tier rules escalate to the Owner instead.

## AI review

With `ai_review` omitted or set to `advisory` (default), `ai-review` always
succeeds — even with `P0` findings, open reviewer threads, or no receipt — and
never blocks merges or triggers fix loops. It reports `no receipt (advisory)`
until a configured reviewer supplies a complete, current, unexpired receipt, and
otherwise reports the finding count and highest severity (or `0 findings (advisory)`).

For each reviewer the newest marker counts. The status sums unresolved findings and shows the highest known severity across
usable receipts. A positive flag without a count or list counts as one.

Human review threads remain outside this evaluator. Unresolved reviewer threads
block only in `"ai_review": "required"` mode when `block_unresolved_threads` is
not `false`; repositories managed by Autoland disable GitHub's conversation
resolution branch rule because review tracking uses head-bound receipts.

Template, base freshness, CI, secret scanning, path classification, and
clearing-label rules apply across `advisory`, `block-severe`, and `required`.

### Optional review-request nudge (`mode: nudge`)

Repositories that rely on automatic GitHub App reviews (such as the Codex
connector) do not need `templates/review-nudge.yml`, and `scripts/init_repo.py`
no longer scaffolds it. If a repository explicitly installs `review-nudge.yml`,
`scripts/nudge.cjs` routes optional review requests using `CLAUDE_REVIEW_ENABLED`
(default off; `CODEX_REVIEW_ENABLED` is ignored). When Claude is off or reports
a quota limit on the current head, `nudge.cjs` posts
`GOVERNANCE_API_REVIEW_MENTION` once so the DeepSeek reviewer starts. Cursor
(retired) and Bugbot are never requested.

### Required review

Set `"ai_review": "required"` in the default branch policy to enforce a
current, complete receipt at every tier. Verified non-R2 patch/minor
Dependabot updates retain their existing exemption. The following severity
and thread rules apply only in this mode.

A reviewer finding blocks only when it is at least as severe as
`blocking_severity` (default `P2`). Milder findings are published as advisory:
the gate passes and the status says `advisory findings (P3)`.

`blocking_severity_by_tier` overrides that threshold per tier; a tier without
an entry keeps `blocking_severity`. A policy without the field gets the
organization default: R0 and R1 block only on `P1` and above (or the
repository's own value when it is already more lenient), and R2 keeps
`blocking_severity`. A medium finding on ordinary code is therefore advisory.
A repository that wants R0/R1 stricter than `P1` must set
`blocking_severity_by_tier`; a stricter `blocking_severity` alone is relaxed
to `P1` there.

The owner's `owner-approved` label on the evaluated head, applied after a
receipt was posted, accepts that receipt's findings milder than `P1` at any
tier. A label that predates the receipt, or a receipt edited later, accepts
nothing. This is the dispute path: the author answers a finding with
evidence, and the owner decides. The owner cannot accept a finding the
threshold still blocks at `P1` or above, and `agent-approved` accepts nothing
(in `required` mode, `agent-approved` is not a substitute for a reviewer
receipt).

Severity comes from `max_severity` or `findings[].severity` in the marker, or
from the badges and headings a reviewer writes. A finding whose severity cannot
be read still blocks.

`block_unresolved_threads` (default `true`) decides whether an unresolved review
thread blocks. A repository that records findings in the receipt can set it to
`false` so one stale thread cannot park every later change.

## Files

Everything below lives under `pr-governance/` so it can share a repository with
organization community-health files.

| Path | Purpose |
| --- | --- |
| `action.yml` | `mode: gate`, `nudge`, `scan` or `ratchet` |
| `scripts/gate.cjs` | classification, evidence and verdict |
| `scripts/carry_forward.cjs` | same-diff carry-forward for `owner-approved` |
| `scripts/runner.cjs` | collection, status publication, label recording |
| `scripts/snapshot.cjs` | compares two reads of the evidence and reads again until they agree |
| `scripts/main.cjs` | trusted policy loading and mode dispatch |
| `scripts/nudge.cjs` | optional review request comment per head |
| `scripts/secret_scan.py` | range, history baseline and artifact scans |
| `scripts/file_size_ratchet.py` | file-size ratchet for `mode: ratchet` and reusable hygiene |
| `scripts/complexity_ratchet.py` | Python McCabe complexity and function-length ratchet |
| `scripts/test_integrity_ratchet.py` | blocks newly added unreasoned test skips and bare suppressions |
| `scripts/docs_quality_ratchet.py` | blocks newly added doc anti-patterns (host paths, diary headings, audit tags, filler, line-count growth, docs naming a removed file, `AGENTS.md` over 8,000 characters; optional `--language en`) |
| `scripts/copy_ratchet.py` | names newly added code (10 or more equal lines) that stands elsewhere in the repository; a warning by default |
| `scripts/silent_error_ratchet.py` | names new handlers that catch every error and say nothing; a comment in the handler keeps it; a warning by default |
| `scripts/workflow_name_ratchet.py` | advisory workflow `secrets.*` / `vars.*` naming check |
| `scripts/install-gitleaks.sh` | checksum-verified Gitleaks 8.30.1 |
| `.gitleaks.toml` | organization rules and narrow synthetic allowlists |
| `policy.schema.json` | `pr-governance/v3` schema |
| `policy.default.json` | starting policy |
| `templates/` | caller workflows to copy into a repository |

## Structural checks

`mode: scan` runs them too on every pull request, unless a workflow of the repository has
`mode: ratchet` or the reusable hygiene workflow. Use the separate step only for other
limits, or where the secret scan does not use this action. `ratchet: "false"` turns them off.

Put the step into a job that is a required check, usually `Repository hygiene`. A job of its
own blocks nothing until the rule set names it. The checkout needs the complete history.

```yaml
- uses: actions/checkout@<sha>
  with:
    fetch-depth: 0
    persist-credentials: false
- name: Structural checks
  if: github.event_name == 'pull_request'
  uses: CodeGovernanceLab/PrGovernance/pr-governance@<sha>
  with:
    mode: ratchet
```

Only what a pull request makes worse is reported; old code stays as it is. Copies and
silent errors warn first. Set `copies-report-only: "false"` to make them block.

## Wiring a repository

1. Copy `.github/governance/policy.json` from `policy.default.json` and set
   repository-specific `r2_paths`. The shipped default carries no reviewer, so
   set `reviewer` here or configure it through protected variables. Leave
   `owner` out: account identities belong in protected configuration, so the
   action reads `RISK_GATE_OWNER_ID` and `RISK_GATE_OWNER` from repository or
   organization variables and replaces `owner` when they are set. The reviewer
   has the same three accepted sources; see [Reviewer configuration](#reviewer-configuration).
2. Copy `templates/risk-gate.yml`, `templates/gitleaks.yml` and
   `templates/weekly-secret-scan.yml` into `.github/workflows/`, replacing
   `__GOVERNANCE_REPO__` with `CodeGovernanceLab/PrGovernance` and
   `__GOVERNANCE_SHA__` with the full 40-character commit SHA from
   `CodeGovernanceLab/PrGovernance` `main`. `scripts/init_repo.py` no longer
   scaffolds a review-request workflow. `templates/review-nudge.yml` remains
   available for a repository that still wants the scheduled request; if it is
   copied, keep its `pull-requests: write` and `issues: write` permissions,
   because posting the review request comment on a pull request needs both.
   Copy `templates/pr-review-signal.yml` unchanged as well: review events on
   fork and Dependabot pull requests get a read-only token, so the gate is
   started by that workflow's completion instead.
3. Add the required contexts to branch protection on the default branch:
   `pr-template`, `ai-review`, `risk-gate`, `Gitleaks`, and the repository's
   own checks. Keep `strict` (require branches to be up to date) and
   `enforce_admins` on.
4. Add the `SECRET_SCAN_BASELINE_B64` secret before enabling the weekly scan.
   The scan refuses to run without it.

The owner identity comes from the `RISK_GATE_OWNER_ID` and `RISK_GATE_OWNER`
variables. A policy that still carries `owner` keeps working until the
variables are set, but no account identity is required in the file.

## Reviewer configuration

The gate accepts the reviewer identity from exactly three sources:

1. `GOVERNANCE_REVIEWERS_JSON` — the full ordered reviewer chain as JSON (see
   `reviewers.example.json`). This is the highest-precedence source.
2. The legacy `GOVERNANCE_REVIEWER_APP_ID`, `GOVERNANCE_REVIEWER_USER_ID` and
   `GOVERNANCE_REVIEWER_LOGIN` variables, with the optional
   `GOVERNANCE_REVIEWER_PROVIDER` (default `opencode`). Downstream
   `risk-gate.yml` workflows populate these from the
   `RISK_GATE_REVIEWER_APP_ID`, `RISK_GATE_REVIEWER_USER_ID` and
   `RISK_GATE_REVIEWER_LOGIN` repository or organization variables, so that
   configuration remains valid and unchanged.
3. Repository policy `reviewer` or `reviewers` in
   `.github/governance/policy.json`, read from the default branch head. This is
   the only source that is committed to the repository.

(`cursor` remains in the schema `provider` enum only for legacy backwards
compatibility; Cursor is retired and is not an active reviewer.)

An explicit environment configuration (source 1 or 2) overrides the policy. A
legacy set that names only some of the three variables fails closed rather than
falling back to a committed identity. When no source configures a reviewer, the
gate fails closed with an error that names all three accepted inputs, for
example:

```
Reviewer configuration is required: provide GOVERNANCE_REVIEWERS_JSON,
repository policy reviewer/reviewers, or the GOVERNANCE_REVIEWER_APP_ID,
GOVERNANCE_REVIEWER_USER_ID and GOVERNANCE_REVIEWER_LOGIN variables
```

The scheduled review request (`nudge.cjs`) resolves the reviewer through the
same sources, so it asks for the identity the gate will accept and reads the
repository policy from the default branch, never from the pull request head.

## Trust model

- Workflows never check out or execute pull request code.
- The action is pinned to a full commit SHA of `CodeGovernanceLab/PrGovernance`, not
  selected by the pull request under review. Update downstream SHA pins after
  changes merge to `main`.
- The policy is read from the default branch head, so a pull request cannot
  change the rules that judge it.
- Reviewer evidence is a marker comment written by the configured reviewer
  identity. Screenshots, prose and labels are not evidence.
- A label only counts for the head the `labeled` event named (except verified
  same-diff carry-forward for `owner-approved` when the PR's own diff is
  byte-identical across a verified base merge; see `scripts/carry_forward.cjs`).
  Revoking and re-adding a label does not replay an older record.
- Base-branch commits mark an open PR `base-outdated` only when the drift is
  relevant (overlapping PR files, build manifests, `shared_module_paths`, or
  `governance/merge_gate.py`); unrelated commits on the base branch preserve the
  existing evaluation (`scripts/gate.cjs` `isBaseDriftRelevant`).
- Status writes stop before GitHub's 1000-per-context limit; the last slot is
  reserved for a blocking state, so a head that runs out of slots stays blocked
  instead of silently passing.

## Incomplete diff evidence

GitHub's files endpoint can omit or truncate patches for large text files. The
collector recovers those patches from the diff media type of an immutable
`base...head` comparison. It matches each file header and verifies the exact
addition and deletion counts before evaluating, then repeats collection for
the normal evidence readback. No pull request code is checked out or executed.

Binary file deletions (`verifiedBinaryDeletion`) and binary file additions or
modifications (`verifiedBinaryChange`, regular file modes `100644`/`100755`) are
accepted when the immutable comparison header, Git index line, and base/head Git
binary blob OIDs all agree. Other binary changes, unreadable responses,
unrecognised quoted paths, inconsistent counts and diffs over 16 MiB block
evaluation.

Evaluation errors publish a fixed reason code in all three required statuses,
a warning and the job summary. Arbitrary exception text and API response bodies
are never included. A rerun cannot repair missing evidence or change a pinned
action: the consumer must first adopt the reviewed fixed action revision.

## Modes

`policy.json` `mode` controls the outcome:

- `enforce` (default) — publish commit statuses (`pr-template`, `ai-review`,
  `risk-gate`) for every open pull request so branch protection enforces blocked
  PRs; fail the workflow run itself only on evaluation errors (leaving normal
  blocked verdicts and clean `schedule` / base-`push` sweeps green).
- `report-only` — publish advisory statuses, warn instead of failing. Use for
  the first week of a migration.
- `local` — publish nothing. Used by the private-repository track, where branch
  protection is unavailable.

## Changing the shared action

Open a pull request against `main` in `CodeGovernanceLab/PrGovernance`. All CI tests must
pass before merging. Merging updates the canonical action; downstream
repositories adopt changes explicitly by bumping their pinned SHA.

## Private repositories

GitHub Free does not provide branch protection or secret scanning for private
repositories, and hosted Actions may be billing-blocked. Private repositories
use the local enforcement track instead: Git hooks that reject staged
credentials, unconventional commit headers, direct pushes to a protected branch,
and non-fast-forward pushes, plus an audit over the tracked tree.

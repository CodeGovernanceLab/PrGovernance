# PrGovernance

Canonical pull request and repository governance shared across `CodeGovernanceLab`,
`Pigbibi`, `PigbibiGovOps`, `GdeiAssistant`, and `QuantStrategyLab`. It publishes verifiable check
statuses; branch protection, not this repository, enforces merges.

## Layout

| Path | Purpose |
| --- | --- |
| `pr-governance/` | Canonical GitHub Action, policy schema, and caller templates. |
| `pr-governance/actions/` | Reusable composite actions such as `scan-before-publish`. |
| `pr-governance/templates/` | Caller workflows consumed via `CodeGovernanceLab/PrGovernance/pr-governance@<sha>`. |
| `local/` | Git hooks, private-repo merge gate, and `check_hygiene.py`. |
| `.github/workflows/` | Action checks, reusable `gitleaks.yml`, and repository hygiene checks. |

## Two tracks

Public repositories consume the canonical GitHub Action to publish `pr-template`,
`ai-review`, `risk-gate`, and `Gitleaks` statuses bound to the current pull
request head SHA.

Private repositories without protected branches run `local/` Git hooks and
`merge_gate.py` locally under their own policy.

## Consuming the canonical action

Pin downstream caller workflows across `CodeGovernanceLab`, `Pigbibi`,
`PigbibiGovOps`, `GdeiAssistant`, and `QuantStrategyLab` to a reviewed commit SHA of
`CodeGovernanceLab/PrGovernance`:

```yaml
uses: CodeGovernanceLab/PrGovernance/pr-governance@<40-char-sha>
```

The action always reads `.github/governance/policy.json` from the repository's
default branch so pull requests cannot weaken their own gate.

A private repository installs hooks from a clean checkout:

```sh
git clone https://github.com/CodeGovernanceLab/PrGovernance
python3 PrGovernance/local/governance.py install --root <repository> \
  --source PrGovernance/local
```

## Pin required checks

Pin checks so only the intended app can satisfy each requirement. The Owner
should first preview one repository with an authenticated `gh` session.

```sh
python3 scripts/pin_ruleset_checks.py --repo '<owner>/<repo>'
```

The script checks the head of the latest PR merged into the default branch for
evidence of the publishing app (GitHub Actions, `15368`, by default). Use
`--require <context>` to add a missing check. Review the changes and skips, then
repeat with `--apply` on that repository. Confirm a PR can still merge before
applying changes elsewhere.

## Boundaries

The action never checks out pull request code, pushes commits, modifies labels,
or merges pull requests. AI review is `advisory` by default: findings and
missing receipts never block merges unless a repository explicitly sets
`"ai_review": "block-severe"` (blocks only severe unresolved findings) or
`"ai_review": "required"`. Screenshots and prose claims never count as receipts.

When `require_owner_approval_on_r2` is paired with `owner_approval_paths`, only
trust-root and mandatory redline paths require `owner-approved`. Other R2
changes (including ordinary business and funds-path code outside those paths)
clear with `agent-approved` after CI passes.

See [pr-governance/README.md](pr-governance/README.md) for risk tiers and
[local/README.md](local/README.md) for local hook enforcement.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

## License

Licensed under the [MIT License](LICENSE).

# PrGovernance AGENTS.md

## What this repository is

Shared PR governance, secret scanning, workflow linting, file-size and complexity ratchets, and secret-naming advisory controls for repositories across organizations.

## Stack

- Node.js governance evaluator and label/review evidence verifier (`pr-governance/`)
- Python local hook runner, secret scanner wrapper, and file-size ratchet (`local/`, `pr-governance/scripts/`)
- GitHub Actions reusable workflows (`.github/workflows/`)

## Layout

- `pr-governance/` — Composite action, policy schema, scripts, and workflow templates
- `local/` — Local git hook runner and hygiene checker
- `.github/workflows/` — CI tests, drift audit, and reusable hygiene/ratchet workflow

## Local checks

```bash
node --test pr-governance/scripts/test-*.cjs
node --test scripts/test-*.cjs
PYTHONPATH=pr-governance/scripts python3 -m unittest discover -s pr-governance/scripts -p 'test_*.py' -v
python3 -m unittest discover -s local -p 'test_*.py' -v
PYTHONPATH=. python3 -m unittest discover -s scripts -p 'test_*.py' -v
python3 local/check_hygiene.py
actionlint .github/workflows/*.yml
```

## Do not

- Do not omit `contents: read` on any job that invokes a remote GitHub Action.
- Do not pin third-party actions to mutable tags; use full commit SHAs.

<!-- content-boundary:begin -->
- Public repository: NEVER commit real account IDs, tokens, emails, personal info, or internal URLs.
- Use placeholder names and synthetic fixtures in all tests and templates.
<!-- content-boundary:end -->

## Commits and pull requests

- Use imperative Conventional Commits (`feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`) within 72 characters.
- Preserve all required checks (`test`, `Repository hygiene`, `Gitleaks`, `Evaluate PR governance`).

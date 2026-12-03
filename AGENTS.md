# PrGovernance

Shared PR governance, secret scanning, workflow linting, and file-size ratchet controls for repositories across organizations.

## Rules
- Public repository: NEVER commit real account IDs, tokens, emails, or internal URLs.
- Keep `pr-governance/templates/risk-gate.yml` least-privilege; every job that invokes a remote action MUST include `contents: read`.
- Pin all third-party GitHub Actions to full commit SHAs.

## Verification
- `node --test pr-governance/scripts/test-*.cjs`
- `PYTHONPATH=pr-governance/scripts python3 -m unittest discover -s pr-governance/scripts -p 'test_*.py' -v`
- `actionlint .github/workflows/*.yml`

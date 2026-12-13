# Changelog

## v3.7.0 (unreleased)

- The shared action defaults to advisory AI review, including for existing
  policies that omit `ai_review`. Set `"ai_review": "required"` to retain
  v3.6.0 receipt, severity and thread enforcement.
- Keep the `ai-review` status required in branch protection. In advisory mode
  it reports missing or expired evidence, or the finding count and highest
  severity. Risk tiers, label binding and Owner approval rules are unchanged.

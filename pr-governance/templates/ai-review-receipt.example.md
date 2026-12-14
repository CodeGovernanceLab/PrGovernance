# ai-review-receipt:v1 (fallback adapter)

When a provider does not emit native markers, a trusted bot may post:

```html
<!-- ai-review-receipt:v1 {"review":{"provider":"deepseek","commit_sha":"<40-char-head>","coverage":"complete","unresolved_findings":false,"status":"completed"}} -->

## AI review summary
Brief human-readable summary here.
```

Rules match `codex-review-receipt:v1`: exact head, completed coverage, and a comment author matching a configured reviewer identity. In the default `advisory` mode findings are reported without blocking; in `"ai_review": "required"` mode unresolved findings at or above the blocking severity threshold block the gate.

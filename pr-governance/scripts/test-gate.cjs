'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const gate = require('./gate.cjs');
const {
  fixture, receiptMarker, stateMarker, thread, labelEvent, clearRecord, rawComment,
  HEAD, BASE, POLICY_SHA, NOW, COMPLETE_TEMPLATE,
} = require('./fixtures.cjs');

const evaluate = f => gate.evaluate(f.snapshot, f.policy, POLICY_SHA, NOW);

test('sha256 matches node:crypto for ascii, unicode and empty input', () => {
  for (const text of ['', 'abc', 'hello world', '中文 🇨🇳 测试', 'x'.repeat(4096), '\u0000\u00ff']) {
    assert.equal(gate.sha256Hex(text), createHash('sha256').update(text, 'utf8').digest('hex'));
  }
});

test('digest is stable under key order and exposes no undefined leaves', () => {
  assert.equal(gate.digest({ b: 1, a: [2, { d: 3, c: 4 }] }), gate.digest({ a: [2, { c: 4, d: 3 }], b: 1 }));
  assert.match(gate.digest({ omitted: undefined }), /^[a-f0-9]{64}$/);
  assert.equal(gate.canonical({ z: 1, y: 'two' }), '{"y":"two","z":1}');
});

test('the shipped default policy validates once a reviewer is configured', () => {
  const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'policy.default.json'), 'utf8'));
  assert.equal(shipped.version, 'pr-governance/v3');
  assert.equal(shipped.ai_review, 'advisory');
  assert.equal(shipped.mode, 'enforce');
  assert.equal(shipped.reviewer, undefined);
  assert.equal(shipped.reviewers, undefined);
  assert.deepEqual(shipped.review_routing.dispatch_mentions, ['@claude review']);
  const reviewer = { provider: 'claude', app_id: 2, user_id: 202, login: 'reviewer[bot]' };
  const configured = { ...shipped, reviewer };
  assert.deepEqual(gate.validatePolicy(configured), configured);
});

test('a policy without reviewer or reviewers fails closed and names the variable', () => {
  const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'policy.default.json'), 'utf8'));
  assert.throws(() => gate.validatePolicy(shipped), /GOVERNANCE_REVIEWERS_JSON/);
  assert.throws(() => gate.validatePolicy({ ...shipped, reviewers: [] }), /GOVERNANCE_REVIEWERS_JSON/);
});

test('the owner is optional and resolved from protected variables', () => {
  const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'policy.default.json'), 'utf8'));
  assert.equal(shipped.owner, undefined);
  const reviewer = { provider: 'claude', app_id: 2, user_id: 202, login: 'reviewer[bot]' };
  const withOwner = { ...shipped, reviewer, owner: { user_id: 101, login: 'synthetic-owner' } };
  assert.deepEqual(gate.validatePolicy(withOwner), withOwner);
});

test('the schema file lists exactly the fields the evaluator enforces', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'policy.schema.json'), 'utf8'));
  assert.equal(schema.$id, 'pr-governance/v3');
  assert.equal(schema.additionalProperties, false);
  const declared = Object.keys(schema.properties).sort();
  const validated = ['version', 'mode', 'r0_paths', 'r2_paths',
    'dependabot_template_exemption', 'max_evidence_age_hours'].sort();
  assert.deepEqual(declared, [...validated, 'ai_review', 'autoland', 'owner', 'coordinator', 'reviewer', 'reviewers', 'review_routing',
    'max_r1_diff_lines', 'blocking_severity', 'blocking_severity_by_tier', 'block_unresolved_threads',
    'require_clearing_label_on_r2', 'require_owner_approval_on_r2', 'owner_approval_paths'].sort());
  assert.deepEqual([...schema.required].sort(), validated);
  assert.deepEqual([...schema.properties.mode.enum].sort(), ['enforce', 'local', 'report-only']);
  assert.deepEqual(schema.properties.reviewer.required.sort(), ['app_id', 'login', 'provider', 'user_id']);
  assert.equal(schema.properties.owner.required.sort().join(','), 'login,user_id');
  assert.equal(schema.properties.coordinator.required.sort().join(','), 'login,user_id');
});

for (const [name, mutate] of [
  ['wrong schema version', policy => { policy.version = 'pr-governance/v2'; }],
  ['unknown AI review mode', policy => { policy.ai_review = 'disabled'; }],
  ['unknown mode', policy => { policy.mode = 'advisory'; }],
  ['missing reviewer login', policy => { delete policy.reviewer.login; }],
  ['extra reviewer field', policy => { policy.reviewer.app_slug = 'synthetic'; }],
  ['unknown top level field', policy => { policy.repository = 'example-org/example-repo'; }],
  ['non bot reviewer login', policy => { policy.reviewer.login = 'some-user'; }],
  ['string owner id', policy => { policy.owner.user_id = '101'; }],
  ['unknown owner field', policy => { policy.owner.team = 'synthetic'; }],
  ['empty owner login', policy => { policy.owner.login = ''; }],
  ['unsupported provider', policy => { policy.reviewer.provider = 'coderabbit'; }],
  ['duplicate r2 rule', policy => { policy.r2_paths.push(policy.r2_paths[0]); }],
  ['absolute r0 rule', policy => { policy.r0_paths.push('/etc/passwd'); }],
  ['escaping r2 rule', policy => { policy.r2_paths.push('../secrets'); }],
  ['non boolean dependabot flag', policy => { policy.dependabot_template_exemption = 'yes'; }],
  ['zero evidence age', policy => { policy.max_evidence_age_hours = 0; }],
  ['excessive evidence age', policy => { policy.max_evidence_age_hours = 100000; }],
  ['unknown severity tier', policy => { policy.blocking_severity_by_tier = { R3: 'P1' }; }],
  ['invalid tier severity', policy => { policy.blocking_severity_by_tier = { R1: 'MEDIUM' }; }],
  ['array tier severity', policy => { policy.blocking_severity_by_tier = ['P1']; }],
]) test(`policy validation rejects ${name}`, () => {
  const f = fixture();
  mutate(f.policy);
  assert.throws(() => evaluate(f));
});

test('protected paths are R2 and prose allowlisted paths are R0', () => {
  const policy = fixture().policy;
  for (const file of ['.github/workflows/ci.yml', '.github/scripts/tool.py', '.github/governance/policy.json',
    'config/app.json', 'settings/prod.yaml', 'deploy/release.sh', 'src/trading/engine.js', 'lib/secrets.js',
    'src/credentials.json', 'iam/policy.json', 'runtime/boot.js', 'strategies/momentum.py', 'Dockerfile',
    'infra/main.tf', 'infra/key.pem', 'package.json', 'requirements-dev.txt', 'CODEOWNERS', 'AGENTS.md',
    'scripts/verify-release.sh', '.env.production']) {
    assert.equal(gate.pathTier(file, policy), 'R2', file);
  }
  assert.equal(gate.pathTier('README.md', policy), 'R0');
  assert.equal(gate.pathTier('docs/prose/notes.md', policy), 'R0');
});

test('unlisted prose and ordinary code default to R1', () => {
  const policy = fixture().policy;
  assert.equal(gate.pathTier('docs/architecture.md', policy), 'R1');
  assert.equal(gate.pathTier('src/view.js', policy), 'R1');
  assert.equal(gate.pathTier('README.txt', policy), 'R1');
});

test('path traversal and absolute paths are refused', () => {
  const policy = fixture().policy;
  for (const file of ['../README.md', '/etc/passwd', 'a/./b', 'a//b', 'a\\b', '']) {
    assert.throws(() => gate.pathTier(file, policy), /Unknown path/, file);
  }
});

test('the highest tier of a change wins', () => {
  const f = fixture({ files: [
    { filename: 'README.md', status: 'modified', sha: 'd'.repeat(40), additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-old\n+new prose' },
    { filename: 'src/login.js', status: 'modified', sha: 'e'.repeat(40), additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-a\n+b' },
  ] });
  const result = evaluate(f);
  assert.equal(result.tier, 'R2');
  assert.deepEqual(result.rules.map(rule => rule.tier), ['R0', 'R2']);
});

test('a rename keeps both the old and the new path in the tier', () => {
  const f = fixture({ path: 'docs/prose/moved.md' });
  Object.assign(f.snapshot.files[0], { status: 'renamed', previous_filename: 'iam/policy.json',
    additions: 0, deletions: 0, patch: '' });
  assert.equal(evaluate(f).tier, 'R2');
});

test('prose that carries code or a sensitive keyword is not low risk', () => {
  const code = fixture({ path: 'README.md' });
  code.snapshot.files[0].patch = '@@ -1 +1 @@\n-before\n+`npm install`';
  assert.equal(evaluate(code).tier, 'R1');
  const secret = fixture({ path: 'README.md' });
  secret.snapshot.files[0].patch = '@@ -1 +1 @@\n-before\n+Rotate the deployment credential';
  assert.equal(evaluate(secret).tier, 'R2');
  const chinese = fixture({ path: 'README.md' });
  chinese.snapshot.files[0].patch = '@@ -1 +1 @@\n-before\n+更新部署流程';
  assert.equal(evaluate(chinese).tier, 'R2');
});

test('index-only prose edits still need a reviewer', () => {
  const f = fixture({ path: 'README.md' });
  Object.assign(f.snapshot.files[0], { status: 'added', additions: 1, deletions: 0,
    patch: '@@ -0,0 +1 @@\n+A brand new paragraph.' });
  assert.equal(evaluate(f).tier, 'R1');
});

for (const [name, mutate] of [
  ['incomplete file list', s => { s.pr.changed_files = 2; }],
  ['missing patch', s => { delete s.files[0].patch; }],
  ['truncated patch', s => { s.files[0].additions = 2; }],
  ['binary diff', s => { Object.assign(s.files[0], { patch: '', additions: 0, deletions: 0 }); }],
  ['missing old rename path', s => { s.files[0].status = 'renamed'; }],
  ['unknown file state', s => { s.files[0].status = 'unknown'; }],
  ['duplicate file', s => { s.files.push({ ...s.files[0] }); s.pr.changed_files = 2; }],
  ['missing file sha', s => { s.files[0].sha = ''; }],
  ['incomplete commit coverage', s => { s.pr.commits = 2; }],
  ['incomplete snapshot', s => { s.complete = false; }],
  ['closed pull request', s => { s.pr.state = 'closed'; }],
  ['unknown head', s => { s.pr.head.sha = ''; }],
  ['missing evidence lists', s => { delete s.threads; }],
]) test(`${name} fails closed`, () => {
  const f = fixture();
  mutate(f.snapshot);
  assert.throws(() => evaluate(f));
});

test('the file API cap is refused even when the count matches', () => {
  const f = fixture({ path: 'src/view.js' });
  f.snapshot.files = Array.from({ length: 3000 }, (_, index) => ({
    ...f.snapshot.files[0], filename: `src/${index}.js`,
  }));
  f.snapshot.pr.changed_files = 3000;
  assert.throws(() => evaluate(f), /Incomplete file list/);
});

test('an unknown policy digest is refused', () => {
  const f = fixture();
  assert.throws(() => gate.evaluate(f.snapshot, f.policy, 'not-a-digest', NOW));
});

test('a clean receipt passes R1 and publishes three success statuses', () => {
  const f = receiptMarker(fixture());
  const result = evaluate(f);
  assert.equal(result.allowed, true);
  assert.equal(result.reason, 'review_complete');
  assert.equal(result.tier, 'R1');
  assert.deepEqual(result.statuses.map(entry => [entry.context, entry.state]), [
    ['pr-template', 'success'], ['ai-review', 'success'], ['risk-gate', 'success'],
  ]);
  assert.equal(result.binding.head_sha, HEAD);
  assert.equal(result.binding.base_sha, BASE);
  assert.equal(result.binding.policy_sha256, POLICY_SHA);
  assert.match(result.evidence_sha256, /^[a-f0-9]{64}$/);
});

test('R0 prose still needs the current-head reviewer receipt', () => {
  const missing = evaluate(fixture({ path: 'README.md' }));
  assert.equal(missing.tier, 'R0');
  assert.equal(missing.allowed, false);
  assert.equal(missing.reason, 'ai_review_pending');
  const reviewed = evaluate(receiptMarker(fixture({ path: 'README.md' })));
  assert.equal(reviewed.allowed, true);
  assert.equal(reviewed.review.state, 'success');
  assert.deepEqual(reviewed.statuses.map(entry => entry.context), ['pr-template', 'ai-review', 'risk-gate']);
});

test('R1 without any reviewer marker stays pending', () => {
  const result = evaluate(fixture());
  assert.equal(result.allowed, false);
  assert.equal(result.review.state, 'pending');
  assert.equal(result.reason, 'ai_review_pending');
  assert.deepEqual(result.statuses.map(entry => [entry.context, entry.state]), [
    ['pr-template', 'success'], ['ai-review', 'pending'], ['risk-gate', 'pending'],
  ]);
});

test('high risk needs a clearing label even when the review is clean', () => {
  const f = receiptMarker(fixture({ path: 'config/app.json' }));
  const result = evaluate(f);
  assert.equal(result.tier, 'R2');
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'clearing_label_required');
  assert.equal(result.statuses.at(-1).state, 'failure');
});

test('a bound owner label clears high risk and names the human approval', () => {
  const f = receiptMarker(fixture({ path: 'config/app.json' }));
  const record = labelEvent(f);
  clearRecord(f, record);
  const result = evaluate(f);
  assert.equal(result.allowed, true);
  assert.equal(result.labels.applied, 'owner');
  assert.match(result.statuses.at(-1).description, /cleared by owner-approved/);
});

test('a bound agent label clears high risk and names the agent approval', () => {
  const f = receiptMarker(fixture({ path: 'config/app.json' }));
  const record = labelEvent(f, { name: 'agent-approved', actor: { id: 999, login: 'agent' } });
  clearRecord(f, record);
  const result = evaluate(f);
  assert.equal(result.allowed, true);
  assert.equal(result.labels.applied, 'agent');
  assert.equal(result.labels.records['agent-approved'].actor_id, 999);
});

test('an incomplete template blocks the verdict', () => {
  const f = receiptMarker(fixture());
  f.snapshot.pr.body = '## What changed\nSomething.\n## How verified\nTests.';
  const result = evaluate(f);
  assert.equal(result.allowed, false);
  assert.equal(result.reason, 'pr_template_incomplete');
  assert.deepEqual(result.statuses.map(entry => [entry.context, entry.state]), [
    ['pr-template', 'failure'], ['ai-review', 'success'], ['risk-gate', 'failure'],
  ]);
});

test('an unresolved reviewer thread blocks a clean receipt', () => {
  const f = receiptMarker(fixture());
  thread(f, { id: 'PRRT_kwDO_block' });
  const result = evaluate(f);
  assert.equal(result.allowed, false);
  assert.equal(result.review.state, 'failure');
  assert.equal(result.review.reason, 'review_threads');
  assert.deepEqual(result.blocking_findings, ['thread:PRRT_kwDO_block']);
  assert.equal(result.statuses.find(entry => entry.context === 'ai-review').state, 'failure');
});

test('stable thread ids are part of the evidence digest', () => {
  const first = fixture();
  thread(first, { id: 'PRRT_one', resolved: true });
  const second = fixture();
  thread(second, { id: 'PRRT_two', resolved: true });
  assert.notEqual(evaluate(first).evidence_sha256, evaluate(second).evidence_sha256);
  const resolved = fixture();
  thread(resolved, { id: 'PRRT_one', resolved: true });
  assert.equal(evaluate(first).evidence_sha256, evaluate(resolved).evidence_sha256);
});

test('comment prose never enters the evidence digest', () => {
  const first = fixture();
  receiptMarker(first, {}, { updated: -60 });
  const second = fixture();
  receiptMarker(second, {}, { updated: -60 });
  second.snapshot.comments[0].body = '<!-- codex-review-receipt:v1 '
    + JSON.stringify({ review: { commit_sha: HEAD, coverage: 'complete', unresolved_findings: 0 } })
    + ' -->\n\nCompletely different prose that must not be hashed.\n';
  assert.equal(evaluate(first).evidence_sha256, evaluate(second).evidence_sha256);
});

test('template detection accepts English and Chinese headings', () => {
  assert.equal(gate.completeTemplate(COMPLETE_TEMPLATE), true);
  assert.equal(gate.completeTemplate('## AI 使用情况\n使用了智能体。\n## 变更\n修复门禁。\n## 测试\n离线测试通过。'), true);
  assert.equal(gate.completeTemplate('## 模型\nCodex。\n## 这个 PR 做了什么\n修复门禁。\n## 怎么验证的\n离线测试通过。'), true);
  assert.equal(gate.completeTemplate('## AI\nCodex.\n## Summary\nGate fix.\n## Verification\nOffline tests passed.'), true);
  assert.equal(gate.completeTemplate('## AI\nCodex.\n## What changed\nTODO\n## How verified\nOffline tests passed.'), false);
  assert.equal(gate.completeTemplate('## AI\nCodex.\n## What changed\nplaceholder\n## How verified\nTBD'), false);
  assert.equal(gate.completeTemplate('## AI\nCodex.\n## What changed\nValid detail.\n## How verified\n\n  '), false);
  assert.equal(gate.completeTemplate('## Main changes and tests\nEverything is complete.'), false);
  assert.equal(gate.completeTemplate(''), false);
});

test('a mild finding is advisory and does not block the gate', () => {
  const f = receiptMarker(fixture(), { unresolved_findings: true });
  f.snapshot.comments.at(-1).body += '\n#### Findings\n- **[LOW]** src/view.js: confirm the range\n';
  const result = evaluate(f);
  assert.equal(result.review.reason, 'review_advisory');
  assert.equal(result.allowed, true);
  assert.equal(result.statuses.find(status => status.context === 'risk-gate').description,
    'R1: advisory findings (P3)');
});

test('a partial or expired review never becomes advisory', () => {
  const partial = receiptMarker(fixture(), { unresolved_findings: true, coverage: 'partial' });
  partial.snapshot.comments.at(-1).body += '\n- **[LOW]** src/view.js: note\n';
  assert.equal(evaluate(partial).review.reason, 'review_partial');

  const expired = receiptMarker(fixture(), { unresolved_findings: true }, { updated: -200 * 3600 });
  expired.snapshot.comments.at(-1).body += '\n- **[LOW]** src/view.js: note\n';
  assert.equal(evaluate(expired).review.reason, 'review_expired');
});

test('the worst of the two severity sources decides', () => {
  const f = receiptMarker(fixture(), { unresolved_findings: true });
  f.snapshot.comments.at(-1).body = f.snapshot.comments.at(-1).body.replace('"unresolved_findings":true',
    '"unresolved_findings":true,"max_severity":"P3","findings":[{"severity":"P1"}]');
  assert.equal(evaluate(f).review.reason, 'review_findings');
});

test('a marker that understates a severe body finding still blocks', () => {
  const f = receiptMarker(fixture(), { unresolved_findings: true });
  f.snapshot.comments.at(-1).body = f.snapshot.comments.at(-1).body
    .replace('"unresolved_findings":true', '"unresolved_findings":true,"max_severity":"P2"')
    + '\n## Security findings\n- 🟡 [x](https://example.invalid) · **High** · Resolved\n';
  assert.equal(evaluate(f).review.reason, 'review_findings');
});

const withoutTierSeverity = (path = 'config/app.json') => fixture({ path,
  policy: policy => { delete policy.blocking_severity_by_tier; } });

test('without a tier override a medium or higher finding blocks on R2', () => {
  for (const label of ['MEDIUM', 'HIGH', 'CRITICAL']) {
    const f = receiptMarker(withoutTierSeverity(), { unresolved_findings: true });
    f.snapshot.comments.at(-1).body += `\n- **[${label}]** config/app.json: drops the lock\n`;
    assert.equal(evaluate(f).review.reason, 'review_findings', label);
  }
});

test('without a tier override R0/R1 block only on P1 and above', () => {
  const make = (label, blocking) => {
    const f = receiptMarker(withoutTierSeverity('src/view.js'), { unresolved_findings: true });
    if (blocking) f.policy.blocking_severity = blocking;
    f.snapshot.comments.at(-1).body += `\n- **[${label}]** src/view.js: confirm the range\n`;
    return evaluate(f);
  };
  assert.equal(make('MEDIUM').tier, 'R1');
  assert.equal(make('MEDIUM').review.reason, 'review_advisory');
  assert.equal(make('MEDIUM', 'P3').review.reason, 'review_advisory');
  assert.equal(make('HIGH').review.reason, 'review_findings');
  // A repository already more lenient than the default (only P0 blocks) keeps its value.
  assert.equal(make('HIGH', 'P0').review.reason, 'review_advisory');
  const prose = receiptMarker(withoutTierSeverity('docs/prose/guide.md'), { unresolved_findings: true });
  prose.snapshot.comments.at(-1).body += '\n- **[MEDIUM]** docs/prose/guide.md: wording\n';
  const r0 = evaluate(prose);
  assert.equal(r0.tier, 'R0');
  assert.equal(r0.review.reason, 'review_advisory');
});

test('an owner label applied after the receipt accepts findings milder than P1', () => {
  const make = (label, ownerAt) => {
    const f = receiptMarker(withoutTierSeverity(), { unresolved_findings: true });
    f.snapshot.comments.at(-1).body += `\n- **[${label}]** config/app.json: disputed\n`;
    if (ownerAt !== undefined) clearRecord(f, labelEvent(f, { at: ownerAt }));
    return evaluate(f);
  };
  // The receipt fixture is posted 60 seconds before NOW.
  assert.equal(make('MEDIUM').allowed, false);
  const accepted = make('MEDIUM', -10);
  assert.equal(accepted.review.reason, 'review_advisory');
  assert.equal(accepted.allowed, true);
  const high = make('HIGH', -10);
  assert.equal(high.review.reason, 'review_findings');
  assert.equal(high.allowed, false);
  // A label applied before the finding was posted does not accept it.
  const early = make('MEDIUM', -300);
  assert.equal(early.review.reason, 'review_findings');
  assert.equal(early.allowed, false);
});

test('a receipt edited after the owner label is not accepted', () => {
  const f = receiptMarker(withoutTierSeverity(), { unresolved_findings: true });
  const receipt = f.snapshot.comments.at(-1);
  receipt.body += '\n- **[MEDIUM]** config/app.json: added after approval\n';
  clearRecord(f, labelEvent(f, { at: -10 }));
  receipt.updated_at = new Date((NOW - 5) * 1000).toISOString();
  const result = evaluate(f);
  assert.equal(result.review.reason, 'review_findings');
  assert.equal(result.allowed, false);
});

test('an agent label does not accept findings', () => {
  const f = receiptMarker(withoutTierSeverity(), { unresolved_findings: true });
  f.snapshot.comments.at(-1).body += '\n- **[MEDIUM]** config/app.json: disputed\n';
  clearRecord(f, labelEvent(f, { name: 'agent-approved', actor: { id: 999, login: 'agent' }, at: -10 }));
  const result = evaluate(f);
  assert.equal(result.review.reason, 'review_findings');
  assert.equal(result.allowed, false);
  assert.equal(result.statuses.find(s => s.context === 'ai-review').state, 'failure');
});

test('structured severity wins over the prose and an absent severity blocks', () => {
  const structured = receiptMarker(fixture(), { unresolved_findings: true });
  structured.snapshot.comments.at(-1).body = structured.snapshot.comments.at(-1).body
    .replace('"unresolved_findings":true', '"unresolved_findings":true,"findings":[{"severity":"P3"}]');
  assert.equal(evaluate(structured).review.reason, 'review_advisory');

  const unknown = receiptMarker(fixture(), { unresolved_findings: true });
  unknown.snapshot.comments.at(-1).body = unknown.snapshot.comments.at(-1).body.replace('Review finished.', '');
  assert.equal(evaluate(unknown).review.reason, 'review_findings');
});

test('the policy threshold moves what blocks', () => {
  const make = () => {
    const f = receiptMarker(withoutTierSeverity(), { unresolved_findings: true });
    f.snapshot.comments.at(-1).body += '\n- **[MEDIUM]** config/app.json: confirm the range\n';
    return f;
  };
  assert.equal(evaluate(make()).review.reason, 'review_findings');
  // The value is the least severe level that still blocks.
  const relaxed = make();
  relaxed.policy.blocking_severity = 'P1';
  assert.equal(evaluate(relaxed).review.reason, 'review_advisory');
  const loose = make();
  loose.policy.blocking_severity = 'P0';
  assert.equal(evaluate(loose).review.reason, 'review_advisory');
});

test('the shipped tier thresholds block only severe findings below R2', () => {
  const make = (label, path) => {
    const f = receiptMarker(fixture({ path }), { unresolved_findings: true });
    f.snapshot.comments.at(-1).body += `\n- **[${label}]** ${path}: confirm the range\n`;
    return evaluate(f);
  };
  const mediumR1 = make('MEDIUM', 'src/view.js');
  assert.equal(mediumR1.tier, 'R1');
  assert.equal(mediumR1.review.reason, 'review_advisory');
  assert.equal(make('HIGH', 'src/view.js').review.reason, 'review_findings');
  const mediumR2 = make('MEDIUM', 'src/login.js');
  assert.equal(mediumR2.tier, 'R2');
  assert.equal(mediumR2.review.reason, 'review_findings');
});

test('a tier without an entry falls back to the repository threshold', () => {
  const f = receiptMarker(fixture({ policy: policy => {
    policy.blocking_severity = 'P1';
    policy.blocking_severity_by_tier = { R2: 'P2' };
  } }), { unresolved_findings: true });
  f.snapshot.comments.at(-1).body += '\n- **[MEDIUM]** src/view.js: confirm the range\n';
  assert.equal(evaluate(f).review.reason, 'review_advisory');
});

test('a repository can stop blocking on review threads', () => {
  const build = () => {
    const f = receiptMarker(fixture());
    thread(f);
    return f;
  };
  const strict = evaluate(build());
  assert.equal(strict.review.reason, 'review_threads');
  assert.equal(strict.allowed, false);
  assert.equal(strict.blocking_findings.length, 1);

  const relaxed = build();
  relaxed.policy.block_unresolved_threads = false;
  const result = evaluate(relaxed);
  assert.equal(result.review.reason, 'review_complete');
  assert.equal(result.allowed, true);
  assert.deepEqual(result.blocking_findings, []);
  assert.equal(result.statuses.find(status => status.context === 'risk-gate').state, 'success');
});

test('template comments cannot manufacture or hide headings', () => {
  assert.equal(gate.completeTemplate('## AI\nCodex.\n<!-- unfinished\n## What changed\nHidden.\n## How verified\nHidden.'), false);
  assert.equal(gate.completeTemplate('## AI\nCodex.\n## W<!-- removed -->hat changed\nDetail.\n## How verified\nDetail.'), false);
  assert.equal(gate.completeTemplate('## AI\nCodex.\n<!-- ## What changed\nHidden. -->\n## How verified\nDetail.'), false);
});

test('dependabot detection requires bot author, web-flow committer and a verified commit', () => {
  const commits = [{ author: { login: 'dependabot[bot]' }, committer: { login: 'web-flow' },
    commit: { verification: { verified: true } } }];
  const identity = login => ({ id: 49699333, login, type: 'Bot' });
  const build = mutate => {
    const f = fixture({ commits, dependabotPolicy: { action_files: ['.github/workflows/ci.yml'] } });
    f.snapshot.pr.user = identity('dependabot[bot]');
    mutate?.(f.snapshot);
    return f;
  };
  assert.equal(gate.dependabotEvidence(build().snapshot, build().policy).detected, true);
  for (const mutate of [
    snapshot => { snapshot.commits[0].committer.login = 'author'; },
    snapshot => { snapshot.commits[0].commit.verification.verified = false; },
    snapshot => { snapshot.commits[0].author.login = 'author'; },
    snapshot => { snapshot.pr.user = { id: 7, login: 'author' }; },
    snapshot => { snapshot.commits = []; snapshot.pr.commits = 0; },
  ]) {
    const f = build(mutate);
    assert.equal(gate.dependabotEvidence(f.snapshot, f.policy).detected, false);
  }
});

test('unprivilegedWorkflow accepts only read-only, secret-free, pinned workflows', () => {
  const pin = 'a'.repeat(40);
  const base = `name: t\non: [pull_request]\npermissions:\n  contents: read\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@${pin}\n      - run: make test\n`;
  assert.equal(gate.unprivilegedWorkflow(base), true);
  assert.equal(gate.unprivilegedWorkflow(base + '        env:\n          T: ${{ secrets.GITHUB_TOKEN }}\n'), true);
  for (const text of [
    base + '        env:\n          K: ${{ secrets.API_KEY }}\n',
    base + "        env:\n          K: ${{ secrets['API_KEY'] }}\n",
    base + "      - run: echo '${{ toJSON(secrets) }}'\n",
    base.replace('    runs-on', '    environment: prod\n    runs-on'),
    base.replace('contents: read', 'contents: read\n  id-token: write'),
    base.replace('contents: read', 'contents: write'),
    base.replace('permissions:\n  contents: read\n', 'permissions: {contents: write}\n'),
    base.replace('permissions:\n  contents: read\n', 'permissions: { "contents": "write" }\n'),
    base.replace('permissions:\n  contents: read\n', "permissions: {'contents': 'write'}\n"),
    base.replace('contents: read', '"contents": write'),
    base.replace('    runs-on: ubuntu-latest', '    permissions: { "pull-requests": write }\n    runs-on: ubuntu-latest'),
    base.replace('    runs-on: ubuntu-latest', '    runs-on: ubuntu-latest\n    "environment": prod'),
    base.replace('jobs:\n', 'jobs:\n  d: {runs-on: ubuntu-latest, environment: prod}\n'),
    base.replace('ubuntu-latest', '[self-hosted, linux]'),
    base + '      - {uses: actions/cache@v4}\n',
    base.replace('[pull_request]', '[pull_request_target]'),
    base.replace('permissions:\n  contents: read\n', ''),
    base.replace(`@${pin}`, '@v4'),
    base + '      - uses: docker://alpine:3\n',
    null,
  ]) assert.equal(gate.unprivilegedWorkflow(text), false);
});

test('an allowlisted action bump is not high risk, a different workflow still is', () => {
  const bump = path => ({ filename: path, status: 'modified', sha: 'd'.repeat(40), additions: 1, deletions: 1,
    patch: '@@ -1 +1 @@\n-      - uses: actions/checkout@v5\n+      - uses: actions/checkout@v6' });
  const commits = [{ author: { login: 'dependabot[bot]' }, committer: { login: 'web-flow' },
    commit: { verification: { verified: true } } }];
  const build = files => {
    const f = fixture({ files, commits });
    f.snapshot.pr.user = { id: 49699333, login: 'dependabot[bot]', type: 'Bot' };
    f.snapshot.dependabotPolicy = { action_files: ['.github/workflows/ci.yml'] };
    return f;
  };
  const allowed = build([bump('.github/workflows/ci.yml')]);
  assert.equal(evaluate(allowed).tier, 'R1');
  const other = build([bump('.github/workflows/release.yml')]);
  assert.equal(evaluate(other).tier, 'R2');
  const swapped = build([{ filename: '.github/workflows/ci.yml', status: 'modified', sha: 'd'.repeat(40),
    additions: 1, deletions: 1, patch: '@@ -1 +1 @@\n-      - uses: actions/checkout@v5\n+      - uses: evil/action@v6' }]);
  assert.equal(evaluate(swapped).tier, 'R2');
  const extra = build([{ filename: '.github/workflows/ci.yml', status: 'modified', sha: 'd'.repeat(40),
    additions: 2, deletions: 1,
    patch: '@@ -1,2 +1,2 @@\n-      - uses: actions/checkout@v5\n+      - uses: actions/checkout@v6\n+      if: false' }]);
  assert.equal(evaluate(extra).tier, 'R2');
  const human = build([bump('.github/workflows/ci.yml')]);
  human.snapshot.pr.user = { id: 7, login: 'author' };
  assert.equal(evaluate(human).tier, 'R2');
});

test('a verified dependency bump confined to a declared manifest is not high risk', () => {
  const commits = [{ author: { login: 'dependabot[bot]' }, committer: { login: 'web-flow' },
    commit: { verification: { verified: true } } }];
  const bump = path => ({ filename: path, status: 'modified', sha: 'd'.repeat(40), additions: 1, deletions: 1,
    patch: '@@ -1 +1 @@\n-pyyaml==6.0.3\n+pyyaml==6.0.4' });
  const build = files => {
    const f = fixture({ files, commits });
    f.snapshot.pr.user = { id: 49699333, login: 'dependabot[bot]', type: 'Bot' };
    f.snapshot.dependabotPolicy = { files: ['.github/requirements-ci.txt'], action_files: [] };
    return f;
  };
  assert.equal(evaluate(build([bump('.github/requirements-ci.txt')])).tier, 'R1');
  // A manifest outside the declaration is still a hand-editable config path.
  assert.equal(evaluate(build([bump('.github/requirements.txt')])).tier, 'R2');
  const human = build([bump('.github/requirements-ci.txt')]);
  human.snapshot.pr.user = { id: 7, login: 'author', type: 'User' };
  human.snapshot.commits = [{ author: { id: 7, login: 'author' }, committer: { id: 7, login: 'author' },
    commit: { verification: { verified: false } } }];
  assert.equal(evaluate(human).tier, 'R2');
});

test('a verified governance action repin is not high risk in any workflow', () => {
  const commits = [{ author: { login: 'dependabot[bot]' }, committer: { login: 'web-flow' },
    commit: { verification: { verified: true } } }];
  const repin = (path, target) => ({ filename: path, status: 'modified', sha: 'd'.repeat(40),
    additions: 1, deletions: 1,
    patch: `@@ -1 +1 @@\n-        uses: ${target}@${'1'.repeat(40)}\n+        uses: ${target}@${'2'.repeat(40)}` });
  const build = file => {
    const f = fixture({ files: [file], commits });
    f.snapshot.pr.user = { id: 49699333, login: 'dependabot[bot]', type: 'Bot' };
    f.snapshot.dependabotPolicy = { files: [], action_files: ['.github/workflows/ci.yml'] };
    return f;
  };
  const governance = repin('.github/workflows/risk-gate.yml', 'CodeGovernanceLab/PrGovernance/pr-governance');
  assert.equal(evaluate(build(governance)).tier, 'R1');
  const other = repin('.github/workflows/release.yml', 'actions/checkout');
  assert.equal(evaluate(build(other)).tier, 'R2');
});

test('Dependabot template exemption requires manifest/lockfile changes even when policy flag is true', () => {
  const depSha = '1'.repeat(40);
  const commits = [{ sha: depSha, author: { login: 'dependabot[bot]' }, committer: { login: 'web-flow' },
    parents: [{ sha: 'b'.repeat(40) }],
    commit: { verification: { verified: true } } }];
  const build = (flag, path = 'src/view.js') => {
    const f = fixture({ path, commits, body: 'Automated dependency bump.', policy: policy => {
      policy.dependabot_template_exemption = flag;
    } });
    f.snapshot.pr.user = { id: 49699333, login: 'dependabot[bot]', type: 'Bot' };
    return receiptMarker(f);
  };
  // Non-manifest file (src/view.js) must NEVER get template exemption under either path.
  assert.equal(evaluate(build(true, 'src/view.js')).template.exempt, false);
  assert.equal(evaluate(build(true, 'src/view.js')).template.ok, false);
  assert.equal(evaluate(build(true, 'src/view.js')).allowed, false);
  assert.equal(evaluate(build(false, 'src/view.js')).template.ok, false);
  assert.equal(evaluate(build(false, 'src/view.js')).allowed, false);
  // Dependency manifest/lockfile IS exempt.
  assert.equal(evaluate(build(true, 'package-lock.json')).template.exempt, true);
  assert.equal(evaluate(build(true, 'package-lock.json')).template.ok, true);
});

test('verified Dependabot manifest/lockfile PRs are exempt from pr-template with proven base-merge ancestry', () => {
  const depSha = '1'.repeat(40);
  const mergeSha = '2'.repeat(40);
  const oldBaseSha = '3'.repeat(40);
  const rogueSha = '4'.repeat(40);
  const depCommit = {
    sha: depSha,
    author: { login: 'dependabot[bot]' },
    committer: { login: 'web-flow' },
    parents: [{ sha: oldBaseSha }],
    commit: { message: 'chore: bump otpauth from 9.5.2 to 9.6.0', verification: { verified: true } },
  };
  const directBaseMerge = {
    sha: mergeSha,
    author: { login: 'agentops-coordinator[bot]' },
    committer: { login: 'web-flow' },
    parents: [{ sha: depSha }, { sha: 'b'.repeat(40) }],
    commit: { message: "Merge branch 'main' into dependabot/npm_and_yarn/otpauth-9.6.0", verification: { verified: true } },
  };
  const ancestorBaseMerge = {
    sha: mergeSha,
    author: { login: 'agentops-coordinator[bot]' },
    committer: { login: 'web-flow' },
    parents: [{ sha: depSha }, { sha: oldBaseSha }],
    commit: { message: "Merge branch 'main' into dependabot/npm_and_yarn/otpauth-9.6.0", verification: { verified: true } },
  };
  const makeFile = filename => ({
    filename,
    status: 'modified',
    sha: 'd'.repeat(40),
    additions: 1,
    deletions: 1,
    patch: '@@ -1 +1 @@\n-old\n+new',
  });
  const build = ({
    files,
    commits,
    user = { id: 49699333, login: 'dependabot[bot]', type: 'Bot' },
    flag = false,
    withReceipt = true,
    dependabotBaseMerges = null,
    policyMutate = null,
  }) => {
    const f = fixture({
      files,
      commits,
      body: 'Bumps [otpauth](https://github.com/hectorm/otpauth) from 9.5.2 to 9.6.0.',
      policy: policy => {
        policy.dependabot_template_exemption = flag;
        if (policyMutate) policyMutate(policy);
      },
    });
    f.snapshot.pr.user = user;
    if (dependabotBaseMerges) f.snapshot.dependabotBaseMerges = dependabotBaseMerges;
    return withReceipt ? receiptMarker(f) : f;
  };

  // 1. Pure verified Dependabot manifest/lockfile PR -> template exempt even with dependabot_template_exemption: false,
  //    while R2 path protection STILL blocks when the manifest is in r2_paths and not cleared!
  const pureR2 = evaluate(build({
    files: [makeFile('package.json'), makeFile('package-lock.json')],
    commits: [depCommit],
    flag: false,
    policyMutate: policy => { policy.r2_paths = [...policy.r2_paths, 'package.json']; },
  }));
  assert.equal(pureR2.dependabot.detected, true);
  assert.equal(pureR2.dependabot.manifest_template_exempt, true);
  assert.equal(pureR2.template.ok, true);
  assert.equal(pureR2.template.exempt, true);
  assert.equal(pureR2.statuses.find(s => s.context === 'pr-template').state, 'success');
  assert.equal(pureR2.tier, 'R2');
  assert.equal(pureR2.allowed, false);
  assert.equal(pureR2.reason, 'clearing_label_required');
  assert.equal(pureR2.statuses.find(s => s.context === 'risk-gate').state, 'failure');

  // 1b. Declared manifest with patch update passes end-to-end; missing required AI review STILL blocks.
  const r1LockFixture = build({
    files: [makeFile('requirements-dev.txt')],
    commits: [{
      ...depCommit,
      commit: {
        message: 'chore: bump pytest from 8.3.1 to 8.3.2\n\n---\nupdated-dependencies:\n- dependency-name: pytest\n  update-type: version-update:semver-patch\n...',
        verification: { verified: true },
      },
    }],
    flag: false,
  });
  r1LockFixture.snapshot.dependabotPolicy = { files: ['requirements-dev.txt'], action_files: [] };
  const r1Lock = evaluate(r1LockFixture);
  assert.equal(r1Lock.template.exempt, true);
  assert.equal(r1Lock.allowed, true);

  const missingReview = evaluate(build({
    files: [makeFile('package-lock.json')],
    commits: [depCommit, directBaseMerge],
    flag: true,
    withReceipt: false,
    policyMutate: policy => { policy.require_clearing_label_on_r2 = false; },
  }));
  assert.equal(missingReview.template.ok, true);
  assert.equal(missingReview.template.exempt, true);
  assert.equal(missingReview.allowed, false);
  assert.equal(missingReview.review.state, 'pending');
  assert.equal(missingReview.statuses.find(s => s.context === 'ai-review').state, 'pending');
  assert.equal(missingReview.statuses.find(s => s.context === 'risk-gate').state, 'pending');

  // 2. Verified Dependabot manifest/lockfile PR with proven web-flow base-merge commit (direct base.sha OR runner ancestry proof)
  //    stays template exempt while strict dependabot.detected stays false.
  const updatedDirect = evaluate(build({
    files: [makeFile('services/api/pyproject.toml'), makeFile('services/api/uv.lock')],
    commits: [depCommit, directBaseMerge],
    flag: true,
  }));
  assert.equal(updatedDirect.dependabot.detected, false);
  assert.equal(updatedDirect.dependabot.manifest_template_exempt, true);
  assert.equal(updatedDirect.template.ok, true);
  assert.equal(updatedDirect.template.exempt, true);

  const updatedProven = evaluate(build({
    files: [makeFile('services/api/pyproject.toml'), makeFile('services/api/uv.lock')],
    commits: [depCommit, ancestorBaseMerge],
    flag: true,
    dependabotBaseMerges: [{ sha: mergeSha, parents: [depSha, oldBaseSha], base_sha: 'b'.repeat(40), base_ancestor: true }],
  }));
  assert.equal(updatedProven.dependabot.manifest_template_exempt, true);
  assert.equal(updatedProven.template.ok, true);

  // 3. Merge-source authenticity & unsigned merge regressions (fail closed).
  const missingAncestryProof = evaluate(build({
    files: [makeFile('package.json')],
    commits: [depCommit, ancestorBaseMerge],
    flag: true,
  }));
  assert.equal(missingAncestryProof.dependabot.manifest_template_exempt, false);
  assert.equal(missingAncestryProof.template.ok, false);

  const spoofedMergeSource = evaluate(build({
    files: [makeFile('package.json')],
    commits: [
      depCommit,
      { ...ancestorBaseMerge, parents: [{ sha: depSha }, { sha: rogueSha }] },
    ],
    flag: true,
    dependabotBaseMerges: [{ sha: mergeSha, parents: [depSha, oldBaseSha], base_sha: 'b'.repeat(40), base_ancestor: true }],
  }));
  assert.equal(spoofedMergeSource.dependabot.manifest_template_exempt, false);
  assert.equal(spoofedMergeSource.template.ok, false);

  const unsignedMerge = evaluate(build({
    files: [makeFile('package.json')],
    commits: [
      depCommit,
      { ...directBaseMerge, commit: { ...directBaseMerge.commit, verification: { verified: false } } },
    ],
    flag: true,
    dependabotBaseMerges: [{ sha: mergeSha, parents: [depSha, 'b'.repeat(40)], base_sha: 'b'.repeat(40), base_ancestor: true }],
  }));
  assert.equal(unsignedMerge.dependabot.manifest_template_exempt, false);
  assert.equal(unsignedMerge.template.ok, false);

  // Verified dependabot[bot]-authored 2-parent merge commit MUST still pass ancestry check on BOTH exemption paths.
  const depAuthoredMerge = {
    sha: mergeSha,
    author: { login: 'dependabot[bot]' },
    committer: { login: 'web-flow' },
    parents: [{ sha: depSha }, { sha: rogueSha }],
    commit: { message: "Merge branch 'main' into dependabot/npm/x", verification: { verified: true } },
  };
  for (const flag of [false, true]) {
    const depMergeMissingProof = evaluate(build({
      files: [makeFile('package.json')],
      commits: [depCommit, depAuthoredMerge],
      flag,
    }));
    assert.equal(depMergeMissingProof.dependabot.detected, false);
    assert.equal(depMergeMissingProof.dependabot.manifest_template_exempt, false);
    assert.equal(depMergeMissingProof.dependabot.template_exempt, false);
    assert.equal(depMergeMissingProof.template.ok, false);
  }
  const depMergeWithProof = evaluate(build({
    files: [makeFile('package.json')],
    commits: [depCommit, { ...depAuthoredMerge, parents: [{ sha: depSha }, { sha: oldBaseSha }] }],
    flag: true,
    dependabotBaseMerges: [{ sha: mergeSha, parents: [depSha, oldBaseSha], base_sha: 'b'.repeat(40), base_ancestor: true }],
  }));
  assert.equal(depMergeWithProof.dependabot.manifest_template_exempt, true);
  assert.equal(depMergeWithProof.template.ok, true);

  // Non-manifest file listed in dependabotPolicy.files must NEVER get template exemption on either path.
  for (const flag of [false, true]) {
    const managedNonManifest = build({
      files: [makeFile('src/generated.py')],
      commits: [depCommit],
      flag,
    });
    managedNonManifest.snapshot.dependabotPolicy = { files: ['src/generated.py'], action_files: [] };
    const res = evaluate(managedNonManifest);
    assert.equal(res.dependabot.manifest_template_exempt, false);
    assert.equal(res.dependabot.template_exempt, false);
    assert.equal(res.template.ok, false);
  }

  // 4. Other negative cases: non-manifest files (even with flag: true!), non-Dependabot author, unverified commit, 1-parent commit, non-base merge.
  const mixed = evaluate(build({
    files: [makeFile('package.json'), makeFile('src/app.js')],
    commits: [depCommit],
    flag: true,
  }));
  assert.equal(mixed.dependabot.manifest_template_exempt, false);
  assert.equal(mixed.template.ok, false);

  const nonDepAuthor = evaluate(build({
    files: [makeFile('package.json')],
    commits: [depCommit],
    user: { id: 7, login: 'someone', type: 'User' },
  }));
  assert.equal(nonDepAuthor.template.ok, false);

  const unverified = evaluate(build({
    files: [makeFile('package.json')],
    commits: [{ ...depCommit, commit: { ...depCommit.commit, verification: { verified: false } } }],
  }));
  assert.equal(unverified.dependabot.manifest_template_exempt, false);
  assert.equal(unverified.template.ok, false);

  const extraCodeCommit = evaluate(build({
    files: [makeFile('package.json')],
    commits: [
      depCommit,
      {
        sha: mergeSha,
        author: { login: 'agentops-coordinator[bot]' },
        committer: { login: 'web-flow' },
        parents: [{ sha: depSha }],
        commit: { message: 'chore: edit manifest', verification: { verified: true } },
      },
    ],
  }));
  assert.equal(extraCodeCommit.dependabot.manifest_template_exempt, false);
  assert.equal(extraCodeCommit.template.ok, false);

  const nonBaseMerge = evaluate(build({
    files: [makeFile('package.json')],
    commits: [
      depCommit,
      { ...directBaseMerge, commit: { message: "Merge branch 'feature/other' into dependabot/npm/x", verification: { verified: true } } },
    ],
  }));
  assert.equal(nonBaseMerge.dependabot.manifest_template_exempt, false);
  assert.equal(nonBaseMerge.template.ok, false);
});

test('a pull request author never influences the verdict outside Dependabot detection', () => {
  for (const login of ['author', 'agent', 'someone-else']) {
    const f = receiptMarker(fixture({ path: 'config/app.json' }));
    f.snapshot.pr.user = { id: 11, login };
    assert.equal(evaluate(f).allowed, false);
    assert.equal(evaluate(f).reason, 'clearing_label_required');
  }
});

test('the mode is carried into the result without changing the verdict', () => {
  for (const mode of ['enforce', 'local', 'report-only']) {
    const f = receiptMarker(fixture(), {}, {});
    f.policy.mode = mode;
    assert.equal(evaluate(f).mode, mode);
    assert.equal(evaluate(f).allowed, true);
  }
});

test('a fallback claude receipt satisfies ai-review when configured', () => {
  const f = fixture();
  const claude = { provider: 'claude', app_id: 1236702, user_id: 209825114, login: 'claude[bot]' };
  f.policy.reviewers = [f.policy.reviewer, claude];
  rawComment(f, `<!-- codex-review-state:v1 ${JSON.stringify({
    code_review: { commit_sha: HEAD, status: 'completed', has_unresolved_findings: false },
    security_review: {},
  })} -->`, { user: { id: claude.user_id, login: claude.login, type: 'Bot' } });
  const result = evaluate(f);
  assert.equal(result.review.state, 'success');
  assert.equal(result.review.provider, 'claude');
});


test('an in-progress ai-review-receipt stays pending', () => {
  const f = fixture();
  const cursor = { provider: 'cursor', app_id: 1210556, user_id: 206951365, login: 'cursor[bot]' };
  f.policy.reviewers = [f.policy.reviewer, cursor];
  rawComment(f, `<!-- ai-review-receipt:v1 ${JSON.stringify({
    review: { provider: 'cursor', commit_sha: HEAD, coverage: 'complete', unresolved_findings: false, status: 'in_progress' },
  })} -->`, { user: { id: cursor.user_id, login: cursor.login, type: 'Bot' } });
  const result = evaluate(f);
  assert.equal(result.review.state, 'pending');
  assert.equal(result.review.reason, 'review_running');
});

test('ai-review-receipt is accepted from any configured reviewer', () => {
  const f = fixture();
  const cursor = { provider: 'cursor', app_id: 1210556, user_id: 206951365, login: 'cursor[bot]' };
  f.policy.reviewers = [f.policy.reviewer, cursor];
  rawComment(f, `<!-- ai-review-receipt:v1 ${JSON.stringify({
    review: { provider: 'cursor', commit_sha: HEAD, coverage: 'complete', unresolved_findings: false },
  })} -->`, { user: { id: cursor.user_id, login: cursor.login, type: 'Bot' } });
  const result = evaluate(f);
  assert.equal(result.review.state, 'success');
  assert.equal(result.review.provider, 'cursor');
});

test('lint, type, architecture, and build config files require R2 clearing label', () => {
  const f = fixture();
  for (const cfg of ['.ruff.toml', 'ruff-shared.toml', 'pyrightconfig.json', '.importlinter', 'build.gradle', '.pre-commit-config.yaml']) {
    assert.equal(gate.pathTier(cfg, f.policy), 'R2', `${cfg} should be R2`);
  }
});

test('oversized source diff (>500 effective lines) escalates R1 to R2 while exempting prose and fixtures', () => {
  const f = fixture();
  const makePatch = count => Array.from({ length: count }, (_, i) => `+line_${i}`).join('\n');
  // 600 lines in prose + fixtures stays R1
  f.files = [
    { filename: 'src/app.py', status: 'modified', sha: 'a'.repeat(40), additions: 10, deletions: 0, patch: makePatch(10) },
    { filename: 'docs/guide.md', status: 'modified', sha: 'b'.repeat(40), additions: 600, deletions: 0, patch: makePatch(600) },
    { filename: 'tests/fixtures/sample.json', status: 'modified', sha: 'c'.repeat(40), additions: 600, deletions: 0, patch: makePatch(600) },
  ];
  assert.equal(gate.classify(f.files, 3, f.policy).tier, 'R1');

  // >500 effective source lines escalates to R2
  f.files = [
    { filename: 'src/app.py', status: 'modified', sha: 'a'.repeat(40), additions: 501, deletions: 0, patch: makePatch(501) },
  ];
  const risk = gate.classify(f.files, 1, f.policy);
  assert.equal(risk.tier, 'R2');
  assert.equal(risk.effectiveDiffLines, 501);
  assert.equal(risk.volumeEscalated, true);
  f.snapshot.files = f.files;
  f.snapshot.pr.changed_files = 1;
  const verdict = evaluate(f);
  assert.match(verdict.statuses.find(s => s.context === 'risk-gate').description, /diff volume exceeded/);
});

test('new non-test source file over max_r1_diff_lines escalates to R2', () => {
  const f = fixture();
  f.policy.max_r1_diff_lines = 100;
  const makePatch = count => Array.from({ length: count }, (_, i) => `+line_${i}`).join('\n');
  f.files = [
    { filename: 'src/monolith.py', status: 'added', sha: 'a'.repeat(40), additions: 101, deletions: 0, patch: makePatch(101) },
  ];
  const risk = gate.classify(f.files, 1, f.policy);
  assert.equal(risk.tier, 'R2');
  assert.equal(risk.newMonolith, true);
});

test('adding test-skip directives in test files escalates to R2', () => {
  const f = fixture();
  f.files = [
    {
      filename: 'tests/test_math.py',
      status: 'modified',
      sha: 'a'.repeat(40),
      additions: 1,
      deletions: 0,
      patch: '@@ -1,2 +1,3 @@\n+@pytest.mark.skip(reason="flaky")\n def test_add():\n     assert True',
    },
  ];
  assert.equal(gate.classify(f.files, 1, f.policy).tier, 'R2');

  // Removing a skip directive stays R1.
  f.files = [
    {
      filename: 'tests/test_math.py',
      status: 'modified',
      sha: 'b'.repeat(40),
      additions: 0,
      deletions: 1,
      patch: '@@ -1,3 +1,2 @@\n-@pytest.mark.skip(reason="flaky")\n def test_add():\n     assert True',
    },
  ];
  assert.equal(gate.classify(f.files, 1, f.policy).tier, 'R1');
});

test('env template files classify as R1 while real .env files classify as R2', () => {
  const f = fixture();
  for (const name of ['.env.example', '.env.sample', '.env.template', 'sub/.env.example']) {
    assert.equal(gate.pathTier(name, f.policy), 'R1', `${name} should stay R1`);
  }
  for (const name of ['.env', '.env.local', '.env.production', '.env.example.local', 'sub/.env.prod']) {
    assert.equal(gate.pathTier(name, f.policy), 'R2', `${name} should be R2`);
  }
});

test('require_clearing_label_on_r2: false allows AI-reviewed R2 PR without label while failing if AI review fails', () => {
  const f = fixture();
  f.policy.require_clearing_label_on_r2 = false;
  f.files = [
    { filename: 'src/auth/helper.py', status: 'modified', sha: 'a'.repeat(40), additions: 1, deletions: 0, patch: '+x = 1' },
  ];
  f.snapshot.files = f.files;
  f.snapshot.pr.changed_files = 1;
  receiptMarker(f);
  const passed = evaluate(f);
  const gateStatus = passed.statuses.find(s => s.context === 'risk-gate');
  assert.equal(gateStatus.state, 'success');
  assert.equal(gateStatus.description, 'R2: review verified');

  // If AI review is missing/failing, require_clearing_label_on_r2: false still blocks.
  const noReview = fixture();
  noReview.policy.require_clearing_label_on_r2 = false;
  noReview.files = f.files;
  noReview.snapshot.files = f.files;
  noReview.snapshot.pr.changed_files = 1;
  noReview.snapshot.comments = [];
  const blocked = evaluate(noReview);
  assert.equal(blocked.statuses.find(s => s.context === 'risk-gate').state, 'pending');

  // Explicit true still requires clearing label.
  const strict = fixture();
  strict.policy.require_clearing_label_on_r2 = true;
  strict.files = f.files;
  strict.snapshot.files = f.files;
  strict.snapshot.pr.changed_files = 1;
  receiptMarker(strict);
  const strictBlocked = evaluate(strict);
  assert.equal(strictBlocked.statuses.find(s => s.context === 'risk-gate').state, 'failure');
});

test('require_owner_approval_on_r2: true rejects agent-approved and requires owner-approved', () => {
  const agentOnly = receiptMarker(fixture({ path: 'config/app.json' }));
  agentOnly.policy.require_owner_approval_on_r2 = true;
  clearRecord(agentOnly, labelEvent(agentOnly, { name: 'agent-approved', actor: { id: 999, login: 'agent' } }));
  const denied = evaluate(agentOnly);
  assert.equal(denied.allowed, false);
  const deniedGate = denied.statuses.find(s => s.context === 'risk-gate');
  assert.equal(deniedGate.state, 'failure');
  assert.equal(deniedGate.description, 'R2: needs owner-approved');

  const ownerBound = receiptMarker(fixture({ path: 'config/app.json' }));
  ownerBound.policy.require_owner_approval_on_r2 = true;
  clearRecord(ownerBound, labelEvent(ownerBound));
  const accepted = evaluate(ownerBound);
  assert.equal(accepted.allowed, true);
  assert.equal(accepted.labels.applied, 'owner');
  assert.match(accepted.statuses.find(s => s.context === 'risk-gate').description, /cleared by owner-approved/);

  const conflict = fixture();
  conflict.policy.require_owner_approval_on_r2 = true;
  conflict.policy.require_clearing_label_on_r2 = false;
  assert.throws(() => gate.validatePolicy(conflict.policy), /Conflicting R2 clearing policy flags/);
});

test('multi-provider review: clean receipt from second provider cannot erase blocking findings from first', () => {
  const f = fixture();
  const deepseek = { provider: 'deepseek', app_id: 6076269, user_id: 266000001, login: 'cgl-ai-reviewer[bot]' };
  f.policy.reviewers = [f.policy.reviewer, deepseek];
  rawComment(f, `<!-- ai-review-receipt:v1 ${JSON.stringify({
    review: { provider: 'opencode', commit_sha: HEAD, status: 'completed', coverage: 'complete', unresolved_findings: true },
  })} -->\n- **[HIGH]** \`src/app.py\`: security bug`, {
    id: 101,
    updated_at: '2026-12-06T10:00:00Z',
    user: { id: f.policy.reviewer.user_id, login: f.policy.reviewer.login, type: 'Bot' },
  });
  rawComment(f, `<!-- ai-review-receipt:v1 ${JSON.stringify({
    review: { provider: 'deepseek', commit_sha: HEAD, status: 'completed', coverage: 'complete', unresolved_findings: false },
  })} -->\nLooks good.`, {
    id: 102,
    updated_at: '2026-12-06T10:02:00Z',
    user: { id: deepseek.user_id, login: deepseek.login, type: 'Bot' },
  });
  const blocked = evaluate(f);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.review.state, 'failure');
  assert.equal(blocked.review.reason, 'review_findings');
  assert.equal(blocked.review.comment_id, 101);

  // Failover case: primary posted on an OLD commit, fallback reviewed current HEAD cleanly -> passes.
  const failover = fixture();
  failover.policy.reviewers = [failover.policy.reviewer, deepseek];
  rawComment(failover, `<!-- ai-review-receipt:v1 ${JSON.stringify({
    review: { provider: 'opencode', commit_sha: 'b'.repeat(40), status: 'completed', coverage: 'complete', unresolved_findings: true },
  })} -->\n- **[HIGH]** \`src/app.py\`: old issue`, {
    id: 201,
    updated_at: '2026-12-06T09:00:00Z',
    user: { id: failover.policy.reviewer.user_id, login: failover.policy.reviewer.login, type: 'Bot' },
  });
  rawComment(failover, `<!-- ai-review-receipt:v1 ${JSON.stringify({
    review: { provider: 'deepseek', commit_sha: HEAD, status: 'completed', coverage: 'complete', unresolved_findings: false },
  })} -->\nFixed.`, {
    id: 202,
    updated_at: '2026-12-06T10:02:00Z',
    user: { id: deepseek.user_id, login: deepseek.login, type: 'Bot' },
  });
  const passed = evaluate(failover);
  assert.equal(passed.allowed, true);
  assert.equal(passed.review.state, 'success');
  assert.equal(passed.review.provider, 'deepseek');

  // Crashed running marker from primary does not block fresh completed fallback on the same head.
  const runningFailover = fixture();
  runningFailover.policy.reviewers = [runningFailover.policy.reviewer, deepseek];
  rawComment(runningFailover, `<!-- ai-review-receipt:v1 ${JSON.stringify({
    review: { provider: 'opencode', commit_sha: HEAD, status: 'in_progress', coverage: 'complete', unresolved_findings: false },
  })} -->`, {
    id: 301,
    updated_at: '2026-12-06T09:50:00Z',
    user: { id: runningFailover.policy.reviewer.user_id, login: runningFailover.policy.reviewer.login, type: 'Bot' },
  });
  rawComment(runningFailover, `<!-- ai-review-receipt:v1 ${JSON.stringify({
    review: { provider: 'deepseek', commit_sha: HEAD, status: 'completed', coverage: 'complete', unresolved_findings: false },
  })} -->`, {
    id: 302,
    updated_at: '2026-12-06T10:02:00Z',
    user: { id: deepseek.user_id, login: deepseek.login, type: 'Bot' },
  });
  const runningPassed = evaluate(runningFailover);
  assert.equal(runningPassed.allowed, true);
  assert.equal(runningPassed.review.state, 'success');
  assert.equal(runningPassed.review.provider, 'deepseek');

  // Expired receipt from primary does not block fresh completed fallback on the same head.
  const expiredFailover = fixture();
  expiredFailover.policy.reviewers = [expiredFailover.policy.reviewer, deepseek];
  rawComment(expiredFailover, `<!-- ai-review-receipt:v1 ${JSON.stringify({
    review: { provider: 'opencode', commit_sha: HEAD, status: 'completed', coverage: 'complete', unresolved_findings: false },
  })} -->`, {
    id: 401,
    updated_at: '2020-01-01T00:00:00Z',
    user: { id: expiredFailover.policy.reviewer.user_id, login: expiredFailover.policy.reviewer.login, type: 'Bot' },
  });
  rawComment(expiredFailover, `<!-- ai-review-receipt:v1 ${JSON.stringify({
    review: { provider: 'deepseek', commit_sha: HEAD, status: 'completed', coverage: 'complete', unresolved_findings: false },
  })} -->`, {
    id: 402,
    updated_at: '2026-12-06T10:02:00Z',
    user: { id: deepseek.user_id, login: deepseek.login, type: 'Bot' },
  });
  const expiredPassed = evaluate(expiredFailover);
  assert.equal(expiredPassed.allowed, true);
  assert.equal(expiredPassed.review.state, 'success');
  assert.equal(expiredPassed.review.provider, 'deepseek');
});

test('verified Dependabot patch/minor non-R2 update is exempt from AI review while major still waits', () => {
  const makeDep = (subject, semver) => {
    const f = fixture({ path: 'requirements.txt' });
    f.snapshot.pr.user = { id: 49699333, login: 'dependabot[bot]', type: 'Bot' };
    f.snapshot.pr.body = 'Bumps foo.';
    f.snapshot.dependabotPolicy = { files: ['requirements.txt'] };
    f.snapshot.commits = [{
      author: { login: 'dependabot[bot]' },
      committer: { login: 'web-flow' },
      commit: {
        message: `${subject}\n\n---\nupdated-dependencies:\n- dependency-name: foo\n  update-type: version-update:${semver}\n`,
        verification: { verified: true },
      },
    }];
    f.snapshot.comments = [];
    return f;
  };
  const patchRes = evaluate(makeDep('Bump foo from 1.2.3 to 1.2.4', 'semver-patch'));
  assert.equal(patchRes.allowed, true);
  assert.equal(patchRes.review.state, 'success');
  assert.equal(patchRes.review.reason, 'review_dependabot_exempt');

  const majorRes = evaluate(makeDep('Bump foo from 1.2.3 to 2.0.0', 'semver-major'));
  assert.equal(majorRes.allowed, false);
  assert.equal(majorRes.review.state, 'pending');

  const zeroMinorRes = evaluate(makeDep('Bump foo from 0.2.0 to 0.3.0', 'semver-minor'));
  assert.equal(zeroMinorRes.allowed, false);
  assert.equal(zeroMinorRes.review.state, 'pending');

  // Grouped all-patch update is always exempt (cannot cross 0.x minor boundary).
  const groupedPatch = makeDep('Bump the routine-updates group with 2 updates', 'semver-patch');
  groupedPatch.snapshot.commits[0].commit.message =
    'Bump the routine-updates group with 2 updates\n\n---\nupdated-dependencies:\n'
    + '- dependency-name: foo\n  update-type: version-update:semver-patch\n'
    + '- dependency-name: bar\n  update-type: version-update:semver-patch\n';
  const groupedPatchRes = evaluate(groupedPatch);
  assert.equal(groupedPatchRes.dependabot.update_type, 'patch');
  assert.equal(groupedPatchRes.allowed, true);
  assert.equal(groupedPatchRes.review.reason, 'review_dependabot_exempt');

  // Grouped patch + minor with verifiable non-0.x version transitions is exempt.
  const groupedDep = makeDep('Bump the routine-updates group with 2 updates', 'semver-patch');
  groupedDep.snapshot.commits[0].commit.message =
    'Bump the routine-updates group with 2 updates\n\nUpdates `foo` from 1.2.3 to 1.2.4\nUpdates `bar` from 2.1.0 to 2.2.0\n\n---\nupdated-dependencies:\n'
    + '- dependency-name: foo\n  update-type: version-update:semver-patch\n'
    + '- dependency-name: bar\n  update-type: version-update:semver-minor\n';
  const groupedRes = evaluate(groupedDep);
  assert.equal(groupedRes.dependabot.update_type, 'minor');
  assert.equal(groupedRes.allowed, true);
  assert.equal(groupedRes.review.reason, 'review_dependabot_exempt');

  // Grouped minor containing a 0.x breaking minor bump resolves to major (not exempt).
  const groupedZeroMinor = makeDep('Bump group with 0.x minor', 'semver-minor');
  groupedZeroMinor.snapshot.commits[0].commit.message =
    'Bump group with 0.x minor\n\nUpdates `foo` from 0.2.0 to 0.3.0\nUpdates `bar` from 1.1.0 to 1.1.1\n\n---\nupdated-dependencies:\n'
    + '- dependency-name: foo\n  update-type: version-update:semver-minor\n'
    + '- dependency-name: bar\n  update-type: version-update:semver-patch\n';
  const groupedZeroRes = evaluate(groupedZeroMinor);
  assert.equal(groupedZeroRes.dependabot.update_type, 'major');
  assert.equal(groupedZeroRes.allowed, false);
  assert.equal(groupedZeroRes.review.state, 'pending');

  // Grouped minor without explicit version transitions fails closed to unknown (not exempt).
  const groupedOpaqueMinor = makeDep('Bump group without version text', 'semver-minor');
  groupedOpaqueMinor.snapshot.commits[0].commit.message =
    'Bump group without version text\n\n---\nupdated-dependencies:\n'
    + '- dependency-name: foo\n  update-type: version-update:semver-patch\n'
    + '- dependency-name: bar\n  update-type: version-update:semver-minor\n';
  const groupedOpaqueRes = evaluate(groupedOpaqueMinor);
  assert.equal(groupedOpaqueRes.dependabot.update_type, 'unknown');
  assert.equal(groupedOpaqueRes.allowed, false);
  assert.equal(groupedOpaqueRes.review.state, 'pending');

  // Partial transitions (only patch dep printed, minor dep omitted) must still fail closed to unknown.
  const groupedPartialMinor = makeDep('Bump group partial transitions', 'semver-minor');
  groupedPartialMinor.snapshot.commits[0].commit.message =
    'Bump group partial transitions\n\nUpdates `bar` from 1.1.0 to 1.1.1\n\n---\nupdated-dependencies:\n'
    + '- dependency-name: foo\n  update-type: version-update:semver-minor\n'
    + '- dependency-name: bar\n  update-type: version-update:semver-patch\n';
  const groupedPartialRes = evaluate(groupedPartialMinor);
  assert.equal(groupedPartialRes.dependabot.update_type, 'unknown');
  assert.equal(groupedPartialRes.allowed, false);
  assert.equal(groupedPartialRes.review.state, 'pending');

  // Overlapping dependency name (`foobar`) must NOT satisfy minor dependency `foo`.
  const groupedOverlap = makeDep('Bump group overlapping names', 'semver-minor');
  groupedOverlap.snapshot.commits[0].commit.message =
    'Bump group overlapping names\n\nUpdates `foobar` from 1.1.0 to 1.1.1\n\n---\nupdated-dependencies:\n'
    + '- dependency-name: foo\n  update-type: version-update:semver-minor\n'
    + '- dependency-name: foobar\n  update-type: version-update:semver-patch\n';
  const groupedOverlapRes = evaluate(groupedOverlap);
  assert.equal(groupedOverlapRes.dependabot.update_type, 'unknown');
  assert.equal(groupedOverlapRes.allowed, false);

  // Mixed grouped block where one dependency lacks update-type must fail closed to unknown.
  const groupedMissingKind = makeDep('Bump group with incomplete entry', 'semver-patch');
  groupedMissingKind.snapshot.commits[0].commit.message =
    'Bump group with incomplete entry\n\n---\nupdated-dependencies:\n'
    + '- dependency-name: foo\n  update-type: version-update:semver-patch\n'
    + '- dependency-name: mystery\n';
  const groupedMissingKindRes = evaluate(groupedMissingKind);
  assert.equal(groupedMissingKindRes.dependabot.update_type, 'unknown');
  assert.equal(groupedMissingKindRes.allowed, false);

  // Missing update-type lines in updated-dependencies block fails closed to unknown.
  const emptyDep = makeDep('Bump something', 'semver-patch');
  emptyDep.snapshot.commits[0].commit.message = 'Bump something\n\n---\nupdated-dependencies:\n- dependency-name: foo\n';
  const emptyRes = evaluate(emptyDep);
  assert.equal(emptyRes.dependabot.update_type, 'unknown');
  assert.equal(emptyRes.allowed, false);

  // Grouped update containing any major entry still requires AI review.
  const groupedMajor = makeDep('Bump group with major', 'semver-patch');
  groupedMajor.snapshot.commits[0].commit.message =
    'Bump group with major\n\n---\nupdated-dependencies:\n'
    + '- dependency-name: foo\n  update-type: version-update:semver-patch\n'
    + '- dependency-name: bar\n  update-type: version-update:semver-major\n';
  const groupedMajorRes = evaluate(groupedMajor);
  assert.equal(groupedMajorRes.dependabot.update_type, 'major');
  assert.equal(groupedMajorRes.allowed, false);
  assert.equal(groupedMajorRes.review.state, 'pending');

  // R2 Dependabot change (e.g., repo-configured r2_paths file) is NOT exempt from AI review.
  const r2Dep = makeDep('Bump foo from 1.2.3 to 1.2.4', 'semver-patch');
  r2Dep.snapshot.files = [
    ...r2Dep.snapshot.files,
    { filename: 'scripts/check_deps.py', status: 'modified', sha: 'b'.repeat(40), additions: 1, deletions: 1, patch: '-x = 1\n+x = 2' },
  ];
  r2Dep.snapshot.pr.changed_files = 2;
  const r2Res = evaluate(r2Dep);
  assert.equal(r2Res.dependabot.detected, true);
  assert.equal(r2Res.dependabot.update_type, 'patch');
  assert.equal(r2Res.tier, 'R2');
  assert.equal(r2Res.allowed, false);
  assert.equal(r2Res.review.state, 'pending');

  // Pre-existing blocking reviewer finding on a patch Dependabot PR still blocks.
  const blockedDep = makeDep('Bump foo from 1.2.3 to 1.2.4', 'semver-patch');
  rawComment(blockedDep, `<!-- ai-review-receipt:v1 ${JSON.stringify({
    review: { provider: 'deepseek', commit_sha: HEAD, status: 'completed', coverage: 'complete', unresolved_findings: true },
  })} -->\n- **[HIGH]** \`requirements.txt\`: vulnerable version`, {
    id: 501,
    updated_at: '2026-12-06T10:02:00Z',
    user: { id: blockedDep.policy.reviewer.user_id, login: blockedDep.policy.reviewer.login, type: 'Bot' },
  });
  const blockedDepRes = evaluate(blockedDep);
  assert.equal(blockedDepRes.allowed, false);
  assert.equal(blockedDepRes.review.state, 'failure');
  assert.equal(blockedDepRes.review.reason, 'review_findings');
});

test('owner_approval_paths narrows owner-approved to redline paths while keeping core workflow/secret/test-skip redlines', () => {
  // Non-redline R2 file (config/ui_settings.json) can clear with agent-approved when owner_approval_paths is scoped.
  const uiSettings = receiptMarker(fixture({ path: 'web/ui_settings.json' }));
  uiSettings.policy.require_owner_approval_on_r2 = true;
  uiSettings.policy.owner_approval_paths = ['execution/', 'risk/'];
  clearRecord(uiSettings, labelEvent(uiSettings, { name: 'agent-approved', actor: { id: 999, login: 'agent' } }));
  const uiRes = evaluate(uiSettings);
  assert.equal(uiRes.tier, 'R2');
  assert.equal(uiRes.allowed, true);
  assert.equal(uiRes.labels.applied, 'agent');

  // Redline path (execution/order_router.py) still rejects agent-approved and requires owner-approved.
  const execChange = receiptMarker(fixture({ path: 'execution/order_router.py' }));
  execChange.policy.require_owner_approval_on_r2 = true;
  execChange.policy.owner_approval_paths = ['execution/', 'risk/'];
  clearRecord(execChange, labelEvent(execChange, { name: 'agent-approved', actor: { id: 999, login: 'agent' } }));
  const execRes = evaluate(execChange);
  assert.equal(execRes.allowed, false);
  assert.equal(execRes.statuses.find(s => s.context === 'risk-gate').description, 'R2: needs owner-approved');

  // Core workflow path always remains a redline even if not listed in owner_approval_paths.
  const wfChange = receiptMarker(fixture({ path: '.github/workflows/ci.yml' }));
  wfChange.policy.require_owner_approval_on_r2 = true;
  wfChange.policy.owner_approval_paths = ['execution/'];
  clearRecord(wfChange, labelEvent(wfChange, { name: 'agent-approved', actor: { id: 999, login: 'agent' } }));
  assert.equal(evaluate(wfChange).allowed, false);

  // Test-skip directive always remains a redline even with scoped owner_approval_paths.
  const skipChange = receiptMarker(fixture({ path: 'tests/test_app.py' }));
  skipChange.snapshot.files[0].patch = '@@ -1 +1,2 @@\n+import pytest\n+@pytest.mark.skip(reason="flaky")';
  skipChange.snapshot.files[0].additions = 2;
  skipChange.snapshot.files[0].deletions = 0;
  skipChange.policy.require_owner_approval_on_r2 = true;
  skipChange.policy.owner_approval_paths = ['execution/'];
  clearRecord(skipChange, labelEvent(skipChange, { name: 'agent-approved', actor: { id: 999, login: 'agent' } }));
  assert.equal(evaluate(skipChange).allowed, false);

  // Core governance tooling, CODEOWNERS, real .env, secret material, and unlisted owner_approval_paths
  // always escalate to R2 and reject agent-approved even when not listed in r2_paths.
  for (const redlinePath of [
    'pr-governance/scripts/gate.cjs',
    'governance/merge_gate.py',
    'CODEOWNERS',
    '.env.production',
    'certs/prod.key',
    'custom_core/ledger.py',
  ]) {
    const f = receiptMarker(fixture({ path: redlinePath }));
    f.policy.r2_paths = [];
    f.policy.require_owner_approval_on_r2 = true;
    f.policy.owner_approval_paths = ['custom_core/'];
    clearRecord(f, labelEvent(f, { name: 'agent-approved', actor: { id: 999, login: 'agent' } }));
    const res = evaluate(f);
    assert.equal(res.tier, 'R2', `${redlinePath} must escalate to R2`);
    assert.equal(res.allowed, false, `${redlinePath} must reject agent-approved`);
    assert.equal(res.statuses.find(s => s.context === 'risk-gate').description, 'R2: needs owner-approved');
  }
});

test('isBaseDriftRelevant ignores sibling/doc/policy commits and fails closed on overlap or build manifests', () => {
  const prFiles = [{ filename: 'src/life/feature.ts', status: 'modified' }, { filename: 'tests/test_a.py', status: 'modified' }];
  const drift = (files, extra = {}) => gate.isBaseDriftRelevant({
    baseCompare: { status: 'ahead', files: files.map(filename => ({ filename })) }, prFiles, ...extra,
  });
  for (const ok of [['.github/workflows/risk-gate.yml'], ['README.md', 'src/study/view.ts'],
    ['src/life/helper.ts', 'tests/test_b.py'], ['.github/governance/policy.json', 'AGENTS.md']]) {
    assert.equal(drift(ok), false);
  }
  for (const bad of [['src/life/feature.ts'], ['package.json'], ['governance/merge_gate.py']]) {
    assert.equal(drift(bad), true);
  }
  assert.equal(drift(['src/shared/core.ts'], { policy: { shared_module_paths: ['src/shared/'] } }), true);
  assert.equal(drift(['.github/workflows/risk-gate.yml'], { prFiles: [{ filename: '.github/workflows/risk-gate.yml' }] }), true);
  assert.equal(gate.isBaseDriftRelevant({ baseCompare: { status: 'diverged', files: [{ filename: 'README.md' }] }, prFiles }), true);
  assert.equal(gate.isBaseDriftRelevant({ baseCompare: { status: 'ahead', files: [] }, prFiles }), true);
  assert.equal(gate.isBaseDriftRelevant({ baseCompare: null, prFiles }), true);
});

test('omitted ai_review passes missing or unusable evidence without suppressing nudges', () => {
  for (const f of [fixture(), receiptMarker(fixture(), {}, { updated: -720000 }),
    receiptMarker(fixture(), { commit_sha: BASE }), receiptMarker(fixture(), { status: 'running' }),
    receiptMarker(fixture(), { coverage: 'partial' }), rawComment(fixture(), '<!-- ai-review-receipt:v1 ? -->')]) {
    delete f.policy.ai_review;
    assert.notEqual(gate.reviewerEvidence(f.snapshot, f.policy, NOW).state, 'success');
    const result = evaluate(f);
    assert.equal(result.allowed, true);
    assert.deepEqual(result.statuses[1], { context: 'ai-review', state: 'success', description: 'no receipt (advisory)' });
  }
});

test('advisory aggregates current findings and ignores unresolved reviewer threads', () => {
  const f = thread(receiptMarker(fixture(), { unresolved_findings: true, findings: [{ severity: 'P3' }, { severity: 'P0' }] }));
  f.policy.ai_review = 'advisory';
  const other = { ...f.policy.reviewer, user_id: 303, app_id: 3, login: 'other[bot]' };
  f.policy.reviewers = [f.policy.reviewer, other];
  rawComment(f, `<!-- ai-review-receipt:v1 ${JSON.stringify({ review: {
    commit_sha: HEAD, coverage: 'complete', unresolved_findings: 3, max_severity: 'P2',
  } })} -->`, { user: { login: other.login, id: other.user_id } });
  const result = evaluate(f);
  assert.equal(result.allowed, true);
  assert.deepEqual(result.blocking_findings, []);
  assert.match(result.statuses[1].description, /5 finding.*P0.*advisory/);
});

for (const mode of ['advisory', 'required']) {
  test(`${mode} preserves R2 owner binding and template checks`, () => {
    const f = fixture({ path: '.github/workflows/ci.yml' });
    f.policy.ai_review = mode;
    f.policy.require_owner_approval_on_r2 = true;
    clearRecord(f, labelEvent(f, { name: 'agent-approved', actor: { id: 999, login: 'agent' } }));
    assert.equal(evaluate(f).allowed, false);
    clearRecord(f, labelEvent(f));
    assert.equal(evaluate(f).allowed, mode === 'advisory');
    receiptMarker(f, {}, { updated: -720000 });
    assert.equal(evaluate(f).allowed, mode === 'advisory');
    receiptMarker(f, { unresolved_findings: 1, max_severity: 'P0' });
    assert.equal(evaluate(f).allowed, mode === 'advisory');
    f.snapshot.pr.body = '';
    assert.equal(evaluate(f).allowed, false);
  });
}

test('advisory counts markdown findings when the marker only flags them', () => {
  const f = receiptMarker(fixture(), { unresolved_findings: true });
  f.policy.ai_review = 'advisory';
  f.snapshot.comments[0].body += '- **[LOW]** nit\n- **[P0]** urgent';
  assert.match(evaluate(f).review.description, /2 finding.*P0/);
  const clean = receiptMarker(fixture());
  clean.policy.ai_review = 'advisory';
  assert.equal(evaluate(clean).review.description, '0 findings (advisory)');
});

// Run auxiliary suites registered here alongside test-gate.cjs.
require('./test-carry-forward.cjs');
require('./test-hardening.cjs');

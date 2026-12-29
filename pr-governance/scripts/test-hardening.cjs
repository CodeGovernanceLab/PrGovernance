'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const gate = require('./gate.cjs');
const { fixture, receiptMarker, labelEvent, clearRecord, POLICY_SHA, NOW } = require('./fixtures.cjs');

const evaluate = f => gate.evaluate(f.snapshot, f.policy, POLICY_SHA, NOW);

test('block-severe passes without receipt or on mild findings, but blocks on severe findings', () => {
  const missing = fixture({ path: 'src/app.js' });
  missing.policy.ai_review = 'block-severe';
  const missingRes = evaluate(missing);
  assert.equal(missingRes.allowed, true);
  assert.equal(missingRes.statuses[1].state, 'success');
  assert.equal(missingRes.statuses[1].description, 'no receipt (block-severe)');

  const mild = receiptMarker(fixture({ path: 'src/app.js' }), { unresolved_findings: 1, max_severity: 'P2' });
  mild.policy.ai_review = 'block-severe';
  assert.equal(evaluate(mild).allowed, true);
  assert.equal(evaluate(mild).review.reason, 'review_advisory');

  const severe = receiptMarker(fixture({ path: 'src/app.js' }), { unresolved_findings: 1, max_severity: 'P1' });
  severe.policy.ai_review = 'block-severe';
  const severeRes = evaluate(severe);
  assert.equal(severeRes.allowed, false);
  assert.equal(severeRes.reason, 'review_findings');
  assert.equal(severeRes.statuses[1].state, 'failure');

  const clean = receiptMarker(fixture({ path: 'src/app.js' }));
  clean.policy.ai_review = 'block-severe';
  assert.equal(evaluate(clean).allowed, true);
  assert.equal(evaluate(clean).review.reason, 'review_complete');
});

test('r2_paths supports single-segment * and multi-segment ** globs while rejecting invalid glob syntax', () => {
  const basePolicy = { ...fixture().policy,
    r2_paths: ['Dockerfile*', 'docker-compose*.yml', 'nginx/**', 'scripts/**', 'site/**/*.js'] };
  assert.deepEqual(gate.validatePolicy(basePolicy), basePolicy);
  assert.equal(gate.pathTier('Dockerfile', basePolicy), 'R2');
  assert.equal(gate.pathTier('Dockerfile.prod', basePolicy), 'R2');
  assert.equal(gate.pathTier('docker-compose.prod.yml', basePolicy), 'R2');
  assert.equal(gate.pathTier('nginx/default.conf', basePolicy), 'R2');
  assert.equal(gate.pathTier('nginx/conf.d/app.conf', basePolicy), 'R2');
  assert.equal(gate.pathTier('nginx', basePolicy), 'R1');
  assert.equal(gate.pathTier('scripts/deploy.sh', basePolicy), 'R2');
  assert.equal(gate.pathTier('site/app.js', basePolicy), 'R2');
  assert.equal(gate.pathTier('site/assets/app.js', basePolicy), 'R2');
  assert.equal(gate.pathTier('site/README.md', basePolicy), 'R1');
  for (const bad of ['foo?bar', 'foo[0].js', 'foo**bar', 'foo/***']) {
    assert.throws(() => gate.validatePolicy({ ...basePolicy, r2_paths: [bad] }), /Invalid r2_paths rule/);
  }
});

test('completeTemplate accepts explicit no-AI declarations only for the AI section', () => {
  for (const aiText of ['None', 'No', 'No AI used.', 'N/A', '无', '未使用', '未使用 AI', 'Human only']) {
    assert.equal(
      gate.completeTemplate(`## AI assistance\n${aiText}\n## What changed\nFix bug.\n## How verified\nUnit tests pass.`),
      true, `expected "${aiText}" to satisfy AI section`);
  }
  assert.equal(gate.completeTemplate('## AI assistance\nTODO\n## What changed\nFix bug.\n## How verified\nTests pass.'), false);
  assert.equal(gate.completeTemplate('## AI assistance\nNone\n## What changed\n无\n## How verified\nTests pass.'), false);
  assert.equal(gate.completeTemplate('## AI assistance\nNone\n## What changed\nFix bug.\n## How verified\nN/A'), false);
});

test('a verified Dependabot action repin needs no template but keeps its risk tier', () => {
  const commits = [{ sha: '1'.repeat(40), author: { login: 'dependabot[bot]' }, committer: { login: 'web-flow' },
    parents: [{ sha: 'b'.repeat(40) }], commit: { verification: { verified: true } } }];
  const oldRef = `actions/checkout@${'2'.repeat(40)} # v7.0.0`;
  const newRef = `actions/checkout@${'3'.repeat(40)} # v7.0.1`;
  const workflow = (before, after, extra = {}) => ({ filename: '.github/workflows/docs-check.yml', status: 'modified',
    sha: 'd'.repeat(40), additions: 1, deletions: 1, patch: `@@ -9 +9 @@\n-${before}\n+${after}`, ...extra });
  const check = (files, user = { id: 49699333, login: 'dependabot[bot]', type: 'Bot' }) => {
    const f = fixture({ files, commits, body: 'Bumps the actions group with 1 update.' });
    f.snapshot.pr.user = user;
    return evaluate(receiptMarker(f));
  };
  const repin = workflow(`      - uses: ${oldRef}`, `      - uses: ${newRef}`);
  const exempt = check([repin]);
  assert.equal(exempt.template.exempt, true);
  assert.equal(exempt.tier, 'R2');
  assert.equal(exempt.allowed, false);
  assert.equal(exempt.reason, 'clearing_label_required');
  const lockfile = { ...repin, filename: 'package-lock.json', patch: '@@ -1 +1 @@\n-old\n+new' };
  assert.equal(check([repin, lockfile]).template.exempt, true);

  for (const file of [
    workflow(`      - uses: ${oldRef}`, '      - uses: actions/checkout@v8'),
    workflow(`      - uses: ${oldRef}`, `      - uses: evil/checkout@${'3'.repeat(40)}`),
    workflow('    permissions: {}', '    permissions: write-all'),
    { ...repin, additions: 2 },
    { ...repin, status: 'renamed', previous_filename: '.github/workflows/old.yml' },
    { ...repin, filename: 'src/view.js' },
  ]) {
    if (file.additions === 2) assert.throws(() => check([file]), /Incomplete patch/);
    else assert.equal(check([file]).template.ok, false, file.patch);
  }
  assert.equal(check([repin], { id: 7, login: 'someone', type: 'User' }).template.ok, false);
});

test('a workflow or policy change clears with the Coordinator label, and only with that one', () => {
  const [oldSha, newSha] = ['1'.repeat(40), '2'.repeat(40)];
  const run = ({ added = [`      - uses: actions/checkout@${newSha} # v7`], coordinator = 999, actor = 999,
    label = 'agent-approved', scoped = ['.github/workflows/', '.github/governance/'], path = '.github/workflows/deploy.yml' } = {}) => {
    const f = receiptMarker(fixture({ path }));
    Object.assign(f.snapshot.files[0], { additions: added.length, deletions: 1,
      patch: ['@@ -5 +5 @@', `-      - uses: actions/checkout@${oldSha} # v6`, ...added.map(line => `+${line}`)].join('\n') });
    f.policy.require_owner_approval_on_r2 = true;
    if (scoped) f.policy.owner_approval_paths = scoped;
    if (coordinator) f.policy.coordinator = { user_id: coordinator, login: 'coordinator[bot]' };
    if (label) clearRecord(f, labelEvent(f, { name: label, actor: { id: actor, login: 'coordinator[bot]' } }));
    return evaluate(f);
  };
  assert.equal(run().allowed, true);
  assert.equal(run().tier, 'R2');
  assert.equal(run({ label: null }).allowed, false);
  assert.equal(run({ actor: 5 }).allowed, false);
  assert.equal(run({ coordinator: null }).allowed, false);
  assert.equal(run({ scoped: null }).allowed, false);
  // What the change does is the Coordinator's decision, so without its label nothing of this clears.
  const edit = { added: [`      - uses: actions/checkout@${newSha}`, '      - run: npm test'] };
  assert.equal(run(edit).allowed, true);
  assert.equal(run({ ...edit, path: '.github/governance/policy.json' }).allowed, true);
  assert.equal(run({ ...edit, label: null }).allowed, false);
  assert.equal(run({ ...edit, actor: 5 }).allowed, false);
  assert.equal(run({ ...edit, coordinator: null }).allowed, false);
  assert.equal(run({ ...edit, scoped: ['.github/workflows/deploy.yml'] }).allowed, false);
  for (const path of ['.github/CODEOWNERS', 'governance/policy.json', 'pr-governance/action.yml', '.env', 'certs/a.pem']) {
    assert.equal(run({ ...edit, path }).allowed, false, path);
  }
});

test('shared_module_paths validates through validatePolicy and schema declares latest autoland fields', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const basePolicy = { ...fixture().policy, shared_module_paths: ['src/shared/', 'src/core.ts'] };
  assert.deepEqual(gate.validatePolicy(basePolicy), basePolicy);
  assert.throws(() => gate.validatePolicy({ ...basePolicy, shared_module_paths: ['/abs/path'] }), /Invalid shared_module_paths rule/);
  assert.throws(() => gate.validatePolicy({ ...basePolicy, shared_module_paths: ['../escape'] }), /Invalid shared_module_paths rule/);
  assert.throws(() => gate.validatePolicy({ ...basePolicy, shared_module_paths: ['src/a/', 'src/a/'] }), /Duplicate rule in shared_module_paths/);
  assert.throws(() => gate.validatePolicy({ ...basePolicy, shared_module_paths: 'src/shared/' }), /Invalid shared_module_paths/);

  const schema = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'policy.schema.json'), 'utf8'));
  assert.ok(schema.properties.shared_module_paths);
  const autolandProps = schema.properties.autoland.properties;
  for (const field of [
    'auto_pins', 'auto_workflows', 'auto_code_paths', 'deploy_paths', 'merge_deploys_urgency', 'red_paths',
    'funds_path_repo', 'funds_paths', 'unattended_funds_deny_paths', 'required_checks',
    'trusted_actions', 'merge_queue', 'closed_branch_grace_days', 'ci_wait_timeout_hours',
    'ai_review_followup_wait_minutes', 'timers', 'ops_dispatch', 'ops_toggle',
  ]) {
    assert.ok(autolandProps[field], `missing autoland schema property: ${field}`);
  }
});

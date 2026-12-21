'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const gate = require('./gate.cjs');
const { fixture, receiptMarker, POLICY_SHA, NOW } = require('./fixtures.cjs');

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

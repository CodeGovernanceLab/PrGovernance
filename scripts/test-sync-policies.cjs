'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('./sync-policies.mjs');

test('applying a tier keeps every field the script does not own', async () => {
  const { applyTier } = await load();
  const policy = {
    version: 'pr-governance/v3',
    mode: 'enforce',
    r2_paths: ['config/**'],
    max_evidence_age_hours: 168,
  };
  const next = applyTier(policy, {
    blocking_severity: 'P2',
    block_unresolved_threads: true,
    require_clearing_label_on_r2: true,
    require_owner_approval_on_r2: true,
  });
  assert.deepEqual(next, {
    ...policy,
    blocking_severity: 'P2',
    block_unresolved_threads: true,
    require_clearing_label_on_r2: true,
    require_owner_approval_on_r2: true,
  });
  assert.deepEqual(policy.r2_paths, ['config/**'], 'the input is not mutated');
});

test('a repository already on its tier is recognised', async () => {
  const { sameTier } = await load();
  const tier = {
    blocking_severity: 'P1',
    block_unresolved_threads: false,
    require_clearing_label_on_r2: true,
    require_owner_approval_on_r2: false,
  };
  assert.equal(sameTier({ ...tier }, tier), true);
  assert.equal(sameTier({ ...tier, blocking_severity: 'P2' }, tier), false);
  assert.equal(sameTier({}, tier), false);
});

test('the manifest gives every repository a documented tier', () => {
  const manifest = require('./policy-tiers.json');
  for (const [repo, tier] of Object.entries(manifest.repositories)) {
    assert.ok(manifest.tiers[tier], `${repo} names an unknown tier`);
    assert.match(repo, /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/);
    assert.match(manifest.tiers[tier].blocking_severity, /^P[0-3]$/);
    assert.equal(typeof manifest.tiers[tier].block_unresolved_threads, 'boolean');
    assert.equal(typeof manifest.tiers[tier].require_clearing_label_on_r2, 'boolean');
    assert.equal(typeof manifest.tiers[tier].require_owner_approval_on_r2, 'boolean');
  }
  assert.ok(Object.keys(manifest.repositories).length >= 40);
});

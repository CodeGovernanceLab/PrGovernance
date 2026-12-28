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
    assert.equal(manifest.tiers[tier].ai_review, 'advisory');
  }
  assert.ok(Object.keys(manifest.repositories).length >= 34);
});

test('extractRiskGatePin and isPinAtLeast guard against outdated PrGovernance pins', async () => {
  const { extractRiskGatePin, isPinAtLeast, MIN_POLICY_PIN_SHA } = await load();
  assert.equal(
    extractRiskGatePin(`uses: CodeGovernanceLab/PrGovernance/pr-governance@${MIN_POLICY_PIN_SHA} # v1`),
    MIN_POLICY_PIN_SHA,
  );
  assert.equal(extractRiskGatePin('uses: actions/checkout@abc'), null);

  const otherSha = 'c'.repeat(40);
  assert.equal(isPinAtLeast(MIN_POLICY_PIN_SHA, MIN_POLICY_PIN_SHA, 'behind'), true);
  assert.equal(isPinAtLeast(otherSha, MIN_POLICY_PIN_SHA, 'identical'), true);
  assert.equal(isPinAtLeast(otherSha, MIN_POLICY_PIN_SHA, 'ahead'), true);
  assert.equal(isPinAtLeast(otherSha, MIN_POLICY_PIN_SHA, 'behind'), false);
  assert.equal(isPinAtLeast(otherSha, MIN_POLICY_PIN_SHA, 'diverged'), false);
  assert.equal(isPinAtLeast('v1', MIN_POLICY_PIN_SHA, 'ahead'), false);
  assert.equal(isPinAtLeast(null, MIN_POLICY_PIN_SHA, ''), false);
});

test('findOpenPolicyPr skips repositories with an existing open policy-tier PR', async () => {
  const { findOpenPolicyPr } = await load();
  assert.deepEqual(
    findOpenPolicyPr([{ number: 27, head: { ref: 'chore/policy-tier' } }]),
    { number: 27, head: { ref: 'chore/policy-tier' } },
  );
  assert.equal(findOpenPolicyPr([{ number: 28, head: { ref: 'chore/pin-prgovernance-ba2d1010' } }]), null);
  assert.equal(findOpenPolicyPr([]), null);
});

test('a sync never switches an approval rule off and keeps an explicit review mode', async () => {
  const { applyTier, sameTier } = await load();
  const relaxed = { blocking_severity: 'P1', block_unresolved_threads: false,
    require_clearing_label_on_r2: false, require_owner_approval_on_r2: false };
  const policy = { ...relaxed, require_clearing_label_on_r2: true, require_owner_approval_on_r2: true, ai_review: 'required' };
  assert.deepEqual(applyTier(policy, relaxed), policy);
  assert.equal(sameTier(policy, relaxed), true);
  const { require_clearing_label_on_r2: _omitted, ...implicit } = policy;
  const synced = applyTier(implicit, relaxed);
  assert.equal(synced.require_clearing_label_on_r2, true);
  const gate = require('../pr-governance/scripts/gate.cjs');
  const { fixture } = require('../pr-governance/scripts/fixtures.cjs');
  const base = fixture().policy;
  gate.validatePolicy({ ...base, ...synced, ai_review: 'block-severe' });
  assert.equal(applyTier({ ...relaxed }, { ...relaxed, require_owner_approval_on_r2: true }).require_owner_approval_on_r2, true);
  assert.equal(applyTier({ ...relaxed }, { ...relaxed, ai_review: 'block-severe' }).ai_review, 'block-severe');
});

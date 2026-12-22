'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

// The script is ESM because it calls execFileSync at import time only under
// main; the parser is pure, so the test imports it dynamically.
const load = () => import('./sync-pins.mjs');

test('every reference to the action is found, not only full SHAs', async () => {
  const { pinnedRefs } = await load();
  const body = [
    'steps:',
    '  - uses: CodeGovernanceLab/PrGovernance/pr-governance@' + 'a'.repeat(40),
    '  - uses: CodeGovernanceLab/PrGovernance/pr-governance@v3',
    '  - uses: CodeGovernanceLab/PrGovernance/.github/workflows/gitleaks.yml@main',
    '  - uses: actions/checkout@v4',
  ].join('\n');
  assert.deepEqual(pinnedRefs(body), ['a'.repeat(40), 'v3', 'main']);
});

test('the manifest lists repositories from all four organizations', () => {
  const manifest = require('./repos.json');
  const orgs = new Set(manifest.repositories.map(entry => entry.split('/')[0]));
  assert.deepEqual([...orgs].sort(), ['CodeGovernanceLab', 'GdeiAssistant', 'Pigbibi', 'QuantStrategyLab']);
  for (const entry of manifest.repositories) {
    assert.match(entry, /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/);
  }
});

test('findConflictingGovernancePr defers when an open retire-* PR exists', async () => {
  const { findConflictingGovernancePr } = await load();
  const target = 'chore/pin-prgovernance-04fe02de';
  assert.equal(findConflictingGovernancePr([
    { number: 10, head: { ref: target } },
    { number: 11, head: { ref: 'feat/unrelated' } },
  ], target), null);
  const found = findConflictingGovernancePr([
    { number: 12, head: { ref: 'chore/retire-legacy-review' } },
  ], target);
  assert.equal(found?.number, 12);
});

test('parseExtraRepos collects repeatable --repo targets for private or ad-hoc sync', async () => {
  const { parseExtraRepos } = await load();
  assert.deepEqual(
    parseExtraRepos(['--sha', 'a'.repeat(40), '--repo', 'OrgA/PrivateOne', '--dry-run', '--repo', 'OrgB/PrivateTwo']),
    ['OrgA/PrivateOne', 'OrgB/PrivateTwo'],
  );
  assert.deepEqual(parseExtraRepos(['--sha', 'a'.repeat(40)]), []);
});

test('an update changes the governance reference only', async () => {
  const { replacePins } = await load();
  const sha = 'c'.repeat(40);
  const body = ref => [
    'on:', '  push:', '    branches: [main]', 'steps:',
    `  - uses: CodeGovernanceLab/PrGovernance/pr-governance@${ref}`,
    '  - uses: actions/checkout@main',
  ].join('\n');
  assert.equal(replacePins(body('main'), sha), body(sha));
  assert.equal(replacePins(body(sha), sha), body(sha));
});

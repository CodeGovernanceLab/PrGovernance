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
    '  - uses: Pigbibi/PrGovernance/pr-governance@' + 'a'.repeat(40),
    '  - uses: Pigbibi/PrGovernance/pr-governance@v3',
    '  - uses: Pigbibi/PrGovernance/.github/workflows/gitleaks.yml@main',
    '  - uses: actions/checkout@v4',
  ].join('\n');
  assert.deepEqual(pinnedRefs(body), ['a'.repeat(40), 'v3', 'main']);
});

test('the manifest lists repositories from all three organizations', () => {
  const manifest = require('./repos.json');
  const orgs = new Set(manifest.repositories.map(entry => entry.split('/')[0]));
  assert.deepEqual([...orgs].sort(), ['GdeiAssistant', 'Pigbibi', 'QuantStrategyLab']);
  for (const entry of manifest.repositories) {
    assert.match(entry, /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/);
  }
});

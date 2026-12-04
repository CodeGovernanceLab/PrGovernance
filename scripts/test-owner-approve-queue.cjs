'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('./owner-approve-queue.mjs');

test('filterPendingOwnerPrs selects only PRs with green AI review/CI awaiting owner-approved', async () => {
  const { filterPendingOwnerPrs } = await load();
  const sample = [
    {
      repo: 'Pigbibi/TelegramAgentBot',
      number: 263,
      title: 'chore(config): update model',
      url: 'https://github.com/Pigbibi/TelegramAgentBot/pull/263',
      state: 'OPEN',
      labels: [{ name: 'agent-approved' }],
      statusCheckRollup: [
        { context: 'ai-review', state: 'SUCCESS' },
        { context: 'risk-gate', state: 'FAILURE' },
        { name: 'check (3.12)', conclusion: 'SUCCESS' },
        { name: 'Optional check', conclusion: 'SKIPPED' },
      ],
    },
    {
      repo: 'QuantStrategyLab/QuantRuntimeSettings',
      number: 1308,
      title: 'ci still running',
      url: 'https://github.com/QuantStrategyLab/QuantRuntimeSettings/pull/1308',
      state: 'OPEN',
      labels: [],
      statusCheckRollup: [
        { context: 'ai-review', state: 'SUCCESS' },
        { context: 'risk-gate', state: 'FAILURE' },
        { name: 'js', conclusion: '', status: 'IN_PROGRESS' },
      ],
    },
    {
      repo: 'QuantStrategyLab/QuantRuntimeSettings',
      number: 1306,
      title: 'needs fix',
      url: 'https://github.com/QuantStrategyLab/QuantRuntimeSettings/pull/1306',
      state: 'OPEN',
      labels: [{ name: 'agent:needs-fix' }],
      statusCheckRollup: [
        { context: 'ai-review', state: 'FAILURE' },
        { context: 'risk-gate', state: 'FAILURE' },
      ],
    },
    {
      repo: 'Pigbibi/TelegramAgentBot',
      number: 264,
      title: 'already approved',
      url: 'https://github.com/Pigbibi/TelegramAgentBot/pull/264',
      state: 'OPEN',
      labels: [{ name: 'owner-approved' }],
      statusCheckRollup: [
        { context: 'ai-review', state: 'SUCCESS' },
        { context: 'risk-gate', state: 'FAILURE' },
      ],
    },
  ];

  assert.deepEqual(filterPendingOwnerPrs(sample), [
    {
      repo: 'Pigbibi/TelegramAgentBot',
      number: 263,
      title: 'chore(config): update model',
      url: 'https://github.com/Pigbibi/TelegramAgentBot/pull/263',
    },
  ]);
});

test('owner-approve-queue refuses --approve without interactive TTY', async () => {
  const { main } = await load();
  let err = '';
  const code = await main(['--approve'], {
    stdin: { isTTY: false },
    stdout: { isTTY: false, write: () => {} },
    stderr: { write: s => { err += s; } },
  });
  assert.equal(code, 2);
  assert.match(err, /interactive TTY/i);
});

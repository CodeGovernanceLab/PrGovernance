'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PassThrough, Readable } = require('node:stream');

const load = () => import('./owner-approve-queue.mjs');

function makeTtyIo(answerText) {
  const input = Readable.from([answerText]);
  input.isTTY = true;
  const output = new PassThrough();
  output.isTTY = true;
  let out = '';
  output.on('data', chunk => { out += chunk.toString('utf8'); });
  let err = '';
  const stderr = { write: s => { err += s; } };
  return { stdin: input, stdout: output, stderr, getOut: () => out, getErr: () => err };
}

test('filterPendingOwnerPrs requires risk-gate clearing-label reason and clean checks', async () => {
  const { filterPendingOwnerPrs } = await load();
  const sample = [
    {
      repo: 'example-org/example-bot',
      number: 101,
      title: 'chore(config): update setting',
      url: 'https://github.com/example-org/example-bot/pull/101',
      state: 'OPEN',
      labels: [{ name: 'agent-approved' }],
      statusCheckRollup: [
        { context: 'ai-review', state: 'SUCCESS' },
        { context: 'risk-gate', state: 'FAILURE', description: 'R2: needs owner-approved or agent-approved' },
        { context: 'pr-template', state: 'SUCCESS' },
        { name: 'test (3.12)', conclusion: 'SUCCESS' },
        { name: 'optional-check', conclusion: 'SKIPPED' },
      ],
    },
    {
      repo: 'example-org/example-service',
      number: 102,
      title: 'large diff awaiting owner',
      url: 'https://github.com/example-org/example-service/pull/102',
      state: 'OPEN',
      labels: [],
      statusCheckRollup: [
        { context: 'ai-review', state: 'SUCCESS' },
        { context: 'risk-gate', state: 'FAILURE', description: 'R2: diff volume exceeded; needs owner-approved or agent-approved' },
        { context: 'pr-template', state: 'SUCCESS' },
      ],
    },
    {
      repo: 'example-org/example-bot',
      number: 103,
      title: 'blocked by unresolved thread',
      url: 'https://github.com/example-org/example-bot/pull/103',
      state: 'OPEN',
      labels: [],
      statusCheckRollup: [
        { context: 'ai-review', state: 'SUCCESS' },
        { context: 'risk-gate', state: 'FAILURE', description: 'R2: unresolved review threads' },
      ],
    },
    {
      repo: 'example-org/example-bot',
      number: 104,
      title: 'blocked by template',
      url: 'https://github.com/example-org/example-bot/pull/104',
      state: 'OPEN',
      labels: [],
      statusCheckRollup: [
        { context: 'ai-review', state: 'SUCCESS' },
        { context: 'risk-gate', state: 'FAILURE', description: 'R2: PR template incomplete' },
      ],
    },
    {
      repo: 'example-org/example-bot',
      number: 105,
      title: 'missing risk-gate description fails closed',
      url: 'https://github.com/example-org/example-bot/pull/105',
      state: 'OPEN',
      labels: [],
      statusCheckRollup: [
        { context: 'ai-review', state: 'SUCCESS' },
        { context: 'risk-gate', state: 'FAILURE' },
      ],
    },
    {
      repo: 'other-org/sample-app',
      number: 106,
      title: 'ci still running',
      url: 'https://github.com/other-org/sample-app/pull/106',
      state: 'OPEN',
      labels: [],
      statusCheckRollup: [
        { context: 'ai-review', state: 'SUCCESS' },
        { context: 'risk-gate', state: 'FAILURE', description: 'R2: needs owner-approved or agent-approved' },
        { name: 'js', conclusion: '', status: 'IN_PROGRESS' },
      ],
    },
    {
      repo: 'example-org/example-bot',
      number: 107,
      title: 'already approved',
      url: 'https://github.com/example-org/example-bot/pull/107',
      state: 'OPEN',
      labels: [{ name: 'owner-approved' }],
      statusCheckRollup: [
        { context: 'ai-review', state: 'SUCCESS' },
        { context: 'risk-gate', state: 'FAILURE', description: 'R2: needs owner-approved or agent-approved' },
      ],
    },
  ];

  assert.deepEqual(filterPendingOwnerPrs(sample), [
    {
      repo: 'example-org/example-bot',
      number: 101,
      title: 'chore(config): update setting',
      url: 'https://github.com/example-org/example-bot/pull/101',
    },
    {
      repo: 'example-org/example-service',
      number: 102,
      title: 'large diff awaiting owner',
      url: 'https://github.com/example-org/example-service/pull/102',
    },
  ]);
});

test('owner-approve-queue validates flags and refuses --approve without interactive TTY', async () => {
  const { main } = await load();
  let err = '';
  const nonTtyCode = await main(['--approve'], {
    stdin: { isTTY: false },
    stdout: { isTTY: false, write: () => {} },
    stderr: { write: s => { err += s; } },
  });
  assert.equal(nonTtyCode, 2);
  assert.match(err, /interactive TTY/i);

  let flagErr = '';
  const badFlagCode = await main(['--org', '--approve'], {
    stdin: { isTTY: true },
    stdout: { isTTY: true, write: () => {} },
    stderr: { write: s => { flagErr += s; } },
  });
  assert.equal(badFlagCode, 2);
  assert.match(flagErr, /Missing value for --org/);
});

test('owner-approve-queue --approve prompts, labels, handles merge warnings, and reports edit errors', async () => {
  const { main } = await load();
  const samplePrs = [
    {
      number: 201,
      title: 'first candidate',
      url: 'https://github.com/example-org/example-app/pull/201',
      state: 'OPEN',
      labels: [],
      statusCheckRollup: [
        { context: 'ai-review', state: 'SUCCESS' },
        { context: 'risk-gate', state: 'FAILURE', description: 'R2: needs owner-approved or agent-approved' },
      ],
    },
  ];

  // 1. Declining confirmation triggers zero writes; --repo skips reading repos.json.
  const declinedCalls = [];
  const ioNo = makeTtyIo('n\n');
  const codeNo = await main(['--approve', '--repo', 'example-org/example-app'], {
    ...ioNo,
    manifestPath: '/nonexistent/repos.json',
    runGh: args => {
      declinedCalls.push(args);
      return JSON.stringify(samplePrs);
    },
  });
  assert.equal(codeNo, 0);
  assert.equal(declinedCalls.length, 1);
  assert.match(ioNo.getOut(), /Aborted/);

  // 2. Confirming runs edit + merge; merge failure logs warning with error detail and still returns 0.
  const warnCalls = [];
  const ioWarn = makeTtyIo('y\n');
  const codeWarn = await main(['--approve', '--repo', 'example-org/example-app'], {
    ...ioWarn,
    runGh: args => {
      warnCalls.push(args);
      if (args[1] === 'list') return JSON.stringify(samplePrs);
      if (args[1] === 'merge') throw new Error('auto-merge disabled on repo');
      return '';
    },
  });
  assert.equal(codeWarn, 0);
  assert.deepEqual(warnCalls.slice(1), [
    ['pr', 'edit', '201', '-R', 'example-org/example-app', '--add-label', 'owner-approved'],
    ['pr', 'merge', '201', '-R', 'example-org/example-app', '--auto', '--squash'],
  ]);
  assert.match(ioWarn.getErr(), /auto-merge failed \(auto-merge disabled on repo\)/);

  // 3. Label edit failure returns exit code 1.
  const ioFail = makeTtyIo('yes\n');
  const codeFail = await main(['--approve', '--repo', 'example-org/example-app'], {
    ...ioFail,
    runGh: args => {
      if (args[1] === 'list') return JSON.stringify(samplePrs);
      throw new Error('permission denied');
    },
  });
  assert.equal(codeFail, 1);
  assert.match(ioFail.getErr(), /failed on example-org\/example-app#201: permission denied/);
});

test('owner-approve-queue hydrates missing risk-gate description from commit status API', async () => {
  const { main } = await load();
  const shaMatch = 'a'.repeat(40);
  const shaThread = 'b'.repeat(40);
  const prs = [
    {
      number: 301,
      title: 'missing description resolved to clearing label',
      url: 'https://github.com/example-org/example-app/pull/301',
      state: 'OPEN',
      headRefOid: shaMatch,
      labels: [],
      statusCheckRollup: [
        { context: 'ai-review', state: 'SUCCESS' },
        { context: 'risk-gate', state: 'FAILURE' },
      ],
    },
    {
      number: 302,
      title: 'missing description resolved to unresolved thread',
      url: 'https://github.com/example-org/example-app/pull/302',
      state: 'OPEN',
      headRefOid: shaThread,
      labels: [],
      statusCheckRollup: [
        { context: 'ai-review', state: 'SUCCESS' },
        { context: 'risk-gate', state: 'FAILURE' },
      ],
    },
  ];

  let out = '';
  let err = '';
  const apiCalls = [];
  const code = await main(['--list', '--repo', 'example-org/example-app'], {
    stdin: { isTTY: false },
    stdout: { isTTY: false, write: s => { out += s; } },
    stderr: { write: s => { err += s; } },
    runGh: args => {
      if (args[1] === 'list') return JSON.stringify(prs);
      apiCalls.push(args[1]);
      if (args[1].includes(shaMatch)) {
        return JSON.stringify({ statuses: [{ context: 'risk-gate', description: 'R2: needs owner-approved or agent-approved' }] });
      }
      return JSON.stringify({ statuses: [{ context: 'risk-gate', description: 'R2: unresolved review threads' }] });
    },
  });

  assert.equal(code, 0);
  assert.equal(err, '');
  assert.deepEqual(apiCalls, [
    `repos/example-org/example-app/commits/${shaMatch}/status`,
    `repos/example-org/example-app/commits/${shaThread}/status`,
  ]);
  assert.match(out, /example-org\/example-app#301/);
  assert.doesNotMatch(out, /#302/);
});

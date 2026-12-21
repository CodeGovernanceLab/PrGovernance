'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const main = require('./main.cjs');

const POLICY = {
  version: 'pr-governance/v3',
  mode: 'enforce',
  reviewer: { provider: 'claude', app_id: 2, user_id: 202, login: 'reviewer[bot]' },
  r0_paths: [],
  r2_paths: [],
  dependabot_template_exemption: true,
  max_evidence_age_hours: 168,
};

const githubFor = policy => ({
  rest: {
    repos: {
      get: async () => ({ data: { default_branch: 'main' } }),
      getBranch: async () => ({ data: { commit: { sha: 'a'.repeat(40) } } }),
      getContent: async () => ({ data: { type: 'file', encoding: 'base64',
        content: Buffer.from(JSON.stringify(policy)).toString('base64') } }),
    },
  },
});

const context = { repo: { owner: 'example-org', repo: 'example-repo' }, payload: {} };

async function load(policy, environment) {
  const saved = { ...process.env };
  // Start from a clean reviewer configuration so the host environment cannot satisfy a test.
  for (const key of ['GOVERNANCE_OWNER_ID', 'GOVERNANCE_OWNER_LOGIN', 'GOVERNANCE_COORDINATOR_ID',
    'GOVERNANCE_COORDINATOR_LOGIN', 'GOVERNANCE_REVIEWERS_JSON', 'GOVERNANCE_DISPATCH_MENTIONS_JSON',
    'GOVERNANCE_REVIEWER_APP_ID', 'GOVERNANCE_REVIEWER_USER_ID', 'GOVERNANCE_REVIEWER_LOGIN',
    'GOVERNANCE_REVIEWER_PROVIDER']) delete process.env[key];
  Object.assign(process.env, environment);
  try {
    return await main.loadPolicy(githubFor(policy), context, 'main');
  } finally {
    delete process.env.GOVERNANCE_OWNER_ID;
    delete process.env.GOVERNANCE_OWNER_LOGIN;
    delete process.env.GOVERNANCE_COORDINATOR_ID;
    delete process.env.GOVERNANCE_COORDINATOR_LOGIN;
    delete process.env.GOVERNANCE_REVIEWER_APP_ID;
    delete process.env.GOVERNANCE_REVIEWER_USER_ID;
    delete process.env.GOVERNANCE_REVIEWER_LOGIN;
    delete process.env.GOVERNANCE_REVIEWER_PROVIDER;
    delete process.env.GOVERNANCE_REVIEWERS_JSON;
    Object.assign(process.env, saved);
  }
}

test('owner configuration replaces a committed owner', async () => {
  const { policy } = await load({ ...POLICY, owner: { user_id: 1, login: 'stale' } },
    { GOVERNANCE_OWNER_ID: '42', GOVERNANCE_OWNER_LOGIN: 'owner' });
  assert.deepEqual(policy.owner, { user_id: 42, login: 'owner' });
});

test('a policy without owner is valid when the variables are set', async () => {
  const { policy, policySha } = await load(POLICY,
    { GOVERNANCE_OWNER_ID: '42', GOVERNANCE_OWNER_LOGIN: 'owner' });
  assert.deepEqual(policy.owner, { user_id: 42, login: 'owner' });
  assert.match(policySha, /^[0-9a-f]{64}$/);
});

test('a policy without owner and without variables fails closed', async () => {
  await assert.rejects(load(POLICY, {}));
});

const OWNER_ENV = { GOVERNANCE_OWNER_ID: '42', GOVERNANCE_OWNER_LOGIN: 'owner' };
const REVIEWER_ENV = { ...OWNER_ENV, GOVERNANCE_REVIEWER_APP_ID: '7',
  GOVERNANCE_REVIEWER_USER_ID: '8', GOVERNANCE_REVIEWER_LOGIN: 'reviewer[bot]' };

test('reviewer configuration replaces a committed reviewer', async () => {
  const { policy } = await load(POLICY, REVIEWER_ENV);
  assert.deepEqual(policy.reviewer, { provider: 'opencode', app_id: 7, user_id: 8, login: 'reviewer[bot]' });
});

test('a policy without reviewer is valid when the variables are set', async () => {
  const { reviewer, ...rest } = POLICY;
  const { policy } = await load(rest, REVIEWER_ENV);
  assert.deepEqual(policy.reviewer, { provider: 'opencode', app_id: 7, user_id: 8, login: 'reviewer[bot]' });
});

test('the configured provider is used when it is set', async () => {
  const { policy } = await load(POLICY, { ...REVIEWER_ENV, GOVERNANCE_REVIEWER_PROVIDER: 'claude' });
  assert.equal(policy.reviewer.provider, 'claude');
});

test('a full reviewer chain is read from GOVERNANCE_REVIEWERS_JSON', async () => {
  const chain = [
    { provider: 'opencode', app_id: 7, user_id: 8, login: 'reviewer[bot]' },
    { provider: 'deepseek', app_id: 9, user_id: 10, login: 'fallback[bot]' },
  ];
  const { reviewer, ...rest } = POLICY;
  const { policy } = await load(rest, { ...OWNER_ENV, GOVERNANCE_REVIEWERS_JSON: JSON.stringify(chain) });
  assert.deepEqual(policy.reviewers, chain);
  assert.deepEqual(policy.reviewer, chain[0]);
});

test('a policy without reviewer and without GOVERNANCE_REVIEWERS_JSON fails closed by name', async () => {
  const { reviewer, ...rest } = POLICY;
  await assert.rejects(load(rest, OWNER_ENV), /GOVERNANCE_REVIEWERS_JSON/);
});

test('the accepted reviewer inputs reach the log and failure reason through runGate', async () => {
  const { reviewer, ...unconfigured } = POLICY;
  const written = [];
  const warnings = [];
  const failed = [];
  const github = {
    paginate: async (method, params) => (await method(params)).data,
    rest: {
      repos: {
        get: async () => ({ data: { default_branch: 'main' } }),
        getBranch: async () => ({ data: { commit: { sha: 'a'.repeat(40) } } }),
        getContent: async () => ({ data: { type: 'file', encoding: 'base64',
          content: Buffer.from(JSON.stringify(unconfigured)).toString('base64') } }),
        listCommitStatusesForRef: async () => ({ data: [] }),
        createCommitStatus: async params => { written.push(params); return { data: params }; },
      },
      pulls: {
        get: async () => ({ data: { number: 7, state: 'open', head: { sha: 'b'.repeat(40) },
          base: { ref: 'main', sha: 'a'.repeat(40) } } }),
        list: async () => ({ data: [] }),
      },
    },
  };
  const result = await withEnvironment(OWNER_ENV, () => main.runGate({
    github,
    core: { info() {}, warning: message => warnings.push(message), setFailed: message => failed.push(message) },
    context: { eventName: 'pull_request_target', repo: { owner: 'example-org', repo: 'example-repo' },
      payload: { action: 'labeled', label: { name: 'agent-approved' },
        pull_request: { number: 7, state: 'open', head: { sha: 'b'.repeat(40) }, base: { ref: 'main' } } },
      serverUrl: 'https://github.example', runId: 9 },
  }));
  const observed = [warnings.join('\n'), failed.join('\n'), result.failures.map(item => item.message).join('\n')];
  for (const text of observed) {
    assert.match(text, /GOVERNANCE_REVIEWERS_JSON/);
    assert.match(text, /repository policy reviewer\/reviewers/);
    assert.match(text, /GOVERNANCE_REVIEWER_APP_ID/);
    assert.match(text, /GOVERNANCE_REVIEWER_USER_ID/);
    assert.match(text, /GOVERNANCE_REVIEWER_LOGIN/);
  }
  assert.deepEqual(written.map(item => [item.context, item.state]),
    [['pr-template', 'error'], ['ai-review', 'error'], ['risk-gate', 'error']]);
});

test('an incomplete reviewer configuration fails closed', async () => {
  await assert.rejects(load(POLICY, { GOVERNANCE_REVIEWER_APP_ID: '7' }), /reviewer configuration/);
  await assert.rejects(load(POLICY, { ...REVIEWER_ENV, GOVERNANCE_REVIEWER_USER_ID: '0' }),
    /reviewer configuration/);
});

test('an incomplete owner configuration fails closed', async () => {
  await assert.rejects(load(POLICY, { GOVERNANCE_OWNER_ID: '42' }), /owner configuration/);
  await assert.rejects(load(POLICY,
    { GOVERNANCE_OWNER_ID: '0', GOVERNANCE_OWNER_LOGIN: 'owner' }), /owner configuration/);
});

test('coordinator configuration is loaded from environment and rejects partial config', async () => {
  const { policy } = await load(POLICY, {
    ...OWNER_ENV, GOVERNANCE_COORDINATOR_ID: '9001', GOVERNANCE_COORDINATOR_LOGIN: 'coordinator[bot]',
  });
  assert.deepEqual(policy.coordinator, { user_id: 9001, login: 'coordinator[bot]' });
  await assert.rejects(load(POLICY, { ...OWNER_ENV, GOVERNANCE_COORDINATOR_ID: '9001' }), /coordinator configuration/);
  await assert.rejects(load(POLICY, { ...OWNER_ENV, GOVERNANCE_COORDINATOR_ID: '0',
    GOVERNANCE_COORDINATOR_LOGIN: 'coordinator[bot]' }), /coordinator configuration/);
});

async function withEnvironment(environment, action) {
  const saved = { ...process.env };
  for (const key of ['GOVERNANCE_RECORD_LABEL', 'GOVERNANCE_OWNER_ID', 'GOVERNANCE_OWNER_LOGIN',
    'GOVERNANCE_REVIEWER_APP_ID', 'GOVERNANCE_REVIEWER_USER_ID', 'GOVERNANCE_REVIEWER_LOGIN',
    'GOVERNANCE_REVIEWER_PROVIDER', 'GOVERNANCE_REVIEWERS_JSON', 'GOVERNANCE_DISPATCH_MENTIONS_JSON']) {
    delete process.env[key];
  }
  Object.assign(process.env, environment);
  try {
    return await action();
  } finally {
    for (const key of ['GOVERNANCE_RECORD_LABEL', 'GOVERNANCE_OWNER_ID', 'GOVERNANCE_OWNER_LOGIN',
      'GOVERNANCE_REVIEWER_APP_ID', 'GOVERNANCE_REVIEWER_USER_ID', 'GOVERNANCE_REVIEWER_LOGIN',
      'GOVERNANCE_REVIEWER_PROVIDER', 'GOVERNANCE_REVIEWERS_JSON', 'GOVERNANCE_DISPATCH_MENTIONS_JSON']) {
      delete process.env[key];
    }
    Object.assign(process.env, saved);
  }
}

test('recording a label is a separate dispatch path', async () => {
  const written = [];
  const labeled = {
    action: 'labeled',
    label: { name: 'agent-approved' },
    pull_request: { number: 7, state: 'open', updated_at: '2026-01-01T00:00:00Z',
      head: { sha: 'b'.repeat(40) }, base: { ref: 'main' } },
  };
  const github = {
    paginate: async () => [{ id: 11, event: 'labeled', created_at: '2026-01-01T00:00:00Z',
      label: { name: 'agent-approved' }, actor: { id: 42, login: 'agent' } }],
    rest: {
      issues: { listEvents: async () => ({ data: [] }) },
      repos: {
        // Evaluation would need this; the record path must never get here.
        get: async () => { throw new Error('recording must not read the repository'); },
        createCommitStatus: async params => { written.push(params); return { data: params }; },
      },
    },
  };
  const result = await withEnvironment({ GOVERNANCE_RECORD_LABEL: 'true' }, () => main.runGate({
    github, core: { info() {} },
    context: { eventName: 'pull_request_target', repo: { owner: 'example-org', repo: 'example-repo' },
      payload: labeled, serverUrl: 'https://github.example', runId: 9 },
  }));
  assert.equal(result.event_id, 11);
  assert.deepEqual(written.map(item => [item.context, item.state]), [['clearing-label', 'success']]);
});

test('a label touched by a later comment is still recorded', async () => {
  const owner = { user_id: 7, login: 'synthetic-owner' };
  const policy = { ...POLICY, owner };
  const written = [];
  // The pull request moved on after the label: `updated_at` no longer matches the
  // event, which is exactly the case that used to leave the label unbound.
  const labeled = {
    action: 'labeled',
    label: { name: 'agent-approved' },
    pull_request: { number: 7, state: 'open', updated_at: '2026-01-01T00:05:00Z',
      head: { sha: 'b'.repeat(40) }, base: { ref: 'main' } },
  };
  const events = [
    { id: 10, event: 'labeled', created_at: '2026-01-01T00:00:00Z',
      label: { name: 'agent-approved' }, actor: { id: 42, login: 'agent' } },
    { id: 12, event: 'labeled', created_at: '2026-01-01T00:01:00Z',
      label: { name: 'agent-approved' }, actor: { id: 42, login: 'agent' } },
    { id: 11, event: 'commented', created_at: '2026-01-01T00:02:00Z', actor: { id: 42, login: 'agent' } },
  ];
  const github = {
    paginate: async method => (method === github.rest.issues.listComments ? [] : events),
    rest: {
      issues: { listEvents: async () => ({ data: [] }), listComments: async () => ({ data: [] }) },
      ...githubFor(policy).rest,
    },
  };
  github.rest.repos.createCommitStatus = async params => { written.push(params); return { data: params }; };
  const context = { eventName: 'pull_request_target', repo: { owner: 'example-org', repo: 'example-repo' },
    payload: labeled, serverUrl: 'https://github.example', runId: 9 };

  const result = await withEnvironment({ GOVERNANCE_RECORD_LABEL: 'true' }, () => main.runGate({
    github, core: { info() {}, warning() {} }, context }));
  assert.equal(result.event_id, 12, 'the newest addition of the label is recorded');
  assert.match(written[0].description, /at event 12 on this head$/);
});

test('an unreadable policy publishes blocking statuses instead of stale successes', async () => {
  const written = [];
  const failed = [];
  const github = {
    paginate: async (method, params) => (await method(params)).data,
    rest: {
      repos: {
        get: async () => { throw new Error('network'); },
        listCommitStatusesForRef: async () => ({ data: [] }),
        createCommitStatus: async params => { written.push(params); return { data: params }; },
      },
      pulls: {
        get: async () => ({ data: { number: 7, state: 'open', head: { sha: 'b'.repeat(40) },
          base: { ref: 'main' } } }),
        list: async () => ({ data: [] }),
      },
    },
  };
  const result = await withEnvironment({ GOVERNANCE_RECORD_LABEL: 'false' }, () => main.runGate({
    github, core: { warning() {}, setFailed: message => failed.push(message) },
    context: { eventName: 'pull_request_target', repo: { owner: 'example-org', repo: 'example-repo' },
      payload: { action: 'labeled', label: { name: 'agent-approved' },
        pull_request: { number: 7, state: 'open', head: { sha: 'b'.repeat(40) }, base: { ref: 'main' } } },
      serverUrl: 'https://github.example', runId: 9 },
  }));
  assert.deepEqual(result.failures, [{ number: 7, message: 'policy unavailable' }]);
  assert.deepEqual(written.map(item => [item.context, item.state]),
    [['pr-template', 'error'], ['ai-review', 'error'], ['risk-gate', 'error']]);
  assert.equal(failed.length, 1);
});


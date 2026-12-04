'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { run, marker, dispatchMentions } = require('./nudge.cjs');
const { flagEnabled, flagsFromEnv, selectReviewRoute } = require('./review_route.cjs');
const defaults = require('../policy.default.json');

const HEAD = 'a'.repeat(40);
const CLAUDE = { provider: 'claude', app_id: 2, user_id: 202, login: 'reviewer[bot]' };
const REVIEWERS_JSON = JSON.stringify([CLAUDE]);
const REPO_POLICY = { ...defaults, reviewer: CLAUDE, reviewers: [CLAUDE] };
const OLD = new Date(Date.now() - 60 * 60 * 1000).toISOString();
const core = { info() {} };

function harness({ comments = [], headDate = OLD, draft = false, state = 'open', policy = null } = {}) {
  const posted = [];
  const github = {
    paginate: async (fn, params) => (fn === github.rest.pulls.list ? [{
      number: 7, draft, state, head: { sha: HEAD, ref: 'feat' },
    }] : comments),
    rest: {
      pulls: { list: Symbol('list') },
      issues: {
        listComments: Symbol('listComments'),
        createComment: async ({ body }) => posted.push(body),
      },
      repos: {
        getCommit: async () => ({ data: { commit: { committer: { date: headDate } } } }),
        getContent: async () => {
          if (!policy) throw Object.assign(new Error('policy not found'), { status: 404 });
          return { data: { type: 'file', encoding: 'base64',
            content: Buffer.from(JSON.stringify(policy)).toString('base64') } };
        },
      },
    },
  };
  const context = { repo: { owner: 'o', repo: 'r' },
    payload: { repository: { default_branch: 'main' } } };
  return { github, context, posted };
}

const MANAGED_ENV = [
  'GOVERNANCE_REVIEWERS_JSON',
  'GOVERNANCE_REVIEWER_APP_ID',
  'GOVERNANCE_REVIEWER_USER_ID',
  'GOVERNANCE_REVIEWER_LOGIN',
  'GOVERNANCE_REVIEWER_PROVIDER',
  'GOVERNANCE_API_REVIEW_MENTION',
  'GOVERNANCE_DISPATCH_MENTIONS_JSON',
  'CLAUDE_REVIEW_ENABLED',
  'CODEX_REVIEW_ENABLED',
];

async function withEnvironment(environment, action) {
  const saved = {};
  for (const key of MANAGED_ENV) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  Object.assign(process.env, environment);
  try {
    return await action();
  } finally {
    for (const key of MANAGED_ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

const runWith = (h, environment = {}) => withEnvironment({
  GOVERNANCE_REVIEWERS_JSON: REVIEWERS_JSON,
  CLAUDE_REVIEW_ENABLED: 'true',
  ...environment,
}, () => run({ ...h, core }));

test('requests a Claude review for an old head with no receipt', async () => {
  const h = harness();
  await runWith(h);
  assert.equal(h.posted.length, 1);
  assert.match(h.posted[0], /@claude review/);
  assert.doesNotMatch(h.posted[0], /@codex review/);
  assert.doesNotMatch(h.posted[0], /cursor review/);
  assert.match(h.posted[0], /governance-nudge:a{40}/);
});

test('does not repeat the request for the same head', async () => {
  const h = harness({ comments: [{ user: { login: 'someone' }, body: marker(HEAD) }] });
  await runWith(h);
  assert.equal(h.posted.length, 0);
});

test('does not request a review twice when a receipt exists', async () => {
  const h = harness({
    comments: [{
      id: 11,
      user: { id: CLAUDE.user_id, login: CLAUDE.login },
      updated_at: OLD,
      body: `<!-- codex-review-state:v1 {"code_review":{"status":"completed","commit_sha":"${HEAD}","has_unresolved_findings":false}} -->`,
    }],
  });
  await runWith(h);
  assert.equal(h.posted.length, 0);
});

test('accepts the legacy receipt marker', async () => {
  const h = harness({
    comments: [{
      id: 12,
      user: { id: CLAUDE.user_id, login: 'reviewer' },
      updated_at: OLD,
      body: `<!-- codex-review-receipt:v1 {"review":{"commit_sha":"${HEAD}","coverage":"complete","unresolved_findings":false}} -->`,
    }],
  });
  await runWith(h);
  assert.equal(h.posted.length, 0);
});

test('waits for a fresh head', async () => {
  const h = harness({ headDate: new Date().toISOString() });
  await runWith(h);
  assert.equal(h.posted.length, 0);
});

test('skips drafts and closed pull requests', async () => {
  for (const options of [{ draft: true }, { state: 'closed' }]) {
    const h = harness(options);
    await runWith(h);
    assert.equal(h.posted.length, 0);
  }
});

test('reports a clear error when commenting is forbidden', async () => {
  const h = harness();
  h.github.rest.issues.createComment = async () => {
    const err = new Error('Resource not accessible by integration');
    err.status = 403;
    throw err;
  };
  await assert.rejects(
    () => runWith(h),
    /pull-requests: write/
  );
  assert.equal(h.posted.length, 0);
});

test('the Codex flag is ignored when Claude is off', async () => {
  const h = harness();
  await runWith(h, {
    CLAUDE_REVIEW_ENABLED: 'false',
    CODEX_REVIEW_ENABLED: 'true',
    GOVERNANCE_API_REVIEW_MENTION: '@example-ai-reviewer review',
  });
  assert.equal(h.posted.length, 1);
  assert.match(h.posted[0], /@example-ai-reviewer review/);
  assert.match(h.posted[0], /governance-nudge:a{40}:deepseek/);
  assert.doesNotMatch(h.posted[0], /@codex review/);
  assert.doesNotMatch(h.posted[0], /@claude review/);
});

test('the Codex flag is ignored when Claude is on', async () => {
  const h = harness();
  await runWith(h, { CODEX_REVIEW_ENABLED: 'false' });
  assert.equal(h.posted.length, 1);
  assert.match(h.posted[0], /@claude review/);
});

test('a Claude quota after this head request asks DeepSeek', async () => {
  const h = harness();
  const s1Time = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  const quotaTime = new Date(Date.now() - 1 * 60 * 1000).toISOString();
  await runWith(h, { GOVERNANCE_API_REVIEW_MENTION: '@example-ai-reviewer review' });
  h.posted.length = 0;
  h.github.paginate = async (fn, params) => (fn === h.github.rest.pulls.list ? [{
    number: 7, draft: false, state: 'open', head: { sha: HEAD, ref: 'feat' },
  }] : [
    { user: { login: 'github-actions[bot]' }, created_at: s1Time, body: `${marker(HEAD, 1)}\n@claude review` },
    { user: { id: CLAUDE.user_id, login: CLAUDE.login }, created_at: quotaTime, body: 'Claude usage limit reached. Please try again later.' },
  ]);
  await runWith(h, { GOVERNANCE_API_REVIEW_MENTION: '@example-ai-reviewer review' });
  assert.equal(h.posted.length, 1);
  assert.match(h.posted[0], /@example-ai-reviewer review/);
  assert.match(h.posted[0], /governance-nudge:a{40}:deepseek/);
  assert.doesNotMatch(h.posted[0], /@claude review/);
});

test('an older Claude quota comment does not skip the current head', async () => {
  const h = harness({
    comments: [{
      user: { id: CLAUDE.user_id, login: CLAUDE.login },
      created_at: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString(),
      body: 'Claude usage limit reached. Please try again later.',
    }],
  });
  await runWith(h);
  assert.equal(h.posted.length, 1);
  assert.match(h.posted[0], /@claude review/);
  assert.doesNotMatch(h.posted[0], /:deepseek/);
});

test('Claude off posts the configured DeepSeek mention once', async () => {
  const comments = [];
  const h = harness({ comments });
  await runWith(h, {
    CLAUDE_REVIEW_ENABLED: 'false',
    GOVERNANCE_API_REVIEW_MENTION: '@example-ai-reviewer review the security checklist',
  });
  assert.equal(h.posted.length, 1);
  assert.match(h.posted[0], /@example-ai-reviewer review the security checklist/);
  assert.doesNotMatch(h.posted[0], /cursor review/);
  assert.doesNotMatch(h.posted[0], /@codex review/);
  comments.push({ user: { login: 'github-actions[bot]' }, body: h.posted[0] });
  h.posted.length = 0;
  await runWith(h, {
    CLAUDE_REVIEW_ENABLED: 'false',
    GOVERNANCE_API_REVIEW_MENTION: '@example-ai-reviewer review the security checklist',
  });
  assert.equal(h.posted.length, 0);
});

test('a missing reviewer configuration fails closed and names the variable', async () => {
  const h = harness();
  await assert.rejects(
    () => withEnvironment({ CLAUDE_REVIEW_ENABLED: 'true' }, () => run({ ...h, core })),
    /GOVERNANCE_REVIEWERS_JSON/
  );
  assert.equal(h.posted.length, 0);
});

test('resolves reviewers from the repository policy when no environment chain is set', async () => {
  const h = harness({ policy: REPO_POLICY });
  await withEnvironment({ CLAUDE_REVIEW_ENABLED: 'true' }, () => run({ ...h, core }));
  assert.equal(h.posted.length, 1);
  assert.match(h.posted[0], /@claude review/);
});

test('a legacy receipt from a repository-policy reviewer suppresses the request', async () => {
  // The receipt comes from a configured non-Claude reviewer while the route requests Claude,
  // so a check limited to the routed reviewer would miss it.
  const OPENCODE = { provider: 'opencode', app_id: 3, user_id: 303, login: 'opencode-reviewer[bot]' };
  const h = harness({
    policy: { ...REPO_POLICY, reviewer: OPENCODE, reviewers: [OPENCODE, CLAUDE] },
    comments: [{
      id: 13,
      user: { id: OPENCODE.user_id, login: OPENCODE.login },
      created_at: OLD,
      updated_at: OLD,
      body: `<!-- codex-review-receipt:v1 {"review":{"commit_sha":"${HEAD}","status":"completed","coverage":"complete","unresolved_findings":false}} -->`,
    }],
  });
  await withEnvironment({ CLAUDE_REVIEW_ENABLED: 'true' }, () => run({ ...h, core }));
  assert.equal(h.posted.length, 0);
});

test('a policy read failure other than 404 skips the run without posting', async () => {
  const h = harness({ policy: REPO_POLICY });
  h.github.rest.repos.getContent = async () => { throw Object.assign(new Error('unavailable'), { status: 503 }); };
  await assert.rejects(withEnvironment({ CLAUDE_REVIEW_ENABLED: 'true' }, () => run({ ...h, core })), /Repository policy unavailable/);
  assert.equal(h.posted.length, 0);
});

test('a dispatch mention that merely names Claude in its text is not selected', async () => {
  const h = harness();
  await runWith(h, {
    GOVERNANCE_DISPATCH_MENTIONS_JSON: JSON.stringify(['@codex review the Claude integration']),
  });
  assert.equal(h.posted.length, 1);
  assert.match(h.posted[0], /@claude review/);
  assert.doesNotMatch(h.posted[0], /@codex review the Claude integration/);
});

test('the default dispatch mentions no longer name Codex', async () => {
  await withEnvironment({}, () => {
    assert.deepEqual(dispatchMentions(defaults), ['@claude review']);
  });
  assert.deepEqual(defaults.review_routing.dispatch_mentions, ['@claude review']);
});

test('a custom Claude dispatch mention is posted unchanged', async () => {
  const h = harness();
  await runWith(h, {
    GOVERNANCE_DISPATCH_MENTIONS_JSON: JSON.stringify([
      '@claude review with the repository-specific security checklist',
    ]),
  });
  assert.equal(h.posted.length, 1);
  assert.match(h.posted[0], /@claude review with the repository-specific security checklist/);
});

test('a stale Codex dispatch mention is skipped in favour of Claude', async () => {
  const h = harness();
  await runWith(h, {
    GOVERNANCE_DISPATCH_MENTIONS_JSON: JSON.stringify([
      '@codex review',
      '@claude review with the repository-specific security checklist',
    ]),
  });
  assert.equal(h.posted.length, 1);
  assert.match(h.posted[0], /@claude review with the repository-specific security checklist/);
  assert.doesNotMatch(h.posted[0], /@codex review/);
});

test('the route helpers accept only Claude as a subscription reviewer', () => {
  assert.equal(flagEnabled('true', false), true);
  assert.equal(flagEnabled(undefined, false), false);
  assert.deepEqual(flagsFromEnv({ CODEX_REVIEW_ENABLED: 'true' }), { claudeMode: false, claudeEnabled: false });
  assert.deepEqual(flagsFromEnv({ CLAUDE_REVIEW_ENABLED: 'true' }), { claudeMode: true, claudeEnabled: true });
  assert.deepEqual(selectReviewRoute({ codexEnabled: true, claudeEnabled: false }),
    { kind: 'deepseek', providers: ['deepseek'], mentions: [] });
  assert.deepEqual(selectReviewRoute({ claudeEnabled: true }),
    { kind: 'subscription', providers: ['claude'], mentions: ['@claude review'] });
  assert.deepEqual(selectReviewRoute({ claudeEnabled: true, quotaProviders: ['claude'] }),
    { kind: 'deepseek', providers: ['deepseek'], mentions: [] });
});

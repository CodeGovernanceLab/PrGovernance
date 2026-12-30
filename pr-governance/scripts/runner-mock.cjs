'use strict';

const runner = require('./runner.cjs');
const { fixture, BASE, POLICY_SHA, NOW } = require('./fixtures.cjs');

const POLICY = fixture().policy;

function mock(f, options = {}) {
  const statuses = [];
  const failures = [];
  const warnings = [];
  const infos = [];
  const calls = [];
  const summary = [];
  const state = {
    pull: structuredClone(f.snapshot.pr),
    files: f.snapshot.files,
    commits: f.snapshot.commits,
    comments: f.snapshot.comments,
    timeline: f.snapshot.timeline,
    statuses: f.snapshot.statuses,
    threads: f.snapshot.threads,
    open: options.open || [{ number: f.snapshot.pr.number, head: { sha: f.snapshot.pr.head.sha } }],
    branch: options.branch || BASE,
    dependabotPolicy: options.dependabotPolicy ?? f.snapshot.dependabotPolicy,
  };
  const rest = {
    pulls: {
      get: async () => ({ data: structuredClone(state.pull) }),
      list: async () => state.open,
      listFiles: async () => state.files,
      listCommits: async () => state.commits,
    },
    issues: {
      listComments: async () => state.comments,
      listEvents: async () => state.timeline,
    },
    repos: {
      listCommitStatusesForRef: async () => state.statuses,
      getBranch: async () => ({ data: { commit: { sha: state.branch } } }),
      getContent: async ({ path, ref }) => {
        calls.push({ method: 'getContent', params: { path, ref } });
        if (path !== runner.DEPENDABOT_POLICY_PATH) {
          return Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }));
        }
        if (!state.dependabotPolicy) {
          return Promise.reject(Object.assign(new Error('Not Found'), { status: 404 }));
        }
        return { data: { type: 'file', encoding: 'base64',
          content: Buffer.from(JSON.stringify(state.dependabotPolicy)).toString('base64') } };
      },
      createCommitStatus: async input => {
        const data = { ...input, creator: { id: 41898282, login: 'github-actions[bot]' } };
        statuses.push(data);
        state.statuses.unshift(data);
        return { data };
      },
    },
  };
  const names = new Map([[rest.pulls.list, 'pulls'], [rest.pulls.listFiles, 'files'],
    [rest.pulls.listCommits, 'commits'], [rest.issues.listComments, 'comments'],
    [rest.issues.listEvents, 'events'], [rest.repos.listCommitStatusesForRef, 'statuses']]);
  const github = {
    rest,
    paginate: async (method, params) => {
      const name = names.get(method) || 'unknown';
      calls.push({ method: name, params });
      if (name === 'pulls') return structuredClone(state.open);
      if (name === 'files') return structuredClone(state.files);
      if (name === 'commits') return structuredClone(state.commits);
      if (name === 'comments') return structuredClone(state.comments);
      if (name === 'events') return structuredClone(state.timeline);
      if (name === 'statuses') return structuredClone(state.statuses);
      throw new Error(`Unexpected paginate: ${name}`);
    },
    graphql: async () => ({
      repository: { pullRequest: { reviewThreads: {
        nodes: structuredClone(state.threads), pageInfo: { hasNextPage: false, endCursor: null },
      } } },
    }),
  };
  const core = {
    setFailed: message => failures.push(message),
    warning: message => warnings.push(message),
    info: message => infos.push(message),
    summary: {
      addHeading: text => { summary.push(text); return core.summary; },
      addCodeBlock: text => { summary.push(text); return core.summary; },
      addRaw: text => { summary.push(text); return core.summary; },
      write: async () => {},
    },
  };
  const context = {
    repo: { owner: 'example-org', repo: 'example-repo' },
    eventName: options.eventName || 'pull_request_target',
    payload: options.payload || { action: 'opened', pull_request: { number: f.snapshot.pr.number } },
    ref: options.ref || `refs/heads/${options.branch || 'main'}`,
    serverUrl: 'https://github.example',
    runId: 123,
  };
  return { github, context, core, statuses, failures, warnings, infos, calls, summary, state };
}

const runMock = (m, overrides = {}) => runner.run({ github: m.github, context: m.context, core: m.core,
  policy: POLICY, policySha: POLICY_SHA, policyCommit: BASE, defaultBranch: 'main', now: NOW, ...overrides });

module.exports = { mock, runMock };

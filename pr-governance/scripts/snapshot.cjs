'use strict';

const gate = require('./gate.cjs');

const EVIDENCE_READS = 3;

function snapshotVersion(snapshot) {
  // Only security-relevant fields: mergeability, reactions and other churn must
  // not invalidate an evaluation, while comment edits still do through the
  // timestamp (bodies are never part of a digest).
  const pr = snapshot.pr;
  return gate.digest({
    repository: snapshot.repository,
    policy_commit: snapshot.policyCommit,
    pr: {
      state: pr.state,
      number: pr.number,
      body: pr.body,
      head: pr.head?.sha,
      base: pr.base?.sha,
      base_ref: pr.base?.ref,
      base_repo: pr.base?.repo?.id ?? null,
      labels: (pr.labels || []).map(label => label.name).sort(),
      author: { id: pr.user?.id ?? null, login: pr.user?.login ?? null },
      changed_files: pr.changed_files,
      commits: pr.commits,
    },
    files: snapshot.files,
    commits: (snapshot.commits || []).map(commit => ({
      author: commit.author?.login ?? null,
      committer: commit.committer?.login ?? null,
      verified: commit.commit?.verification?.verified === true,
      parents: Array.isArray(commit.parents) ? commit.parents.length : 0,
    })),
    comments: (snapshot.comments || []).map(gate.stableComment),
    threads: (snapshot.threads || []).map(gate.stableThread),
    timeline: (snapshot.timeline || []).map(event => ({ id: event.id, event: event.event,
      label: event.label?.name ?? null, actor: event.actor?.id ?? null })),
    clearing: (snapshot.statuses || []).filter(status => status.context === 'clearing-label')
      .map(status => ({ context: status.context, state: status.state, description: status.description }))
      .sort((left, right) => (left.description < right.description ? -1 : 1)),
    carried_owner_approval: snapshot.carriedOwnerApproval || null,
    dependabot_base_merges: snapshot.dependabotBaseMerges || null,
    dependabot_policy: snapshot.dependabotPolicy,
  });
}

// Reads the evidence again until two reads in a row agree. A bot often comments while the
// gate runs; an error status for that would block an approval given in the same seconds.
async function stableSnapshot(options, first) {
  const { collect, github, context, number, policyCommit, defaultBranch, head, onRead } = options;
  let previous = first;
  for (let read = 1; read <= EVIDENCE_READS; read += 1) {
    const current = await collect(github, context, number, policyCommit);
    onRead(current);
    if (current.pr.head.sha !== head) throw new Error('Head changed during evaluation');
    const { data: branch } = await github.rest.repos.getBranch({ ...context.repo, branch: defaultBranch });
    if (branch.commit?.sha !== policyCommit) throw new Error('Trusted base changed during evaluation');
    if (current.pr.base.sha !== first.pr.base.sha || current.pr.base.ref !== first.pr.base.ref) throw new Error('Pull request base changed during evaluation');
    if (snapshotVersion(previous) === snapshotVersion(current)) return { previous, current };
    previous = current;
  }
  throw new Error('Evidence changed during evaluation');
}

module.exports = { snapshotVersion, stableSnapshot };

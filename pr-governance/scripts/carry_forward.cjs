'use strict';

// Verified clean-merge carry-forward for `owner-approved`.
// Allows an already head-bound owner approval to survive one or more verified
// merges from the base branch when the PR's changed file set and blob SHAs are
// bit-for-bit identical before and after the merge chain.

const MAX_MERGE_CHAIN = 10;

function filesFingerprint(files, { isSha, digest }) {
  if (!Array.isArray(files) || !files.length) return null;
  const rows = [];
  for (const file of files) {
    if (!file || typeof file.filename !== 'string' || !file.filename
      || typeof file.status !== 'string' || !file.status
      || !isSha(file.sha)
      || !Number.isSafeInteger(file.additions) || !Number.isSafeInteger(file.deletions)) {
      return null;
    }
    rows.push([
      file.filename,
      file.previous_filename || '',
      file.status,
      file.sha,
      file.additions,
      file.deletions,
    ]);
  }
  rows.sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0));
  return digest(rows);
}

function validMergeStep(commit, expectedSha, expectedParent0, isSha) {
  if (!commit || commit.sha !== expectedSha || commit.verified !== true) return false;
  const committer = String(commit.committer_login || '');
  if (committer !== 'web-flow' && !committer.endsWith('[bot]')) return false;
  const parents = Array.isArray(commit.parents) ? commit.parents : [];
  if (parents.length !== 2 || !isSha(parents[0]) || !isSha(parents[1])) return false;
  if (expectedParent0 && parents[0] !== expectedParent0) return false;
  return commit.base_ancestor === true;
}

function ownerApprovalCarriedForward(snapshot, latest, expected, { isSha, digest }) {
  const carried = snapshot.carriedOwnerApproval;
  if (!carried || typeof carried !== 'object' || carried.event_id !== latest.id) return false;
  const headSha = snapshot.pr?.head?.sha;
  const approvedSha = carried.approved_sha;
  if (!isSha(headSha) || !isSha(approvedSha) || approvedSha === headSha) return false;
  const chain = Array.isArray(carried.merge_chain) && carried.merge_chain.length
    ? carried.merge_chain
    : (carried.head_commit ? [{ ...carried.head_commit, base_ancestor: carried.base_ancestor }] : []);
  if (!chain.length || chain.length > MAX_MERGE_CHAIN) return false;
  let cursor = headSha;
  for (let i = 0; i < chain.length; i += 1) {
    const isLast = i === chain.length - 1;
    if (!validMergeStep(chain[i], cursor, isLast ? approvedSha : null, isSha)) return false;
    cursor = chain[i].parents[0];
  }
  if (cursor !== approvedSha) return false;
  const afterLabel = (snapshot.timeline || []).some(
    event => Number.isSafeInteger(event?.id) && event.id > latest.id
      && (event.event === 'head_ref_force_pushed' || event.event === 'base_ref_changed'),
  );
  if (afterLabel) return false;
  const parentBound = Array.isArray(carried.approved_statuses) && carried.approved_statuses.some(
    status => status?.context === 'clearing-label' && status?.state === 'success' && status?.description === expected,
  );
  if (!parentBound) return false;
  const currentFp = filesFingerprint(snapshot.files, { isSha, digest });
  return Boolean(currentFp && carried.approved_files_fingerprint === currentFp);
}

async function isBaseAncestor(github, repo, parentSha, baseSha, isSha) {
  if (parentSha === baseSha) return true;
  if (!isSha(baseSha)) return false;
  const { data } = await github.rest.repos.compareCommitsWithBasehead({
    ...repo, basehead: `${parentSha}...${baseSha}`,
  });
  return data?.status === 'ahead' || data?.status === 'identical';
}

async function collectCarriedOwnerApproval(github, repo, pr, files, commits, timeline, statuses, gate) {
  if (!(pr.labels || []).some(label => label?.name === 'owner-approved')) return null;
  if (!Array.isArray(commits) || !commits.length) return null;
  const latest = (timeline || [])
    .filter(event => (event.event === 'labeled' || event.event === 'unlabeled') && event.label?.name === 'owner-approved')
    .sort((left, right) => right.id - left.id)[0];
  if (!latest || latest.event !== 'labeled' || !Number.isSafeInteger(latest.id)) return null;
  const expected = `owner-approved for PR ${pr.number} at event ${latest.id} on this head`;
  if ((statuses || []).some(s => s.context === 'clearing-label' && s.state === 'success' && s.description === expected)) {
    return null;
  }
  const bySha = new Map(commits.filter(c => c?.sha).map(c => [c.sha, c]));
  const chain = [];
  let cursor = pr.head?.sha;
  let approvedSha = null;
  let approvedStatuses = null;
  try {
    for (let depth = 0; depth < MAX_MERGE_CHAIN; depth += 1) {
      const commit = bySha.get(cursor);
      const parents = Array.isArray(commit?.parents) ? commit.parents.map(p => p?.sha).filter(Boolean) : [];
      if (!commit || parents.length !== 2 || commit.commit?.verification?.verified !== true) return null;
      const committer = String(commit.committer?.login || '');
      if (committer !== 'web-flow' && !committer.endsWith('[bot]')) return null;
      const [parent0, parent1] = parents;
      if (!gate.isSha(parent0) || !gate.isSha(parent1)) return null;
      if (!await isBaseAncestor(github, repo, parent1, pr.base?.sha, gate.isSha)) return null;
      chain.push({ sha: commit.sha, parents, verified: true, committer_login: committer, base_ancestor: true });
      const parentStatuses = await github.paginate(github.rest.repos.listCommitStatusesForRef,
        { ...repo, ref: parent0, per_page: 100 });
      if (parentStatuses.some(s => s.context === 'clearing-label' && s.state === 'success' && s.description === expected)) {
        approvedSha = parent0;
        approvedStatuses = parentStatuses;
        break;
      }
      cursor = parent0;
    }
    if (!approvedSha || !approvedStatuses) return null;
    const { data: prevCmp } = await github.rest.repos.compareCommitsWithBasehead({
      ...repo, basehead: `${pr.base.sha}...${approvedSha}`,
    });
    const prevFiles = Array.isArray(prevCmp?.files) ? prevCmp.files : null;
    if (!prevFiles || prevFiles.length >= 300 || prevFiles.length !== files.length) return null;
    const approvedFilesFingerprint = gate.filesFingerprint(prevFiles);
    if (!approvedFilesFingerprint) return null;
    return {
      event_id: latest.id,
      approved_sha: approvedSha,
      base_ancestor: true,
      approved_files_fingerprint: approvedFilesFingerprint,
      head_commit: chain[0],
      merge_chain: chain,
      approved_statuses: approvedStatuses
        .filter(status => status.context === 'clearing-label')
        .map(status => ({ context: status.context, state: status.state, description: status.description })),
    };
  } catch {
    return null;
  }
}

module.exports = { filesFingerprint, ownerApprovalCarriedForward, collectCarriedOwnerApproval, isBaseAncestor };

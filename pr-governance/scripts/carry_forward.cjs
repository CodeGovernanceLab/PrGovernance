'use strict';

// Verified clean-merge carry-forward for `owner-approved`.
// Allows an already head-bound owner approval to survive a verified merge from
// the base branch when the PR's changed file set and blob SHAs are bit-for-bit
// identical before and after the merge.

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

function ownerApprovalCarriedForward(snapshot, latest, expected, { isSha, digest }) {
  const carried = snapshot.carriedOwnerApproval;
  if (!carried || typeof carried !== 'object' || carried.event_id !== latest.id) return false;
  const headSha = snapshot.pr?.head?.sha;
  const approvedSha = carried.approved_sha;
  if (!isSha(headSha) || !isSha(approvedSha) || approvedSha === headSha) return false;
  const commit = carried.head_commit;
  if (!commit || commit.sha !== headSha || commit.verified !== true) return false;
  const committer = String(commit.committer_login || '');
  if (committer !== 'web-flow' && !committer.endsWith('[bot]')) return false;
  const parents = Array.isArray(commit.parents) ? commit.parents : [];
  if (parents.length !== 2 || parents[0] !== approvedSha || !isSha(parents[1])) return false;
  if (carried.base_ancestor !== true) return false;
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
  const headCommit = commits.find(c => c?.sha === pr.head?.sha) || commits.at(-1);
  const parents = Array.isArray(headCommit?.parents) ? headCommit.parents.map(p => p?.sha).filter(Boolean) : [];
  if (!headCommit || headCommit.sha !== pr.head?.sha || parents.length !== 2) return null;
  if (headCommit.commit?.verification?.verified !== true) return null;
  const committer = String(headCommit.committer?.login || '');
  if (committer !== 'web-flow' && !committer.endsWith('[bot]')) return null;
  const [approvedSha, baseParentSha] = parents;
  if (!gate.isSha(approvedSha) || !gate.isSha(baseParentSha)) return null;
  try {
    const approvedStatuses = await github.paginate(github.rest.repos.listCommitStatusesForRef,
      { ...repo, ref: approvedSha, per_page: 100 });
    if (!approvedStatuses.some(s => s.context === 'clearing-label' && s.state === 'success' && s.description === expected)) {
      return null;
    }
    let baseAncestor = baseParentSha === pr.base?.sha;
    if (!baseAncestor && gate.isSha(pr.base?.sha)) {
      const { data: baseCmp } = await github.rest.repos.compareCommitsWithBasehead({
        ...repo, basehead: `${baseParentSha}...${pr.base.sha}`,
      });
      baseAncestor = baseCmp?.status === 'ahead' || baseCmp?.status === 'identical';
    }
    if (!baseAncestor) return null;
    const { data: prevCmp } = await github.rest.repos.compareCommitsWithBasehead({
      ...repo, basehead: `${baseParentSha}...${approvedSha}`,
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
      head_commit: { sha: headCommit.sha, parents, verified: true, committer_login: committer },
      approved_statuses: approvedStatuses
        .filter(status => status.context === 'clearing-label')
        .map(status => ({ context: status.context, state: status.state, description: status.description })),
    };
  } catch {
    return null;
  }
}

module.exports = { filesFingerprint, ownerApprovalCarriedForward, collectCarriedOwnerApproval };

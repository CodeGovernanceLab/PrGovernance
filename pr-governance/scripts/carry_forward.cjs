'use strict';

// Same-diff carry-forward for `owner-approved`.
// An owner approval is bound to one head. It survives a base-branch update only
// when the PR's own diff (`merge-base(base, head)..head`) is byte-identical for
// the approved head and the new head, after dropping only the values that the
// base branch can move without touching the PR's own change: blob ids on
// `index` lines of text files, hunk start lines and the hunk function context.
// Whitespace, context lines, modes, renames and binary blob ids stay in the id,
// so any other difference voids the approval.

const { createHash } = require('node:crypto');

const MAX_MERGE_CHAIN = 10;
const HOLD_LABEL = 'do-not-merge/hold';
const MAX_DIFF_BYTES = 16 * 1024 * 1024;
const PATCH_ID_RE = /^[a-f0-9]{64}$/;

// Works on the diff bytes as a latin1 string (one char per byte), so nothing is
// decoded or re-encoded. Only three things are rewritten: the blob ids on `index`
// lines of text sections, the hunk-header start lines and the hunk function
// context. Every other byte, including a missing final newline marker, stays.
// A diff that is not complete (truncated hunk, no trailing newline, over the cap,
// or already decoded lossily) has no id.
function diffBytes(diff) {
  if (Buffer.isBuffer(diff) || diff instanceof Uint8Array) return Buffer.from(diff);
  if (diff instanceof ArrayBuffer) return Buffer.from(new Uint8Array(diff));
  if (typeof diff !== 'string' || diff.includes('\uFFFD')) return null;
  return Buffer.from(diff, 'utf8');
}

function normalizeSection(lines) {
  // A binary change has no hunk, so its blob ids are the only content evidence.
  const binary = lines.some(line => line === 'GIT binary patch' || /^Binary files [^\n]* differ$/.test(line));
  const out = [];
  let left = null;
  for (const line of lines) {
    if (left) {
      const mark = line[0];
      if (mark === ' ') { left.old -= 1; left.new -= 1; } else if (mark === '-') left.old -= 1;
      else if (mark === '+') left.new -= 1;
      else if (mark !== '\\') return null;
      if (left.old < 0 || left.new < 0) return null;
      if (left.old === 0 && left.new === 0) left = null;
      out.push(line);
      continue;
    }
    const hunk = /^@@ -\d+((?:,(\d+))?) \+\d+((?:,(\d+))?) @@/.exec(line);
    const index = /^index [0-9a-f]+\.\.[0-9a-f]+([^\n]*)$/.exec(line);
    if (hunk) {
      left = { old: hunk[2] === undefined ? 1 : Number(hunk[2]), new: hunk[4] === undefined ? 1 : Number(hunk[4]) };
      out.push(`@@ -${hunk[1]} +${hunk[3]} @@`);
      if (left.old === 0 && left.new === 0) left = null;
    } else if (index && !binary) {
      out.push(`index ..${index[1]}`);
    } else {
      out.push(line);
    }
  }
  return left ? null : out;
}

function normalizedPatchId(diff) {
  const bytes = diffBytes(diff);
  if (!bytes || bytes.length > MAX_DIFF_BYTES) return null;
  const text = bytes.toString('latin1');
  if (!text.startsWith('diff --git ') || !text.endsWith('\n')) return null;
  const hash = createHash('sha256');
  for (const section of text.split(/^(?=diff --git )/m)) {
    const lines = normalizeSection(section.slice(0, -1).split('\n'));
    if (!lines) return null;
    hash.update(Buffer.from(`${lines.join('\n')}\n`, 'latin1'));
  }
  return hash.digest('hex');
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

function ownerApprovalCarriedForward(snapshot, latest, expected, { isSha }) {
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
  if ((snapshot.pr?.labels || []).some(label => label?.name === HOLD_LABEL)) return false;
  if (carried.head_sha !== headSha || carried.base_sha !== snapshot.pr?.base?.sha) return false;
  const afterLabel = (snapshot.timeline || []).some(
    event => Number.isSafeInteger(event?.id) && event.id > latest.id
      && (event.event === 'head_ref_force_pushed' || event.event === 'base_ref_changed'),
  );
  if (afterLabel) return false;
  const parentBound = Array.isArray(carried.approved_statuses) && carried.approved_statuses.some(
    status => status?.context === 'clearing-label' && status?.state === 'success' && status?.description === expected,
  );
  if (!parentBound) return false;
  return PATCH_ID_RE.test(carried.approved_patch_id || '')
    && carried.approved_patch_id === carried.head_patch_id;
}

async function isBaseAncestor(github, repo, parentSha, baseSha, isSha) {
  if (parentSha === baseSha) return true;
  if (!isSha(baseSha)) return false;
  const { data } = await github.rest.repos.compareCommitsWithBasehead({
    ...repo, basehead: `${parentSha}...${baseSha}`,
  });
  return data?.status === 'ahead' || data?.status === 'identical';
}

// The compare diff of `base...sha` is taken from the merge base, so it is the
// PR's own diff for that commit. An unfetchable commit or an oversized diff
// yields null, which never carries.
async function patchIdAt(github, repo, baseSha, sha, { isSha }) {
  if (!isSha(baseSha) || !isSha(sha)) return null;
  const { data } = await github.rest.repos.compareCommitsWithBasehead({
    ...repo, basehead: `${baseSha}...${sha}`, headers: { accept: 'application/vnd.github.diff' },
  });
  return normalizedPatchId(data);
}

async function collectCarriedOwnerApproval(github, repo, pr, commits, timeline, statuses, gate) {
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
    const approvedPatchId = await patchIdAt(github, repo, pr.base.sha, approvedSha, gate);
    const headPatchId = await patchIdAt(github, repo, pr.base.sha, pr.head.sha, gate);
    if (!approvedPatchId || !headPatchId) return null;
    return {
      event_id: latest.id,
      approved_sha: approvedSha,
      head_sha: pr.head.sha,
      base_sha: pr.base.sha,
      base_ancestor: true,
      approved_patch_id: approvedPatchId,
      head_patch_id: headPatchId,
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

// What the gate records and prints for a carried approval: old head, new head
// and the patch-id both heads share.
const carryRecord = snapshot => ({
  carried_from: snapshot.carriedOwnerApproval.approved_sha,
  carried_to: snapshot.pr.head.sha,
  patch_id: snapshot.carriedOwnerApproval.head_patch_id,
});

const carryNote = record => (record?.carried_from
  ? ` (carried ${record.carried_from.slice(0, 7)}->${record.carried_to.slice(0, 7)}, patch-id ${record.patch_id.slice(0, 12)})`
  : '');

module.exports = { carryRecord, carryNote, normalizedPatchId, ownerApprovalCarriedForward, collectCarriedOwnerApproval, isBaseAncestor };

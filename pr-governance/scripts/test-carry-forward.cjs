'use strict';

// Same-diff carry-forward of `owner-approved`, from the collector that reads the
// approved and the new head through the compare API to the gate verdict.

const test = require('node:test');
const assert = require('node:assert/strict');
const gate = require('./gate.cjs');
const { normalizedPatchId, collectCarriedOwnerApproval } = require('./carry_forward.cjs');
const vectors = require('./carry-patch-id-vectors.json');
const { fixture, receiptMarker, labelEvent, HEAD, BASE, POLICY_SHA, NOW } = require('./fixtures.cjs');

const APPROVED = '1'.repeat(40);
const MAIN_SIDE = '2'.repeat(40);
const LABEL_ID = 7000;
const digest = gate.digest;

const diffOf = ({ index = '1111111..2222222', start = 10, context = 'function a()', body = ['-before', '+after'] } = {}) => [
  'diff --git a/src/view.js b/src/view.js',
  `index ${index} 100644`,
  '--- a/src/view.js',
  '+++ b/src/view.js',
  `@@ -${start},${2 + body.filter(l => !l.startsWith('+')).length} +${start},${2 + body.filter(l => !l.startsWith('-')).length} @@ ${context}`,
  ' keep',
  ...body,
  ' keep',
  '',
].join('\n');

const mergeCommit = (sha, parents, extra = {}) => ({
  sha,
  parents: parents.map(item => ({ sha: item })),
  committer: { login: extra.committer ?? 'web-flow' },
  commit: { verification: { verified: extra.verified ?? true } },
});

const expectedDescription = number => `owner-approved for PR ${number} at event ${LABEL_ID} on this head`;

// A pull request whose head is a merge of the base into the approved commit.
function scenario({ approvedDiff = diffOf(), headDiff = diffOf({ index: '3333333..4444444', start: 42, context: 'function b()' }),
  commits, unreachable = false, actor, compareAncestor = 'ahead' } = {}) {
  const f = receiptMarker(fixture({ path: 'config/settings.json' }));
  const record = labelEvent(f, { id: LABEL_ID, name: 'owner-approved', ...(actor ? { actor } : {}) });
  const description = expectedDescription(f.snapshot.pr.number);
  const prCommits = commits || [mergeCommit(HEAD, [APPROVED, MAIN_SIDE])];
  const diffs = { [`${BASE}...${APPROVED}`]: approvedDiff, [`${BASE}...${HEAD}`]: headDiff };
  const calls = [];
  const github = {
    paginate: async (fn, params) => (params.ref === APPROVED
      ? [{ context: 'clearing-label', state: 'success', description }] : []),
    rest: { repos: {
      listCommitStatusesForRef: 'statuses',
      compareCommitsWithBasehead: async params => {
        calls.push(params.basehead);
        if (params.headers?.accept === 'application/vnd.github.diff') {
          if (unreachable && params.basehead.endsWith(APPROVED)) throw Object.assign(new Error('Not Found'), { status: 404 });
          return { data: diffs[params.basehead] };
        }
        return { data: { status: compareAncestor } };
      },
    } },
  };
  return { f, record, github, prCommits, calls };
}

const collect = async s => {
  const carried = await collectCarriedOwnerApproval(s.github, { owner: 'o', repo: 'r' }, s.f.snapshot.pr,
    s.prCommits, s.f.snapshot.timeline, s.f.snapshot.statuses, gate);
  if (carried) s.f.snapshot.carriedOwnerApproval = carried;
  return carried;
};
const evaluate = f => gate.evaluate(f.snapshot, f.policy, POLICY_SHA, NOW);

test('a clean merge of the base gives the same diff and carries the approval', async () => {
  const s = scenario();
  const carried = await collect(s);
  assert.equal(carried.approved_patch_id, carried.head_patch_id);
  const result = evaluate(s.f);
  assert.equal(result.labels.applied, 'owner');
  assert.equal(result.labels.records['owner-approved'].carried_from, APPROVED);
  assert.equal(result.labels.records['owner-approved'].carried_to, HEAD);
  assert.equal(result.labels.records['owner-approved'].patch_id, carried.head_patch_id);
  assert.equal(result.allowed, true);
  assert.deepEqual(s.calls.filter(call => call.includes('...') && call.startsWith(BASE)).sort(),
    [`${BASE}...${APPROVED}`, `${BASE}...${HEAD}`].sort());
});

test('a conflict-resolution edit inside the merge voids the approval', async () => {
  const s = scenario({ headDiff: diffOf({ index: '3333333..4444444', start: 42, body: ['-before', '+after', '+extra'] }) });
  const carried = await collect(s);
  assert.notEqual(carried.approved_patch_id, carried.head_patch_id);
  assert.equal(evaluate(s.f).labels.applied, null);
  assert.equal(evaluate(s.f).allowed, false);
});

test('a whitespace-only edit voids the approval', async () => {
  const s = scenario({ headDiff: diffOf({ index: '3333333..4444444', body: ['-before', '+after '] }) });
  await collect(s);
  assert.equal(evaluate(s.f).labels.applied, null);
});

test('a new commit on the pull request is not a base merge and never carries', async () => {
  const feature = '5'.repeat(40);
  const plain = { sha: HEAD, parents: [{ sha: feature }], committer: { login: 'author' },
    commit: { verification: { verified: false } } };
  const s = scenario({ commits: [plain] });
  assert.equal(await collect(s), null);
  assert.equal(evaluate(s.f).labels.applied, null);

  // A new commit below the merge also breaks the chain before the approved head.
  const s2 = scenario({ commits: [mergeCommit(HEAD, [feature, MAIN_SIDE]), { ...plain, sha: feature }] });
  assert.equal(await collect(s2), null);
});

test('an approved head that can no longer be fetched never carries', async () => {
  const s = scenario({ unreachable: true });
  assert.equal(await collect(s), null);
  assert.equal(evaluate(s.f).labels.applied, null);
  const empty = scenario({ approvedDiff: '' });
  assert.equal(await collect(empty), null);
});

test('a merge whose second parent is not on the base never carries', async () => {
  const s = scenario({ compareAncestor: 'diverged' });
  assert.equal(await collect(s), null);
});

test('an unverified or human-committed merge never carries', async () => {
  for (const extra of [{ verified: false }, { committer: 'developer' }]) {
    const s = scenario({ commits: [mergeCommit(HEAD, [APPROVED, MAIN_SIDE], extra)] });
    assert.equal(await collect(s), null);
  }
});

test('a label from a non-owner actor is never carried', async () => {
  const s = scenario({ actor: { id: 5, login: 'author' } });
  await collect(s);
  assert.equal(evaluate(s.f).labels.applied, null);
  assert.equal(evaluate(s.f).allowed, false);
});

test('a head that already has its own record needs no carry', async () => {
  const s = scenario();
  s.f.snapshot.statuses.push({ context: 'clearing-label', state: 'success', description: expectedDescription(s.f.snapshot.pr.number) });
  assert.equal(await collect(s), null);
});

test('a later force-push or base change voids a collected carry', async () => {
  const s = scenario();
  await collect(s);
  s.f.snapshot.timeline.push({ id: LABEL_ID + 1, event: 'base_ref_changed' });
  assert.equal(evaluate(s.f).labels.applied, null);
});

test('the patch-id ignores only base-driven movement', () => {
  const id = diff => normalizedPatchId(diff);
  const reference = id(diffOf());
  assert.match(reference, /^[a-f0-9]{64}$/);
  assert.equal(id(diffOf({ index: '9999999..8888888', start: 99, context: 'other()' })), reference);
  assert.notEqual(id(diffOf({ body: ['-before', '+after', '+more'] })), reference);
  assert.notEqual(id(diffOf({ body: ['-before ', '+after'] })), reference);
  assert.notEqual(id(diffOf({ body: ['-other', '+after'] })), reference);
  assert.equal(normalizedPatchId(''), null);
  assert.equal(normalizedPatchId(undefined), null);
  assert.equal(normalizedPatchId('not a diff'), null);
});

test('a binary change keeps its blob ids in the patch-id', () => {
  const binary = index => ['diff --git a/logo.png b/logo.png', `index ${index} 100644`,
    'Binary files a/logo.png and b/logo.png differ', ''].join('\n');
  const id = diff => normalizedPatchId(diff);
  assert.equal(id(binary('1111111..2222222')), id(binary('1111111..2222222')));
  assert.notEqual(id(binary('1111111..2222222')), id(binary('1111111..3333333')));
});

test('shared patch-id vectors give the same ids as the AgentOps implementation', () => {
  assert.ok(vectors.vectors.length >= 12);
  for (const vector of vectors.vectors) {
    assert.equal(normalizedPatchId(vector.diff), vector.id, vector.name);
  }
  assert.equal(normalizedPatchId(Buffer.from(vectors.vectors[0].diff)), vectors.vectors[0].id);
});

test('a lossy or truncated diff has no patch-id', () => {
  const raw = Buffer.concat([Buffer.from(diffOf().replace('+after', '+af')), Buffer.from([0xff, 0xfe]), Buffer.from('\n')]);
  assert.notEqual(normalizedPatchId(raw), null); // raw bytes are hashed as they are
  assert.equal(normalizedPatchId(diffOf().replace('+after', '+af\ufffd')), null);
  assert.equal(normalizedPatchId(diffOf().slice(0, -1)), null);
  assert.equal(normalizedPatchId(diffOf().replace(' keep\n', '')), null);
  assert.equal(normalizedPatchId(Buffer.alloc(16 * 1024 * 1024 + 1, 0x61)), null);
});

test('the hold label blocks a carry', async () => {
  const s = scenario();
  await collect(s);
  assert.equal(evaluate(s.f).labels.applied, 'owner');
  s.f.snapshot.pr.labels.push({ name: 'do-not-merge/hold' });
  assert.equal(evaluate(s.f).labels.applied, null);
  assert.equal(evaluate(s.f).allowed, false);
});

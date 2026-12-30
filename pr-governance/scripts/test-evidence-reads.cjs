'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture, receiptMarker, NOW } = require('./fixtures.cjs');
const { mock, runMock } = require('./runner-mock.cjs');

// `change` runs right before the second read of the evidence, and before every later one with `always`.
function concurrently(change, always = false) {
  const f = receiptMarker(fixture());
  const m = mock(f);
  const get = m.github.rest.pulls.get;
  let reads = 0;
  m.github.rest.pulls.get = async () => {
    reads += 1;
    if (reads === 3 || (always && reads > 3)) change[1](f, m, reads);
    return get();
  };
  return m;
}
const MOVED = [
  ['head', (f, m) => { m.state.pull.head = { sha: 'e'.repeat(40) }; }],
  ['base', (f, m) => { m.state.pull.base = { ...m.state.pull.base, sha: 'e'.repeat(40) }; }],
  ['target branch', (f, m) => { m.state.pull.base = { ...m.state.pull.base, ref: 'release' }; }],
  ['policy', (f, m) => { m.state.branch = 'f'.repeat(40); }],
];
const EVIDENCE = [
  ['body', (f, m, n) => { m.state.pull.body = `changed during evaluation ${n}`; }],
  ['evidence', (f, m, n) => { f.snapshot.comments[0].updated_at = new Date((NOW + n) * 1000).toISOString(); }],
  ['thread', (f, m, n) => { f.snapshot.threads.push({ id: `PRRT_${n}`, isResolved: false, author: { login: 'chatgpt-codex-connector' } }); }],
  ['labels', (f, m, n) => { m.state.pull.labels = [{ name: n === 3 ? 'owner-approved' : `other-${n}` }]; }],
];

for (const [change, always] of [...MOVED.map(item => [item, false]), ...EVIDENCE.map(item => [item, true])]) {
  test(`a ${change[0]} that ${always ? 'keeps changing' : 'moves'} during evaluation publishes only errors`, async () => {
    const m = concurrently(change, always);
    await runMock(m);
    assert.ok(m.statuses.some(status => status.state === 'error'), 'an error status must be published');
    assert.ok(m.statuses.every(status => status.state !== 'success'), 'no success may be published');
    assert.equal(m.failures.length, 1);
  });
}

for (const change of EVIDENCE) {
  test(`one ${change[0]} change during evaluation gives the verdict of the new evidence`, async () => {
    const m = concurrently(change);
    await runMock(m);
    const f = receiptMarker(fixture());
    const fresh = mock(f);
    change[1](f, fresh, 3);
    await runMock(fresh);
    const verdict = item => item.statuses.map(({ context, state, description }) => [context, state, description]);
    assert.deepEqual(verdict(m), verdict(fresh));
    assert.ok(m.statuses.length === 3 && m.statuses.every(status => !/Evaluation failed/.test(status.description)));
  });
}

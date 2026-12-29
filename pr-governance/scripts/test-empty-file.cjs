'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { verifiedEmptyFile } = require('./empty_file.cjs');

const EMPTY = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';
const ADDED = ['new file mode 100644', 'index 000000000..e69de29bb'];
const REMOVED = ['deleted file mode 100644', 'index e69de29bb..000000000'];
const check = (status, lines, change = {}) => verifiedEmptyFile(
  { filename: 'src/pkg/__init__.py', status, sha: EMPTY, additions: 0, deletions: 0, ...change },
  ['diff --git a/src/pkg/__init__.py b/src/pkg/__init__.py', ...lines]);

test('an added or removed empty file is proven by the fixed empty blob id', () => {
  assert.equal(check('added', ADDED), true);
  assert.equal(check('removed', REMOVED), true);
});

for (const [name, ...args] of [
  ['blob with content', 'added', ['new file mode 100644', 'index 000000000..ddddddddd'], { sha: 'd'.repeat(40) }],
  ['blob id that differs from the diff', 'added', ADDED, { sha: 'd'.repeat(40) }],
  ['diff of a removal for a new file', 'added', REMOVED],
  ['new link', 'added', ['new file mode 120000', ADDED[1]]],
  ['further line', 'added', [...ADDED, 'Binary files /dev/null and b/x differ']],
  ['reported line', 'added', ADDED, { additions: 1 }],
  ['modified file', 'modified', ADDED],
  ['renamed file', 'added', ADDED, { previous_filename: 'src/old.py' }],
  ['unknown status', 'constructor', ADDED],
]) test(`no proof: ${name}`, () => assert.equal(check(...args), false));

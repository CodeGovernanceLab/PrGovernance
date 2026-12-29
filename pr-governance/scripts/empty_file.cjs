'use strict';

// Git's object id for empty content is fixed, so an added or removed file whose blob is this id
// provably holds nothing. GitHub sends no hunk for it, only the mode and index lines.
const EMPTY_BLOB_SHA = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';
const EMPTY_FILE_LINES = {
  added: ['new file mode 100644', /^index 0{7,40}\.\.e69de29[0-9a-f]{0,33}$/],
  removed: ['deleted file mode 100644', /^index e69de29[0-9a-f]{0,33}\.\.0{7,40}$/],
};

function verifiedEmptyFile(file, lines) {
  const [mode, index] = Object.hasOwn(EMPTY_FILE_LINES, file.status) ? EMPTY_FILE_LINES[file.status] : [];
  return Boolean(mode) && file.previous_filename == null && file.patch == null
    && file.additions === 0 && file.deletions === 0 && file.sha === EMPTY_BLOB_SHA
    && lines.length === 3 && lines[1] === mode && index.test(lines[2]);
}

module.exports = { verifiedEmptyFile };

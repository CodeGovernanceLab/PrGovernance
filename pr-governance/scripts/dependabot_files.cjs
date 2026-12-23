'use strict';

// Pure per-file rules for Dependabot updates: manifests, action repins and patch completeness.

const isWorkflowPath = path => path.startsWith('.github/workflows/');

// The files endpoint may omit large text patches. Collection can recover them
// from an immutable compare diff; classification still requires exact counts.
function completePatch(file) {
  const patch = typeof file.patch === 'string' ? file.patch : '';
  const lines = patch.split('\n');
  return lines.filter(line => line.startsWith('+')).length === file.additions
    && lines.filter(line => line.startsWith('-')).length === file.deletions
    && Boolean(patch || (file.additions === 0 && file.deletions === 0 && file.status === 'renamed'));
}

// A Dependabot repin keeps the action and changes only its ref. Swapping in a
// different action is a different change and takes the normal tier.
function actionRepinTargets(file) {
  if (typeof file.patch !== 'string' || !file.patch) return null;
  const changed = file.patch.split('\n')
    .filter(line => /^[+-]/.test(line) && !/^(?:\+\+\+|---)/.test(line))
    .map(line => ({ sign: line[0], text: line.slice(1) }));
  const pinned = changed.filter(entry => /^\s*-?\s*uses\s*:/.test(entry.text));
  if (!pinned.length || pinned.length !== changed.length) return null;
  const targets = sign => pinned.filter(entry => entry.sign === sign)
    .map(entry => /^\s*-?\s*uses\s*:\s*["']?([^@"'\s]+)@/.exec(entry.text)?.[1] ?? null);
  const removed = targets('-');
  const added = targets('+');
  if (!(removed.length > 0 && removed.length === added.length
    && removed.every((target, index) => target !== null && target === added[index]))) return null;
  return removed;
}

// Dependency manifests and lockfiles that Dependabot updates without executable code.
const DEPENDABOT_MANIFEST_FILE_RE = /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|npm-shrinkwrap\.json|pyproject\.toml|uv\.lock|poetry\.lock|Pipfile(?:\.lock)?|requirements(?:[-_.A-Za-z0-9]+)?\.txt|setup\.cfg|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|Gemfile(?:\.lock)?|Package\.swift|Package\.resolved|Podfile(?:\.lock)?|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|gradle\.lockfile|libs\.versions\.toml|pom\.xml|composer\.json|composer\.lock|pubspec\.yaml|pubspec\.lock|mix\.exs|mix\.lock|Directory\.Packages\.props|packages\.lock\.json|\.terraform\.lock\.hcl)$/i;

function isDependencyManifestFile(filePath) {
  const clean = String(filePath || '').trim().replace(/^\.\//, '');
  if (!clean) return false;
  return DEPENDABOT_MANIFEST_FILE_RE.test(clean);
}

// A workflow edit that only moves actions to new full commit SHAs is as routine as
// a lockfile bump. It keeps its risk tier; only the template body is not required.
function isPinnedActionRepin(file) {
  if (!isWorkflowPath(file.filename) || file.status !== 'modified' || file.previous_filename) return false;
  if (!completePatch(file) || !actionRepinTargets(file)) return false;
  return file.patch.split('\n').filter(line => line.startsWith('+'))
    .every(line => /^\+\s*-?\s*uses\s*:\s*["']?[^@"'\s]+@[0-9a-f]{40}["']?\s*(?:#.*)?$/.test(line));
}

// Files a template-exempt Dependabot pull request may touch.
function isRoutineUpdateFile(file) {
  if (!file || typeof file.filename !== 'string' || !file.filename) return false;
  if (isPinnedActionRepin(file)) return true;
  return isDependencyManifestFile(file.filename)
    && (!file.previous_filename || isDependencyManifestFile(file.previous_filename));
}

module.exports = { isWorkflowPath, completePatch, actionRepinTargets, isDependencyManifestFile,
  isPinnedActionRepin, isRoutineUpdateFile };

#!/usr/bin/env node
// Move every repository that consumes this action onto one revision.
//
//   node scripts/sync-pins.mjs --sha <40-hex> [--dry-run] [--org <login>]
//
// The list lives in scripts/repos.json so the blast radius is reviewable. Each
// repository gets one branch and one pull request; nothing is force-pushed and a
// repository that already points at the target is skipped.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ACTION = 'Pigbibi/PrGovernance';

const args = process.argv.slice(2);
const flag = name => args.includes(name);
const value = name => {
  const index = args.indexOf(name);
  return index === -1 ? null : args[index + 1];
};

const sha = value('--sha');
if (!/^[a-f0-9]{40}$/.test(sha ?? '')) {
  console.error('Pass --sha with the 40-character commit to pin.');
  process.exit(2);
}
const dryRun = flag('--dry-run');
const onlyOrg = value('--org');
const short = sha.slice(0, 8);

const repos = JSON.parse(readFileSync(join(HERE, 'repos.json'), 'utf8')).repositories
  .filter(entry => !onlyOrg || entry.startsWith(`${onlyOrg}/`));

const gh = (...argv) => execFileSync('gh', argv, { encoding: 'utf8' });
const api = (path, init) => JSON.parse(gh('api', path, ...(init ?? [])));

function workflowFiles(repo) {
  const listing = api(`repos/${repo}/contents/.github/workflows`);
  return listing.map(item => item.name).filter(name => /\.ya?ml$/.test(name));
}

function fileAt(repo, path, branch) {
  const meta = api(`repos/${repo}/contents/${path}?ref=${branch}`);
  return { content: Buffer.from(meta.content, 'base64').toString('utf8'), sha: meta.sha };
}

function pinned(content) {
  return [...content.matchAll(new RegExp(`${ACTION}[^@\\s]*@([a-f0-9]{40})`, 'g'))]
    .map(match => match[1]);
}

function createBranch(repo, branch, base) {
  const head = api(`repos/${repo}/git/ref/heads/${base}`).object.sha;
  gh('api', '-X', 'POST', `repos/${repo}/git/refs`, '-f', `ref=refs/heads/${branch}`, '-f', `sha=${head}`);
}

function put(repo, path, content, blobSha, branch, message) {
  const payload = JSON.stringify({
    message, branch, sha: blobSha,
    content: Buffer.from(content, 'utf8').toString('base64'),
  });
  execFileSync('gh', ['api', '-X', 'PUT', `repos/${repo}/contents/${path}`, '--input', '-'],
    { input: payload, stdio: ['pipe', 'pipe', 'pipe'] });
}

function openPull(repo, branch, base, title, text) {
  return gh('pr', 'create', '-R', repo, '--title', title, '--body', text,
    '--base', base, '--head', branch).trim();
}

const body = [
  '## AI assistance', '', 'DeepSeek Harness prepared the pin and this body.', '',
  '## What changed', '',
  `Every \`${ACTION}\` reference moves to \`${sha}\`, so this repository shares one`,
  'revision of the governance action with the rest of the estate.', '',
  '## How verified', '',
  'The target revision passed its own suites in its pull request; this change',
  'only rewrites the pin.', '',
  '## Why', '',
  'A pinned action only takes effect at the revision each repository names, so a',
  'fix that lands here does nothing until every consumer moves.', '',
  '## Risk', '', 'R2, workflow definitions only. Every required check still runs.', '',
].join('\n');

let opened = 0;
let skipped = 0;
for (const repo of repos) {
  let files;
  let base;
  try {
    base = api(`repos/${repo}`).default_branch;
    files = workflowFiles(repo);
  } catch {
    console.log(`${repo}: unreadable, skipped`);
    skipped += 1;
    continue;
  }
  const pending = [];
  for (const name of files) {
    const path = `.github/workflows/${name}`;
    const { content, sha: blob } = fileAt(repo, path, base);
    const refs = pinned(content).filter(ref => ref !== sha);
    if (refs.length) pending.push({ path, content, blob, refs });
  }
  if (!pending.length) {
    console.log(`${repo}: already on ${short}`);
    skipped += 1;
    continue;
  }
  if (dryRun) {
    console.log(`${repo}: would update ${pending.map(item => item.path).join(', ')}`);
    opened += 1;
    continue;
  }
  const branch = `chore/pin-prgovernance-${short}`;
  createBranch(repo, branch, base);
  for (const item of pending) {
    const next = item.refs.reduce((text, ref) => text.split(ref).join(sha), item.content);
    put(repo, item.path, next, item.blob, branch, `chore(governance): pin ${ACTION} to ${short}`);
  }
  console.log(`${repo}: ${openPull(repo, branch, base, `chore(governance): pin ${ACTION} to ${short}`, body)}`);
  opened += 1;
}

console.log(`\n${dryRun ? 'would open' : 'opened'} ${opened}, skipped ${skipped}.`);

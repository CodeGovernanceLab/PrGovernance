#!/usr/bin/env node
// Move every repository that consumes this action onto one revision.
//
//   node scripts/sync-pins.mjs --sha <40-hex> [--dry-run] [--org <login>] [--repo <owner/repo>]...
//
// The list lives in scripts/repos.json so the blast radius is reviewable. Each
// repository gets one branch and one pull request; nothing is force-pushed, a
// repository that already points at the target is skipped, and a failure in one
// repository does not stop the rest.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ACTION = 'CodeGovernanceLab/PrGovernance';
const SHA = /^[a-f0-9]{40}$/;

// Any ref counts: a repository pinned to a tag or a branch is still wrong, and
// reporting it is better than silently calling it synced.
export function pinnedRefs(content) {
  return [...String(content).matchAll(new RegExp(`${ACTION}[^@\\s]*@([^\\s'"]+)`, 'g'))]
    .map(match => match[1]);
}

// Only the ref of a governance reference changes. The same text elsewhere, such as a
// branch filter or another action on `main`, stays as it is.
export function replacePins(content, sha) {
  return String(content).replace(new RegExp(`(${ACTION}[^@\\s]*@)[^\\s'"]+`, 'g'), `$1${sha}`);
}

export function replacementRefs(content, sha) {
  return pinnedRefs(content).filter(ref => ref !== sha);
}

export function parseExtraRepos(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--repo' && argv[i + 1]) {
      out.push(argv[i + 1].trim());
      i += 1;
    }
  }
  return out.filter(Boolean);
}

export function findConflictingGovernancePr(openPulls, targetBranch) {
  return (Array.isArray(openPulls) ? openPulls : []).find(pr => {
    const ref = String(pr?.head?.ref || '');
    return ref && ref !== targetBranch && /^chore\/retire-/.test(ref);
  }) || null;
}

const gh = (...argv) => execFileSync('gh', argv, { encoding: 'utf8' });

function api(path, ...rest) {
  return JSON.parse(gh('api', path, ...rest));
}

// The API drops connections under load; a read is safe to repeat.
function retry(read, attempts = 3) {
  let last;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return read();
    } catch (error) {
      last = error;
      if (!/EOF|ECONNRESET|connection reset|timeout/i.test(error.message)) throw error;
    }
  }
  throw last;
}

function workflowFiles(repo) {
  return retry(() => api(`repos/${repo}/contents/.github/workflows`))
    .map(item => item.name).filter(name => /\.ya?ml$/.test(name));
}

function fileAt(repo, path, branch) {
  const meta = retry(() => api(`repos/${repo}/contents/${path}?ref=${branch}`));
  return { content: Buffer.from(meta.content, 'base64').toString('utf8'), sha: meta.sha };
}

function createBranch(repo, branch, base) {
  try {
    api(`repos/${repo}/git/ref/heads/${branch}`);
    return; // an earlier run already made it
  } catch {
    const head = api(`repos/${repo}/git/ref/heads/${base}`).object.sha;
    gh('api', '-X', 'POST', `repos/${repo}/git/refs`, '-f', `ref=refs/heads/${branch}`, '-f', `sha=${head}`);
  }
}

function put(repo, path, content, blobSha, branch, message) {
  const payload = JSON.stringify({
    message, branch, sha: blobSha,
    content: Buffer.from(content, 'utf8').toString('base64'),
  });
  const send = () => execFileSync('gh', ['api', '-X', 'PUT', `repos/${repo}/contents/${path}`, '--input', '-'],
    { input: payload, stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    send();
  } catch (error) {
    if (!/unexpected EOF|ECONNRESET|connection reset|timeout/i.test(error.message)) throw error;
    send();
  }
}

function existingPull(repo, branch) {
  const rows = JSON.parse(gh('pr', 'list', '-R', repo, '--state', 'open', '--json', 'headRefName,url,number'));
  return rows.find(row => row.headRefName === branch) ?? null;
}

function openPull(repo, branch, base, title, body) {
  const existing = existingPull(repo, branch);
  if (existing) return existing.url;
  return gh('pr', 'create', '-R', repo, '--title', title, '--body', body,
    '--base', base, '--head', branch).trim();
}

const BODY = [
  '## AI assistance', '', 'DeepSeek Harness prepared the pin and this body.', '',
  '## What changed', '',
  `Every \`${ACTION}\` reference moves to one revision so this repository`,
  'matches the rest of the estate.', '',
  '## How verified', '',
  'The target revision passed its own suites in its pull request; this change',
  'only rewrites the pin.', '',
  '## Why', '',
  'A pinned action only takes effect at the revision each repository names, so a', 
  'fix that lands in the action does nothing until every consumer moves.', '',
  '## Risk', '', 'R2, workflow definitions only. Every required check still runs.', '',
].join('\n');

function main(argv) {
  const flag = name => argv.includes(name);
  const value = name => {
    const index = argv.indexOf(name);
    return index === -1 ? null : argv[index + 1];
  };
  const sha = value('--sha');
  if (!SHA.test(sha ?? '')) {
    console.error('Pass --sha with the 40-character commit to pin.');
    return 2;
  }
  const dryRun = flag('--dry-run');
  const force = flag('--force');
  const onlyOrg = value('--org');
  const short = sha.slice(0, 8);

  try {
    api(`repos/${ACTION}/commits/${sha}`);
  } catch {
    console.error(`${sha} is not a commit of ${ACTION}.`);
    return 2;
  }

  const extraRepos = parseExtraRepos(argv);
  const baseRepos = extraRepos.length
    ? extraRepos
    : JSON.parse(readFileSync(join(HERE, 'repos.json'), 'utf8')).repositories;
  const repositories = [...new Set(baseRepos)]
    .filter(entry => !onlyOrg || entry.startsWith(`${onlyOrg}/`));

  let opened = 0;
  let skipped = 0;
  let deferred = 0;
  let failed = 0;

  for (const repo of repositories) {
    let base;
    try {
      base = api(`repos/${repo}`).default_branch;
    } catch (error) {
      console.log(`${repo}: unreadable (${error.message.split('\n')[0]})`);
      skipped += 1;
      continue;
    }
    const branch = `chore/pin-prgovernance-${short}`;
    if (!force) {
      try {
        const conflict = findConflictingGovernancePr(
          retry(() => api(`repos/${repo}/pulls?state=open&per_page=100`)),
          branch,
        );
        if (conflict) {
          console.log(`${repo}: deferred (open governance PR #${conflict.number} on ${conflict.head.ref})`);
          deferred += 1;
          continue;
        }
      } catch {
        // Proceed if open PR listing transiently fails; branch creation remains safe.
      }
    }
    let branchExists = false;
    try {
      api(`repos/${repo}/git/ref/heads/${branch}`);
      branchExists = true;
    } catch {
      branchExists = false;
    }
    // A re-run must read each file from the branch it already wrote, or the blob
    // sha it sends belongs to the base branch and the write is refused.
    const readRef = branchExists ? branch : base;
    const pending = [];
    try {
      for (const name of workflowFiles(repo)) {
        const path = `.github/workflows/${name}`;
        const { content, sha: blob } = fileAt(repo, path, readRef);
        const refs = replacementRefs(content, sha);
        if (!refs.length) continue;
        const odd = refs.filter(ref => !SHA.test(ref));
        if (odd.length) console.log(`${repo}/${name}: non-SHA ref ${odd.join(', ')} becomes ${short}`);
        pending.push({ path, content, blob, refs });
      }
    } catch (error) {
      console.log(`${repo}: unreadable (${error.message.split('\n')[0]})`);
      failed += 1;
      continue;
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
    try {
      if (!branchExists) createBranch(repo, branch, base);
      for (const item of pending) {
        const next = replacePins(item.content, sha);
        put(repo, item.path, next, item.blob, branch, `chore(governance): pin ${ACTION} to ${short}`);
      }
      console.log(`${repo}: ${openPull(repo, branch, base, `chore(governance): pin ${ACTION} to ${short}`, BODY)}`);
      opened += 1;
    } catch (error) {
      console.error(`${repo}: failed (${error.message.split('\n')[0]})`);
      failed += 1;
    }
  }

  const deferredPart = deferred ? `, deferred ${deferred}` : '';
  console.log(`\n${dryRun ? 'would open' : 'opened'} ${opened}, skipped ${skipped}${deferredPart}, failed ${failed}.`);
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  process.exit(main(process.argv.slice(2)));
}

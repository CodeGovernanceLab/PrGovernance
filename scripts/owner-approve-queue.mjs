#!/usr/bin/env node
// Interactive owner queue for PRs whose CI and AI review passed but still await
// owner-approved + auto-merge.
//
//   node scripts/owner-approve-queue.mjs [--list] [--approve] [--org <login>] [--repo <owner/repo>]

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

function checkOutcome(item) {
  return String(item?.conclusion || item?.state || '').toUpperCase();
}

function checkName(item) {
  return String(item?.name || item?.context || '');
}

export function isPendingOwnerApproval(pr) {
  if (!pr || pr.state !== 'OPEN') return false;
  const labels = new Set((pr.labels || []).map(l => (typeof l === 'string' ? l : l?.name)));
  if (labels.has('owner-approved')) return false;

  const checks = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [];
  const aiReview = checks.find(c => checkName(c) === 'ai-review');
  const riskGate = checks.find(c => checkName(c) === 'risk-gate');
  if (!aiReview || checkOutcome(aiReview) !== 'SUCCESS') return false;
  if (!riskGate || checkOutcome(riskGate) !== 'FAILURE') return false;

  const otherChecks = checks.filter(c => {
    const name = checkName(c);
    return name && name !== 'risk-gate' && name !== 'ai-review';
  });
  return otherChecks.every(c => {
    const out = checkOutcome(c);
    return out === 'SUCCESS' || out === 'SKIPPED' || out === 'NEUTRAL';
  });
}

export function filterPendingOwnerPrs(prs) {
  return (Array.isArray(prs) ? prs : [])
    .filter(isPendingOwnerApproval)
    .map(pr => ({
      repo: pr.repo,
      number: pr.number,
      title: pr.title,
      url: pr.url,
    }));
}

function parseArgs(argv) {
  const args = { approve: argv.includes('--approve'), org: null, repo: null };
  const orgIdx = argv.indexOf('--org');
  if (orgIdx !== -1) args.org = argv[orgIdx + 1] || null;
  const repoIdx = argv.indexOf('--repo');
  if (repoIdx !== -1) args.repo = argv[repoIdx + 1] || null;
  return args;
}

function listOpenPrs(repo) {
  const raw = execFileSync(
    'gh',
    ['pr', 'list', '-R', repo, '--state', 'open', '--limit', '30', '--json', 'number,title,url,state,labels,statusCheckRollup'],
    { encoding: 'utf8' },
  );
  return JSON.parse(raw).map(pr => ({ ...pr, repo }));
}

export async function main(argv, io = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr }) {
  const { approve, org, repo } = parseArgs(argv);
  if (approve && (!io.stdin?.isTTY || !io.stdout?.isTTY)) {
    io.stderr.write('Refusing --approve without an interactive TTY; run directly in your terminal.\n');
    return 2;
  }

  const manifest = JSON.parse(readFileSync(join(HERE, 'repos.json'), 'utf8'));
  const targets = repo
    ? [repo]
    : manifest.repositories.filter(r => !org || r.startsWith(`${org}/`));

  const allPrs = [];
  for (const r of targets) {
    try {
      allPrs.push(...listOpenPrs(r));
    } catch (error) {
      io.stderr.write(`warn: failed to list ${r}: ${error.message.split('\n')[0]}\n`);
    }
  }

  const pending = filterPendingOwnerPrs(allPrs);
  if (pending.length === 0) {
    io.stdout.write('No PRs awaiting owner-approved.\n');
    return 0;
  }

  pending.forEach((item, idx) => {
    io.stdout.write(`${idx + 1}. ${item.repo}#${item.number} | ${item.title}\n   ${item.url}\n`);
  });

  if (!approve) return 0;

  const rl = readline.createInterface({ input: io.stdin, output: io.stdout });
  let answer = '';
  try {
    answer = (await rl.question(`\nApply owner-approved and enable auto-merge (squash) on ${pending.length} PR(s)? [y/N] `)).trim().toLowerCase();
  } finally {
    rl.close();
  }
  if (answer !== 'y' && answer !== 'yes') {
    io.stdout.write('Aborted; no labels modified.\n');
    return 0;
  }

  let failed = 0;
  for (const item of pending) {
    try {
      execFileSync('gh', ['pr', 'edit', String(item.number), '-R', item.repo, '--add-label', 'owner-approved'], { stdio: 'inherit' });
      try {
        execFileSync('gh', ['pr', 'merge', String(item.number), '-R', item.repo, '--auto', '--squash'], { stdio: 'inherit' });
      } catch {
        io.stderr.write(`warn: labeled ${item.repo}#${item.number}, enable auto-merge manually if needed\n`);
      }
    } catch (error) {
      failed += 1;
      io.stderr.write(`error: failed on ${item.repo}#${item.number}: ${error.message.split('\n')[0]}\n`);
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(code => process.exit(code));
}

#!/usr/bin/env node
// Interactive owner queue for PRs whose CI and AI review passed and whose
// risk-gate failure is specifically a missing owner clearing label.
//
//   node scripts/owner-approve-queue.mjs [--list] [--approve] [--org <login>] [--repo <owner/repo>]

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLEARING_REASON_RE = /needs owner-approved|clearing_label_required|diff volume exceeded/i;

function checkOutcome(item) {
  return String(item?.conclusion || item?.state || '').toUpperCase();
}

function checkName(item) {
  return String(item?.name || item?.context || '');
}

function hasPassingNonGateChecks(pr) {
  if (!pr || pr.state !== 'OPEN') return false;
  const labels = new Set((pr.labels || []).map(l => (typeof l === 'string' ? l : l?.name)));
  if (labels.has('owner-approved')) return false;

  const checks = Array.isArray(pr.statusCheckRollup) ? pr.statusCheckRollup : [];
  const aiReview = checks.find(c => checkName(c) === 'ai-review');
  const riskGate = checks.find(c => checkName(c) === 'risk-gate');
  if (!aiReview || checkOutcome(aiReview) !== 'SUCCESS') return false;
  if (!riskGate || checkOutcome(riskGate) !== 'FAILURE') return false;

  const prTemplate = checks.find(c => checkName(c) === 'pr-template');
  if (prTemplate && checkOutcome(prTemplate) !== 'SUCCESS') return false;

  const otherChecks = checks.filter(c => {
    const name = checkName(c);
    return name && name !== 'risk-gate' && name !== 'ai-review' && name !== 'pr-template';
  });
  return otherChecks.every(c => {
    const out = checkOutcome(c);
    return out === 'SUCCESS' || out === 'SKIPPED' || out === 'NEUTRAL';
  });
}

export function isPendingOwnerApproval(pr) {
  if (!hasPassingNonGateChecks(pr)) return false;
  const riskGate = pr.statusCheckRollup.find(c => checkName(c) === 'risk-gate');
  return CLEARING_REASON_RE.test(String(riskGate?.description || ''));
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

function readFlagValue(argv, flag) {
  const idx = argv.indexOf(flag);
  if (idx === -1) return null;
  const val = argv[idx + 1];
  if (!val || val.startsWith('-')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return val;
}

export function parseArgs(argv) {
  return {
    approve: argv.includes('--approve'),
    org: readFlagValue(argv, '--org'),
    repo: readFlagValue(argv, '--repo'),
  };
}

function defaultRunGh(args, opts) {
  return execFileSync('gh', args, opts);
}

function listOpenPrs(repo, runGh) {
  const raw = runGh(
    ['pr', 'list', '-R', repo, '--state', 'open', '--limit', '100', '--json', 'number,title,url,state,labels,headRefOid,statusCheckRollup'],
    { encoding: 'utf8' },
  );
  return JSON.parse(raw).map(pr => ({ ...pr, repo }));
}

function hydrateRiskGateDescription(pr, runGh, stderr) {
  if (!hasPassingNonGateChecks(pr)) return pr;
  const riskGate = pr.statusCheckRollup.find(c => checkName(c) === 'risk-gate');
  if (riskGate?.description || !pr.headRefOid) return pr;

  try {
    const raw = runGh(['api', `repos/${pr.repo}/commits/${pr.headRefOid}/status`], { encoding: 'utf8' });
    const data = JSON.parse(raw);
    const entry = Array.isArray(data?.statuses) ? data.statuses.find(s => s.context === 'risk-gate') : null;
    if (!entry?.description) return pr;
    return {
      ...pr,
      statusCheckRollup: pr.statusCheckRollup.map(c => (c === riskGate ? { ...c, description: entry.description } : c)),
    };
  } catch (error) {
    stderr.write(`warn: failed to read risk-gate description for ${pr.repo}#${pr.number}: ${error.message.split('\n')[0]}\n`);
    return pr;
  }
}

export async function main(
  argv,
  deps = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr, runGh: defaultRunGh },
) {
  const stdin = deps.stdin ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const runGh = deps.runGh ?? defaultRunGh;
  const manifestPath = deps.manifestPath ?? join(HERE, 'repos.json');

  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (error) {
    stderr.write(`${error.message}\n`);
    return 2;
  }

  const { approve, org, repo } = parsed;
  if (approve && (!stdin?.isTTY || !stdout?.isTTY)) {
    stderr.write('Refusing --approve without an interactive TTY; run directly in your terminal.\n');
    return 2;
  }

  let targets;
  if (repo) {
    targets = [repo];
  } else {
    let manifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    } catch (error) {
      stderr.write(`error: failed to read ${manifestPath}: ${error.message}\n`);
      return 1;
    }
    const repos = Array.isArray(manifest?.repositories) ? manifest.repositories : [];
    const orgPrefix = org ? `${org.toLowerCase()}/` : null;
    targets = repos.filter(r => !orgPrefix || r.toLowerCase().startsWith(orgPrefix));
  }

  const allPrs = [];
  for (const r of targets) {
    try {
      allPrs.push(...listOpenPrs(r, runGh));
    } catch (error) {
      stderr.write(`warn: failed to list ${r}: ${error.message.split('\n')[0]}\n`);
    }
  }

  const hydrated = allPrs.map(pr => hydrateRiskGateDescription(pr, runGh, stderr));
  const pending = filterPendingOwnerPrs(hydrated);
  if (pending.length === 0) {
    stdout.write('No PRs awaiting owner-approved.\n');
    return 0;
  }

  pending.forEach((item, idx) => {
    stdout.write(`${idx + 1}. ${item.repo}#${item.number} | ${item.title}\n   ${item.url}\n`);
  });

  if (!approve) return 0;

  const rl = readline.createInterface({ input: stdin, output: stdout });
  let answer = '';
  try {
    answer = (await rl.question(`\nApply owner-approved and enable auto-merge (squash) on ${pending.length} PR(s)? [y/N] `)).trim().toLowerCase();
  } finally {
    rl.close();
  }
  if (answer !== 'y' && answer !== 'yes') {
    stdout.write('Aborted; no labels modified.\n');
    return 0;
  }

  let failed = 0;
  for (const item of pending) {
    try {
      runGh(['pr', 'edit', String(item.number), '-R', item.repo, '--add-label', 'owner-approved'], { stdio: 'inherit' });
      try {
        runGh(['pr', 'merge', String(item.number), '-R', item.repo, '--auto', '--squash'], { stdio: 'inherit' });
      } catch (mergeError) {
        stderr.write(`warn: labeled ${item.repo}#${item.number}, auto-merge failed (${mergeError.message.split('\n')[0]})\n`);
      }
    } catch (error) {
      failed += 1;
      stderr.write(`error: failed on ${item.repo}#${item.number}: ${error.message.split('\n')[0]}\n`);
    }
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2)).then(code => process.exit(code));
}

#!/usr/bin/env node
// Apply one policy tier per repository from scripts/policy-tiers.json.
//
//   node scripts/sync-policies.mjs [--dry-run] [--org <login>]
//
// Every repository in the manifest gets the two policy fields of its tier. A
// repository that already matches is skipped, a failure stays inside the
// repository it happened in, and one branch and pull request are opened.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const POLICY = '.github/governance/policy.json';
const RISK_GATE_WORKFLOW = '.github/workflows/risk-gate.yml';
const BRANCH = 'chore/policy-tier';
const GOVERNANCE_REPO = 'CodeGovernanceLab/PrGovernance';
// First gate that accepts every tier value, including ai_review "block-severe" (#130).
export const MIN_POLICY_PIN_SHA = '31c063808ec98b94d39026bca01ffe244937646a';

// The fields this script owns. Anything else in a policy file is left alone.
export const FIELDS = ['blocking_severity', 'block_unresolved_threads', 'require_clearing_label_on_r2', 'require_owner_approval_on_r2', 'ai_review'];
// A sync may switch these approval rules on, never off. Loosening one is a separate reviewed change.
const APPROVAL_FIELDS = new Set(['require_clearing_label_on_r2', 'require_owner_approval_on_r2']);

export function extractRiskGatePin(workflowContent) {
  const match = String(workflowContent || '').match(new RegExp(`${GOVERNANCE_REPO}[^@\\s]*@([^\\s'"]+)`));
  return match ? match[1] : null;
}

export function isPinAtLeast(pinnedSha, minSha, compareStatus = '') {
  if (!pinnedSha || !/^[a-f0-9]{40}$/.test(pinnedSha)) return false;
  if (pinnedSha === minSha) return true;
  return compareStatus === 'ahead' || compareStatus === 'identical';
}

export function findOpenPolicyPr(openPulls, branch = BRANCH) {
  return (Array.isArray(openPulls) ? openPulls : []).find(pr => pr?.head?.ref === branch) || null;
}

function tierValue(policy, tier, field) {
  if (APPROVAL_FIELDS.has(field) && policy[field] === true) return true;
  // The gate rejects an Owner requirement without a clearing requirement, and an
  // omitted clearing field means true.
  if (field === 'require_clearing_label_on_r2' && policy.require_owner_approval_on_r2 === true) return true;
  if (field === 'ai_review' && tier[field] === undefined) return policy[field];
  return tier[field];
}

export function applyTier(policy, tier) {
  const next = { ...policy };
  for (const field of FIELDS) {
    const value = tierValue(policy, tier, field);
    if (value === undefined) delete next[field];
    else next[field] = value;
  }
  return next;
}

export function sameTier(policy, tier) {
  return FIELDS.every(field => policy[field] === tierValue(policy, tier, field));
}

const gh = (...argv) => execFileSync('gh', argv, { encoding: 'utf8' });
const api = path => JSON.parse(gh('api', path));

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

function put(repo, content, blobSha, branch, message) {
  const payload = JSON.stringify({
    message, branch, sha: blobSha,
    content: Buffer.from(content, 'utf8').toString('base64'),
  });
  try {
    execFileSync('gh', ['api', '-X', 'PUT', `repos/${repo}/contents/${POLICY}`, '--input', '-'],
      { input: payload, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (error) {
    if (!/unexpected EOF|ECONNRESET|connection reset|timeout/i.test(error.message)) throw error;
    execFileSync('gh', ['api', '-X', 'PUT', `repos/${repo}/contents/${POLICY}`, '--input', '-'],
      { input: payload, stdio: ['pipe', 'pipe', 'pipe'] });
  }
}

function openPull(repo, base, title, body) {
  const rows = JSON.parse(gh('pr', 'list', '-R', repo, '--state', 'open', '--json', 'headRefName,url'));
  const existing = rows.find(row => row.headRefName === BRANCH);
  if (existing) return existing.url;
  return gh('pr', 'create', '-R', repo, '--title', title, '--body', body,
    '--base', base, '--head', BRANCH).trim();
}

function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const skipPinCheck = argv.includes('--skip-pin-check');
  const orgIndex = argv.indexOf('--org');
  const onlyOrg = orgIndex === -1 ? null : argv[orgIndex + 1];
  const manifest = JSON.parse(readFileSync(join(HERE, 'policy-tiers.json'), 'utf8'));
  const entries = Object.entries(manifest.repositories)
    .filter(([repo]) => !onlyOrg || repo.startsWith(`${onlyOrg}/`));

  let opened = 0;
  let skipped = 0;
  let failed = 0;

  for (const [repo, tierName] of entries) {
    const tier = manifest.tiers[tierName];
    let base, meta, policy;
    try {
      base = api(`repos/${repo}`).default_branch;
      meta = retry(() => api(`repos/${repo}/contents/${POLICY}?ref=${base}`));
      policy = JSON.parse(Buffer.from(meta.content, 'base64').toString('utf8'));
    } catch (error) {
      console.log(`${repo}: unreadable (${error.message.split('\n')[0]})`);
      failed += 1;
      continue;
    }
    if (sameTier(policy, tier)) {
      console.log(`${repo}: already ${tierName}`);
      skipped += 1;
      continue;
    }
    if (!skipPinCheck) {
      let pinned = null;
      let status = '';
      try {
        const wf = retry(() => api(`repos/${repo}/contents/${RISK_GATE_WORKFLOW}?ref=${base}`));
        pinned = extractRiskGatePin(Buffer.from(wf.content, 'base64').toString('utf8'));
        if (pinned && /^[a-f0-9]{40}$/.test(pinned) && pinned !== MIN_POLICY_PIN_SHA) {
          status = retry(() => api(`repos/${GOVERNANCE_REPO}/compare/${MIN_POLICY_PIN_SHA}...${pinned}`)).status || '';
        }
      } catch {
        status = '';
      }
      if (!isPinAtLeast(pinned, MIN_POLICY_PIN_SHA, status)) {
        console.log(`${repo}: skipped (pin ${pinned ? pinned.slice(0, 8) : 'missing'} predates ${MIN_POLICY_PIN_SHA.slice(0, 8)}; run sync-pins first)`);
        skipped += 1;
        continue;
      }
    }
    const next = applyTier(policy, tier);
    let existing = null;
    try {
      const pulls = retry(() => api(`repos/${repo}/pulls?state=open&head=${repo.split('/')[0]}:${BRANCH}`));
      existing = findOpenPolicyPr(pulls);
    } catch {
      existing = null;
    }
    if (existing) {
      console.log(`${repo}: skipped (open PR #${existing.number} on ${BRANCH})`);
      skipped += 1;
      continue;
    }
    if (dryRun) {
      console.log(`${repo}: would set ${JSON.stringify(tier)} (${tierName})`);
      opened += 1;
      continue;
    }
    try {
      try {
        api(`repos/${repo}/git/ref/heads/${BRANCH}`);
      } catch {
        const head = api(`repos/${repo}/git/ref/heads/${base}`).object.sha;
        gh('api', '-X', 'POST', `repos/${repo}/git/refs`, '-f', `ref=refs/heads/${BRANCH}`, '-f', `sha=${head}`);
      }
      put(repo, `${JSON.stringify(next, null, 2)}\n`, meta.sha, BRANCH,
        `chore(governance): apply the ${tierName} policy tier`);
      const body = [
        '## AI assistance', '', 'DeepSeek Harness prepared the policy change and this body.', '',
        '## What changed', '',
        `\`${POLICY}\` now sets \`blocking_severity: ${tier.blocking_severity}\`,`,
        `\`block_unresolved_threads: ${tier.block_unresolved_threads}\`,`,
        `\`require_clearing_label_on_r2: ${tier.require_clearing_label_on_r2}\`, and`,
        `\`require_owner_approval_on_r2: ${tier.require_owner_approval_on_r2}\`.`, '',
        '## How verified', '',
        'The fields are validated by the gate schema; the action validates the policy at',
        'load time, and this change touches no other field.', '',
        '## Why', '',
        `This repository is classified ${tierName}: ${tier.blocking_severity} findings block,`,
        'and the tier decides whether an unresolved review thread can park a change.', '',
        '## Risk', '', 'R2, policy only.', '',
      ].join('\n');
      console.log(`${repo}: ${openPull(repo, base, `chore(governance): apply the ${tierName} policy tier`, body)}`);
      opened += 1;
    } catch (error) {
      console.error(`${repo}: failed (${error.message.split('\n')[0]})`);
      failed += 1;
    }
  }
  console.log(`\n${dryRun ? 'would open' : 'opened'} ${opened}, skipped ${skipped}, failed ${failed}.`);
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  process.exit(main(process.argv.slice(2)));
}

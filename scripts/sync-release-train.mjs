#!/usr/bin/env node
// Batch PrGovernance releases into a weekly train and fan out ONE combined PR
// per consumer repository (workflow SHA pins + .github/governance/policy.json).
//
//   node scripts/sync-release-train.mjs --sha <40-hex> [--dry-run] [--org <login>] [--repo <owner/repo>]...
//
// Combining pin and policy updates eliminates duplicate per-repo fan-out PRs
// and owner decision cards while keeping each repository isolated.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  findConflictingGovernancePr,
  parseExtraRepos,
  replacementRefs,
} from './sync-pins.mjs';
import {
  FIELDS,
  MIN_POLICY_PIN_SHA,
  applyTier,
  extractRiskGatePin,
  isPinAtLeast,
  sameTier,
} from './sync-policies.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ACTION = 'CodeGovernanceLab/PrGovernance';
export const POLICY_PATH = '.github/governance/policy.json';
export const RISK_GATE_PATH = '.github/workflows/risk-gate.yml';
const SHA_RE = /^[a-f0-9]{40}$/;
const USES_PRG_LINE_RE = /^(\s*(?:-\s*)?uses:\s*['"]?CodeGovernanceLab\/PrGovernance(?:\/[^\s@'"]*)?@)([^\s'"#]+)(['"]?(?:\s*#.*)?)$/;

// Consumers from before the repository moved. GitHub redirects the old address, so an
// outdated gate keeps running there and nothing else reports it.
const OLD_ADDRESS_RE = /^\s*(?:-\s*)?uses:\s*['"]?(?!CodeGovernanceLab\/)[\w.-]+\/PrGovernance(?:\/[^\s@'"]*)?@/im;
export const usesOldAddress = content => OLD_ADDRESS_RE.test(String(content || ''));

const versionComment = (rest, version) => {
  const quote = /^['"]/.exec(rest)?.[0] || '';
  return version ? `${quote} # ${version}` : rest.replace(/\s*#\s*v\d[\w.]*/, '');
};

export function replacePrGovernanceUses(content, targetSha, version = '') {
  const replacedRefs = [];
  const nextLines = String(content || '').split('\n').map(line => {
    const m = USES_PRG_LINE_RE.exec(line);
    if (!m || m[2] === targetSha) return line;
    replacedRefs.push(m[2]);
    return `${m[1]}${targetSha}${versionComment(m[3], version)}`;
  });
  return { refs: replacedRefs, nextContent: nextLines.join('\n') };
}

// The gate binds agent-approved to the Coordinator only when the consumer passes these
// variables. Older workflow copies lack them, and a pin bump alone cannot add them.
export function addCoordinatorEnv(content) {
  const text = String(content || '');
  if (text.includes('GOVERNANCE_COORDINATOR_ID')) return text;
  return text.replace(
    /^([ \t]*)GOVERNANCE_OWNER_LOGIN: \$\{\{ vars\.RISK_GATE_OWNER \}\}$/gm,
    (line, indent) => [line,
      `${indent}GOVERNANCE_COORDINATOR_ID: \${{ vars.RISK_GATE_COORDINATOR_ID }}`,
      `${indent}GOVERNANCE_COORDINATOR_LOGIN: \${{ vars.RISK_GATE_COORDINATOR }}`].join('\n'),
  );
}

export function trainBranchName(sha) {
  return `chore/pr-governance-train-${String(sha || '').slice(0, 8)}`;
}

export function resolveTargetRepositories(argv, reposManifest, policyManifest) {
  const extraRepos = parseExtraRepos(argv);
  const onlyOrgIdx = argv.indexOf('--org');
  const onlyOrg = onlyOrgIdx === -1 ? null : argv[onlyOrgIdx + 1];
  const baseRepos = extraRepos.length
    ? extraRepos
    : [
        ...(reposManifest?.repositories || []),
        ...Object.keys(policyManifest?.repositories || {}),
      ];
  return [...new Set(baseRepos)]
    .filter(entry => !onlyOrg || entry.startsWith(`${onlyOrg}/`))
    .sort();
}

export function findOpenTrainOrConflictPr(openPulls, targetBranch) {
  const conflict = findConflictingGovernancePr(openPulls, targetBranch);
  if (conflict) return { kind: 'conflict', pr: conflict };
  const olderTrain = (Array.isArray(openPulls) ? openPulls : []).find(pr => {
    const ref = String(pr?.head?.ref || '');
    return ref && ref !== targetBranch && (
      /^chore\/pr-governance-train-/.test(ref) ||
      /^chore\/pin-prgovernance-/.test(ref) ||
      ref === 'chore/policy-tier'
    );
  });
  if (olderTrain) return { kind: 'existing-governance-pr', pr: olderTrain };
  return null;
}

export function planRepoReleaseTrain({
  workflows = [],
  version = '',
  policy = null,
  policyBlobSha = null,
  targetSha,
  tierName = null,
  tier = null,
  pinAtLeastMin = true,
  targetPinAtLeastMin = true,
}) {
  const pinUpdates = [];
  for (const wf of workflows) {
    const { refs, nextContent: pinned } = replacePrGovernanceUses(wf.content, targetSha, version);
    const nextContent = wf.path === RISK_GATE_PATH ? addCoordinatorEnv(pinned) : pinned;
    if (nextContent === wf.content) continue;
    pinUpdates.push({
      path: wf.path,
      blobSha: wf.blobSha || null,
      refs,
      nextContent,
    });
  }

  let policyUpdate = null;
  let policySkippedReason = null;
  if (tierName && tier && policy && typeof policy === 'object' && !sameTier(policy, tier)) {
    const hasRiskGatePinUpdate = pinUpdates.some(u => u.path === RISK_GATE_PATH);
    const effectivePinAtLeastMin = hasRiskGatePinUpdate ? targetPinAtLeastMin : pinAtLeastMin;
    if (effectivePinAtLeastMin) {
      policyUpdate = {
        path: POLICY_PATH,
        blobSha: policyBlobSha || null,
        tierName,
        tier,
        nextContent: `${JSON.stringify(applyTier(policy, tier), null, 2)}\n`,
      };
    } else {
      policySkippedReason = hasRiskGatePinUpdate
        ? `target pin predates ${MIN_POLICY_PIN_SHA.slice(0, 8)}`
        : `pin predates ${MIN_POLICY_PIN_SHA.slice(0, 8)}`;
    }
  }

  return {
    pinUpdates,
    policyUpdate,
    policySkippedReason,
    hasChanges: pinUpdates.length > 0 || Boolean(policyUpdate),
  };
}

export function planExistingBranchRecovery({
  branchExists = false,
  planHasChanges = false,
  openPulls = [],
  targetBranch = '',
  aheadBy = 0,
  changedFiles = [],
  tierName = null,
  tier = null,
  pinAtLeastMin = false,
  targetPinAtLeastMin = false,
}) {
  if (!branchExists || planHasChanges) return null;
  const existingPr = (Array.isArray(openPulls) ? openPulls : []).find(
    pr => String(pr?.head?.ref || pr?.headRefName || '') === targetBranch,
  );
  if (existingPr) return null;
  if (!(Number.isInteger(aheadBy) && aheadBy > 0)) return null;

  const paths = (Array.isArray(changedFiles) ? changedFiles : [])
    .map(entry => (typeof entry === 'string' ? entry : String(entry?.filename || '')))
    .filter(Boolean);
  const pinUpdates = paths
    .filter(path => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path))
    .map(path => ({ path, blobSha: null, refs: [], nextContent: '' }));
  const policyChanged = paths.includes(POLICY_PATH);
  if (policyChanged && !(pinAtLeastMin && targetPinAtLeastMin)) {
    return null;
  }
  const policyUpdate = policyChanged && tierName && tier
    ? { path: POLICY_PATH, blobSha: null, tierName, tier, nextContent: '' }
    : null;
  if (!pinUpdates.length && !policyUpdate) return null;

  return {
    pinUpdates,
    policyUpdate,
    policySkippedReason: null,
    hasChanges: true,
    recoveredFromBranch: true,
  };
}

export function buildTrainPrContent(plan, targetSha) {
  const short = String(targetSha).slice(0, 8);
  const hasPins = plan.pinUpdates.length > 0;
  const hasPolicy = Boolean(plan.policyUpdate);

  let title;
  if (hasPins && hasPolicy) {
    title = `chore(governance): release train ${short} (pin + ${plan.policyUpdate.tierName} policy)`;
  } else if (hasPins) {
    title = `chore(governance): pin ${ACTION} to ${short}`;
  } else {
    title = `chore(governance): apply ${plan.policyUpdate.tierName} policy tier`;
  }

  const changedLines = [];
  if (hasPins) {
    const paths = plan.pinUpdates.map(u => `\`${u.path}\``).join(', ');
    changedLines.push(`- Pinned \`${ACTION}\` references in ${paths} to \`${short}\` (\`${targetSha}\`).`);
    if (plan.pinUpdates.some(u => u.path === RISK_GATE_PATH && String(u.nextContent).includes('GOVERNANCE_COORDINATOR_ID'))) {
      changedLines.push('- The risk gate receives the Coordinator identity, so only the Coordinator can grant `agent-approved` once the variables are set.');
    }
  }
  if (hasPolicy) {
    const fields = FIELDS
      .filter(f => plan.policyUpdate.tier[f] !== undefined)
      .map(f => `\`${f}: ${plan.policyUpdate.tier[f]}\``)
      .join(', ');
    changedLines.push(`- Synced \`${POLICY_PATH}\` to the \`${plan.policyUpdate.tierName}\` tier (${fields}).`);
  }

  const body = [
    '## AI assistance',
    '',
    '- Model / agent: PrGovernance weekly release train (`scripts/sync-release-train.mjs`)',
    '',
    '## What changed',
    '',
    ...changedLines,
    '',
    '## How verified',
    '',
    '- Target PrGovernance commit passed its repository test suites and owner approval before fan-out.',
    '- This weekly train PR batches pin and policy updates into a single pull request per repository.',
    '',
    '## Why',
    '',
    '- Weekly batched release trains prevent repetitive per-release fan-out PRs and owner approval cards.',
    '',
    '## Risk',
    '',
    '- Governance workflows / policy configuration only; all required status checks continue to run.',
    '',
  ].join('\n');

  return { title, body };
}

// GitHub answers 404 for a repository the token may not see. That is expected only for
// the repositories listed in `updated_by_hand`; every other case is a failure.
export function unreadableRepository(repo, message, policyManifest) {
  const known = policyManifest?.updated_by_hand?.[repo];
  if (known && /\b404\b/.test(message)) return { list: 'deferred', reason: `update by hand: ${known}` };
  return { list: 'failed', reason: `unreadable (${message.split('\n')[0]})` };
}

export function formatTrainSummaryMarkdown(results, targetSha, dryRun) {
  const short = String(targetSha || '').slice(0, 8);
  const header = `### PrGovernance Weekly Release Train (\`${short}\`${dryRun ? ' · dry-run' : ''})`;
  const lines = [
    header,
    '',
    `- Opened / planned: ${results.opened.length}`,
    `- Up to date (skipped): ${results.skipped.length}`,
    `- Deferred: ${results.deferred.length}`,
    `- Failed / unreadable: ${results.failed.length}`,
  ];
  if (results.opened.length) {
    lines.push('', '#### Updates');
    for (const item of results.opened) {
      lines.push(`- \`${item.repo}\`: ${item.summary}`);
    }
  }
  if (results.deferred.length) {
    lines.push('', '#### Deferred');
    for (const item of results.deferred) {
      lines.push(`- \`${item.repo}\`: ${item.reason}`);
    }
  }
  if (results.failed.length) {
    lines.push('', '#### Failed');
    for (const item of results.failed) {
      lines.push(`- \`${item.repo}\`: ${item.reason}`);
    }
  }
  return lines.join('\n');
}

const gh = (...argv) => execFileSync('gh', argv, { encoding: 'utf8' });
const api = (path, ...rest) => JSON.parse(gh('api', path, ...rest));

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

function fileAt(repo, path, ref) {
  const meta = retry(() => api(`repos/${repo}/contents/${path}?ref=${ref}`));
  return { content: Buffer.from(meta.content, 'base64').toString('utf8'), sha: meta.sha };
}

function createBranch(repo, branch, base) {
  try {
    api(`repos/${repo}/git/ref/heads/${branch}`);
    return;
  } catch {
    const head = api(`repos/${repo}/git/ref/heads/${base}`).object.sha;
    gh('api', '-X', 'POST', `repos/${repo}/git/refs`, '-f', `ref=refs/heads/${branch}`, '-f', `sha=${head}`);
  }
}

function putFile(repo, path, content, blobSha, branch, message) {
  const payload = JSON.stringify({
    message,
    branch,
    sha: blobSha,
    content: Buffer.from(content, 'utf8').toString('base64'),
  });
  const send = () => execFileSync(
    'gh',
    ['api', '-X', 'PUT', `repos/${repo}/contents/${path}`, '--input', '-'],
    { input: payload, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  try {
    send();
  } catch (error) {
    if (!/unexpected EOF|ECONNRESET|connection reset|timeout/i.test(error.message)) throw error;
    send();
  }
}

function openPull(repo, branch, base, title, body) {
  const rows = JSON.parse(gh('pr', 'list', '-R', repo, '--state', 'open', '--json', 'headRefName,url'));
  const existing = rows.find(row => row.headRefName === branch);
  if (existing) return existing.url;
  return gh('pr', 'create', '-R', repo, '--title', title, '--body', body, '--base', base, '--head', branch).trim();
}

function main(argv) {
  const flag = name => argv.includes(name);
  const value = name => {
    const idx = argv.indexOf(name);
    return idx === -1 ? null : argv[idx + 1];
  };

  const dryRun = flag('--dry-run');
  const force = flag('--force');
  let sha = value('--sha');
  if (!sha) {
    try {
      sha = api(`repos/${ACTION}/commits/main`).sha;
    } catch (error) {
      console.error(`Unable to resolve ${ACTION} main SHA (${error.message.split('\n')[0]}). Pass --sha <40-hex>.`);
      return 2;
    }
  }
  if (!SHA_RE.test(sha)) {
    console.error('Pass --sha with a 40-character commit SHA.');
    return 2;
  }

  try {
    const cmp = api(`repos/${ACTION}/compare/${sha}...main`);
    if (cmp.status !== 'ahead' && cmp.status !== 'identical') {
      console.error(`${sha} is not on ${ACTION} main (compare status: ${cmp.status}).`);
      return 2;
    }
  } catch {
    console.error(`${sha} could not be verified on ${ACTION} main.`);
    return 2;
  }

  let targetCmpStatus = '';
  if (sha !== MIN_POLICY_PIN_SHA) {
    try {
      targetCmpStatus = retry(() => api(`repos/${ACTION}/compare/${MIN_POLICY_PIN_SHA}...${sha}`)).status || '';
    } catch {
      targetCmpStatus = '';
    }
  }
  // Name the release in the pin comment; a commit without a release gets no version comment.
  let version = '';
  try {
    const tags = retry(() => api(`repos/${ACTION}/tags?per_page=100`));
    version = tags.find(tag => tag.commit?.sha === sha && /^v\d+\.\d+\.\d+$/.test(tag.name))?.name || '';
  } catch (error) {
    console.error(`Release tags unreadable (${error.message.split('\n')[0]}).`);
    return 2;
  }

  const targetPinAtLeastMin = isPinAtLeast(sha, MIN_POLICY_PIN_SHA, targetCmpStatus);

  const reposManifest = JSON.parse(readFileSync(join(HERE, 'repos.json'), 'utf8'));
  const policyManifest = JSON.parse(readFileSync(join(HERE, 'policy-tiers.json'), 'utf8'));
  const repositories = resolveTargetRepositories(argv, reposManifest, policyManifest);
  const branch = trainBranchName(sha);
  const short = sha.slice(0, 8);
  const results = { opened: [], skipped: [], deferred: [], failed: [] };

  for (const repo of repositories) {
    let base;
    try {
      base = retry(() => api(`repos/${repo}`)).default_branch;
    } catch (error) {
      const bucket = unreadableRepository(repo, error.message, policyManifest);
      results[bucket.list].push({ repo, reason: bucket.reason });
      continue;
    }

    let openPulls = [];
    try {
      openPulls = retry(() => api(`repos/${repo}/pulls?state=open&per_page=100`));
      if (!force) {
        const blocker = findOpenTrainOrConflictPr(openPulls, branch);
        if (blocker) {
          results.deferred.push({
            repo,
            reason: `open PR #${blocker.pr.number} on ${blocker.pr.head.ref}`,
          });
          continue;
        }
      }
    } catch (error) {
      results.failed.push({ repo, reason: `open pull requests unreadable (${error.message.split('\n')[0]})` });
      continue;
    }

    let branchExists = false;
    try {
      api(`repos/${repo}/git/ref/heads/${branch}`);
      branchExists = true;
    } catch {
      branchExists = false;
    }
    const readRef = branchExists ? branch : base;

    const workflows = [];
    try {
      const entries = retry(() => api(`repos/${repo}/contents/.github/workflows?ref=${readRef}`));
      for (const item of entries) {
        if (!/\.ya?ml$/.test(item.name)) continue;
        const path = `.github/workflows/${item.name}`;
        const loaded = fileAt(repo, path, readRef);
        workflows.push({ path, content: loaded.content, blobSha: loaded.sha });
      }
    } catch (error) {
      results.failed.push({ repo, reason: `workflows unreadable (${error.message.split('\n')[0]})` });
      continue;
    }

    const outdated = workflows.filter(wf => usesOldAddress(wf.content)).map(wf => wf.path);
    if (outdated.length) {
      results.failed.push({ repo, reason: `old PrGovernance address in ${outdated.join(', ')}` });
      continue;
    }

    const tierName = policyManifest.repositories?.[repo] || null;
    const tier = tierName ? policyManifest.tiers?.[tierName] || null : null;
    let policy = null;
    let policyBlobSha = null;
    let pinAtLeastMin = false;
    if (tierName && tier) {
      try {
        const pFile = fileAt(repo, POLICY_PATH, readRef);
        policy = JSON.parse(pFile.content);
        policyBlobSha = pFile.sha;
        const rg = workflows.find(w => w.path === RISK_GATE_PATH);
        const pinned = rg ? extractRiskGatePin(rg.content) : null;
        let cmpStatus = '';
        if (pinned && SHA_RE.test(pinned) && pinned !== MIN_POLICY_PIN_SHA) {
          try {
            cmpStatus = retry(() => api(`repos/${ACTION}/compare/${MIN_POLICY_PIN_SHA}...${pinned}`)).status || '';
          } catch {
            cmpStatus = '';
          }
        }
        pinAtLeastMin = isPinAtLeast(pinned, MIN_POLICY_PIN_SHA, cmpStatus);
      } catch (error) {
        results.failed.push({ repo, reason: `policy unreadable (${error.message.split('\n')[0]})` });
        continue;
      }
    }

    const plan = planRepoReleaseTrain({
      workflows,
      version,
      policy,
      policyBlobSha,
      targetSha: sha,
      tierName,
      tier,
      pinAtLeastMin,
      targetPinAtLeastMin,
    });

    if (!plan.hasChanges) {
      if (branchExists) {
        try {
          const branchCmp = retry(() => api(`repos/${repo}/compare/${base}...${branch}`));
          const recoveryPlan = planExistingBranchRecovery({
            branchExists,
            planHasChanges: plan.hasChanges,
            openPulls,
            targetBranch: branch,
            aheadBy: Number(branchCmp?.ahead_by || 0),
            changedFiles: branchCmp?.files || [],
            tierName,
            tier,
            pinAtLeastMin,
            targetPinAtLeastMin,
          });
          if (recoveryPlan) {
            const rParts = [];
            if (recoveryPlan.pinUpdates.length) rParts.push(`pin ${recoveryPlan.pinUpdates.length} workflow(s) to ${short}`);
            if (recoveryPlan.policyUpdate) rParts.push(`policy tier ${recoveryPlan.policyUpdate.tierName}`);
            const rSummary = rParts.join(' + ');
            if (dryRun) {
              results.opened.push({ repo, summary: `would open PR for existing branch (${rSummary})` });
            } else {
              const { title, body } = buildTrainPrContent(recoveryPlan, sha);
              const url = openPull(repo, branch, base, title, body);
              results.opened.push({ repo, summary: `${url} (recovered: ${rSummary})` });
            }
            continue;
          }
        } catch (error) {
          results.failed.push({ repo, reason: `branch recovery failed (${error.message.split('\n')[0]})` });
          continue;
        }
      }
      results.skipped.push(repo);
      continue;
    }

    const parts = [];
    if (plan.pinUpdates.length) parts.push(`pin ${plan.pinUpdates.length} workflow(s) to ${short}`);
    if (plan.policyUpdate) parts.push(`policy tier ${plan.policyUpdate.tierName}`);
    const summary = parts.join(' + ');

    if (dryRun) {
      results.opened.push({ repo, summary: `would update (${summary})` });
      continue;
    }

    try {
      if (!branchExists) createBranch(repo, branch, base);
      for (const item of plan.pinUpdates) {
        putFile(repo, item.path, item.nextContent, item.blobSha, branch, `chore(governance): pin ${ACTION} to ${short}`);
      }
      if (plan.policyUpdate) {
        putFile(
          repo,
          plan.policyUpdate.path,
          plan.policyUpdate.nextContent,
          plan.policyUpdate.blobSha,
          branch,
          `chore(governance): apply ${plan.policyUpdate.tierName} policy tier`,
        );
      }
      const { title, body } = buildTrainPrContent(plan, sha);
      const url = openPull(repo, branch, base, title, body);
      results.opened.push({ repo, summary: `${url} (${summary})` });
    } catch (error) {
      results.failed.push({ repo, reason: error.message.split('\n')[0] });
    }
  }

  console.log(formatTrainSummaryMarkdown(results, sha, dryRun));
  return results.failed.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  process.exit(main(process.argv.slice(2)));
}

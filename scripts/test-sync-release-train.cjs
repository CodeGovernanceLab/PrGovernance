'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('./sync-release-train.mjs');

const OLD_SHA = '1'.repeat(40);
const NEW_SHA = 'a'.repeat(40);

test('planRepoReleaseTrain combines workflow pin and policy tier into one plan', async () => {
  const { planRepoReleaseTrain, buildTrainPrContent, trainBranchName } = await load();
  const plan = planRepoReleaseTrain({
    workflows: [
      {
        path: '.github/workflows/risk-gate.yml',
        blobSha: 'blob-wf',
        content: `jobs:\n  gate:\n    uses: CodeGovernanceLab/PrGovernance/.github/workflows/risk-gate.yml@${OLD_SHA}\n`,
      },
      {
        path: '.github/workflows/ci.yml',
        blobSha: 'blob-ci',
        content: 'steps:\n  - uses: actions/checkout@' + '2'.repeat(40) + '\n',
      },
    ],
    policy: {
      blocking_severity: 'P2',
      block_unresolved_threads: true,
      require_clearing_label_on_r2: true,
      require_owner_approval_on_r2: false,
      owner_approval_paths: ['.github/workflows'],
    },
    policyBlobSha: 'blob-pol',
    targetSha: NEW_SHA,
    tierName: 'standard',
    tier: {
      blocking_severity: 'P1',
      block_unresolved_threads: false,
      require_clearing_label_on_r2: true,
      require_owner_approval_on_r2: false,
    },
    pinAtLeastMin: false,
  });

  assert.equal(plan.hasChanges, true);
  assert.equal(plan.pinUpdates.length, 1);
  assert.equal(plan.pinUpdates[0].path, '.github/workflows/risk-gate.yml');
  assert.match(plan.pinUpdates[0].nextContent, new RegExp(`@${NEW_SHA}`));
  assert.ok(plan.policyUpdate);
  const parsedPolicy = JSON.parse(plan.policyUpdate.nextContent);
  assert.equal(parsedPolicy.blocking_severity, 'P1');
  assert.equal(parsedPolicy.require_owner_approval_on_r2, false);
  assert.deepEqual(parsedPolicy.owner_approval_paths, ['.github/workflows']);

  const { title, body } = buildTrainPrContent(plan, NEW_SHA);
  assert.equal(trainBranchName(NEW_SHA), `chore/pr-governance-train-${NEW_SHA.slice(0, 8)}`);
  assert.ok(title.length <= 72, `title too long: ${title}`);
  assert.match(title, /pin \+ standard policy/);
  assert.match(body, /## What changed\n\n- Pinned/);
  assert.match(body, /Synced `\.github\/governance\/policy\.json`/);
});

test('a new pin names its own release, and an old repository address is detected', async () => {
  const { replacePrGovernanceUses, usesOldAddress } = await load();
  const line = tail => `      - uses: CodeGovernanceLab/PrGovernance/pr-governance@${OLD_SHA}${tail}`;
  const pin = (tail, version) => replacePrGovernanceUses(line(tail), NEW_SHA, version).nextContent.split('@')[1];
  assert.equal(pin(' # v3.9.0', 'v3.10.0'), `${NEW_SHA} # v3.10.0`);
  assert.equal(pin('', 'v3.10.0'), `${NEW_SHA} # v3.10.0`);
  assert.equal(pin(' # v3.9.0', ''), NEW_SHA);
  assert.equal(usesOldAddress(`steps:\n  - uses: Pigbibi/PrGovernance/pr-governance@${OLD_SHA}\n`), true);
  assert.equal(usesOldAddress(`steps:\n${line('')}\n  # was Pigbibi/PrGovernance\n`), false);
});

test('the train adds the Coordinator identity to risk-gate.yml once and nowhere else', async () => {
  const { planRepoReleaseTrain, addCoordinatorEnv, buildTrainPrContent } = await load();
  const step = [
    `        uses: CodeGovernanceLab/PrGovernance/pr-governance@${NEW_SHA}`,
    '        env:',
    '          GOVERNANCE_OWNER_LOGIN: ${{ vars.RISK_GATE_OWNER }}',
    '        with:', '          mode: gate', ''].join('\n');
  const plan = planRepoReleaseTrain({
    workflows: [
      { path: '.github/workflows/risk-gate.yml', content: step + step },
      { path: '.github/workflows/other.yml', content: step },
    ],
    targetSha: NEW_SHA,
  });
  assert.equal(plan.pinUpdates.length, 1);
  const next = plan.pinUpdates[0].nextContent;
  assert.equal(next.match(/^ {10}GOVERNANCE_COORDINATOR_ID: \$\{\{ vars\.RISK_GATE_COORDINATOR_ID \}\}$/gm).length, 2);
  assert.equal(next.match(/^ {10}GOVERNANCE_COORDINATOR_LOGIN: \$\{\{ vars\.RISK_GATE_COORDINATOR \}\}$/gm).length, 2);
  assert.equal(addCoordinatorEnv(next), next);
  assert.match(buildTrainPrContent(plan, NEW_SHA).body, /Coordinator identity/);
});

test('planRepoReleaseTrain skips repo already synced on pin and policy', async () => {
  const { planRepoReleaseTrain } = await load();
  const plan = planRepoReleaseTrain({
    workflows: [
      {
        path: '.github/workflows/risk-gate.yml',
        content: `uses: CodeGovernanceLab/PrGovernance/pr-governance@${NEW_SHA}\n`,
      },
    ],
    policy: {
      blocking_severity: 'P1',
      block_unresolved_threads: false,
      require_clearing_label_on_r2: true,
      require_owner_approval_on_r2: false,
    },
    targetSha: NEW_SHA,
    tierName: 'standard',
    tier: {
      blocking_severity: 'P1',
      block_unresolved_threads: false,
      require_clearing_label_on_r2: true,
      require_owner_approval_on_r2: false,
    },
    pinAtLeastMin: true,
  });
  assert.equal(plan.hasChanges, false);
  assert.equal(plan.pinUpdates.length, 0);
  assert.equal(plan.policyUpdate, null);
});

test('planRepoReleaseTrain skips policy update when existing pin predates minimum and no pin bump happens', async () => {
  const { planRepoReleaseTrain } = await load();
  const plan = planRepoReleaseTrain({
    workflows: [
      {
        path: '.github/workflows/risk-gate.yml',
        content: `uses: CodeGovernanceLab/PrGovernance/pr-governance@${NEW_SHA}\n`,
      },
    ],
    policy: {
      blocking_severity: 'P2',
      block_unresolved_threads: true,
      require_clearing_label_on_r2: true,
      require_owner_approval_on_r2: true,
    },
    targetSha: NEW_SHA,
    tierName: 'standard',
    tier: {
      blocking_severity: 'P1',
      block_unresolved_threads: false,
      require_clearing_label_on_r2: true,
      require_owner_approval_on_r2: false,
    },
    pinAtLeastMin: false,
  });
  assert.equal(plan.hasChanges, false);
  assert.equal(plan.policyUpdate, null);
  assert.match(plan.policySkippedReason, /predates/);
});

test('findOpenTrainOrConflictPr defers on open pin/policy/train/retire PRs but ignores target branch', async () => {
  const { findOpenTrainOrConflictPr } = await load();
  const target = 'chore/pr-governance-train-aaaaaaaa';
  assert.equal(findOpenTrainOrConflictPr([{ number: 1, head: { ref: target } }], target), null);
  assert.equal(findOpenTrainOrConflictPr([{ number: 2, head: { ref: 'feat/x' } }], target), null);
  const older = findOpenTrainOrConflictPr([{ number: 3, head: { ref: 'chore/pin-prgovernance-bbbbbbbb' } }], target);
  assert.equal(older?.kind, 'existing-governance-pr');
  assert.equal(older?.pr?.number, 3);
  const retire = findOpenTrainOrConflictPr([{ number: 4, head: { ref: 'chore/retire-old' } }], target);
  assert.equal(retire?.kind, 'conflict');
});

test('resolveTargetRepositories unions repos.json and policy-tiers.json with org filtering', async () => {
  const { resolveTargetRepositories } = await load();
  const repos = resolveTargetRepositories(
    ['--org', 'OrgA'],
    { repositories: ['OrgA/Repo1', 'OrgB/Repo2'] },
    { repositories: { 'OrgA/Repo3': 'standard', 'OrgA/Repo1': 'strict' } },
  );
  assert.deepEqual(repos, ['OrgA/Repo1', 'OrgA/Repo3']);
});

test('formatTrainSummaryMarkdown renders counts and lists cleanly', async () => {
  const { formatTrainSummaryMarkdown } = await load();
  const md = formatTrainSummaryMarkdown(
    {
      opened: [{ repo: 'OrgA/Repo1', summary: 'would update (pin 1 workflow(s))' }],
      skipped: ['OrgA/Repo2'],
      deferred: [{ repo: 'OrgA/Repo3', reason: 'open PR #9' }],
      failed: [],
    },
    NEW_SHA,
    true,
  );
  assert.match(md, /Weekly Release Train/);
  assert.match(md, /Opened \/ planned: 1/);
  assert.match(md, /OrgA\/Repo1/);
  assert.match(md, /OrgA\/Repo3/);
});

test('planRepoReleaseTrain refuses policy update when historical targetSha predates minimum pin', async () => {
  const { planRepoReleaseTrain } = await load();
  const plan = planRepoReleaseTrain({
    workflows: [
      {
        path: '.github/workflows/risk-gate.yml',
        content: `uses: CodeGovernanceLab/PrGovernance/.github/workflows/risk-gate.yml@${OLD_SHA}\n`,
      },
    ],
    policy: {
      blocking_severity: 'P2',
      block_unresolved_threads: true,
      require_clearing_label_on_r2: true,
      require_owner_approval_on_r2: true,
    },
    targetSha: NEW_SHA,
    tierName: 'standard',
    tier: {
      blocking_severity: 'P1',
      block_unresolved_threads: false,
      require_clearing_label_on_r2: true,
      require_owner_approval_on_r2: false,
    },
    pinAtLeastMin: true,
    targetPinAtLeastMin: false,
  });
  assert.equal(plan.pinUpdates.length, 1);
  assert.equal(plan.policyUpdate, null);
  assert.match(plan.policySkippedReason, /target pin predates/);
});

test('planExistingBranchRecovery recovers unopened train branch ahead of base', async () => {
  const { planExistingBranchRecovery, buildTrainPrContent } = await load();
  const tier = {
    blocking_severity: 'P1',
    block_unresolved_threads: false,
    require_clearing_label_on_r2: true,
    require_owner_approval_on_r2: false,
  };
  const targetBranch = `chore/pr-governance-train-${NEW_SHA.slice(0, 8)}`;

  const recovered = planExistingBranchRecovery({
    branchExists: true,
    planHasChanges: false,
    openPulls: [],
    targetBranch,
    aheadBy: 2,
    changedFiles: [
      { filename: '.github/workflows/risk-gate.yml' },
      { filename: '.github/governance/policy.json' },
    ],
    tierName: 'standard',
    tier,
    pinAtLeastMin: true,
    targetPinAtLeastMin: true,
  });
  assert.ok(recovered);
  assert.equal(recovered.recoveredFromBranch, true);
  assert.equal(recovered.pinUpdates.length, 1);
  assert.equal(recovered.policyUpdate?.tierName, 'standard');
  const { title, body } = buildTrainPrContent(recovered, NEW_SHA);
  assert.match(title, /pin \+ standard policy/);
  assert.match(body, /Pinned/);

  // Recovery refuses policy update when branch/target pin predates MIN_POLICY_PIN_SHA.
  assert.equal(
    planExistingBranchRecovery({
      branchExists: true,
      planHasChanges: false,
      openPulls: [],
      targetBranch,
      aheadBy: 2,
      changedFiles: [
        { filename: '.github/workflows/risk-gate.yml' },
        { filename: '.github/governance/policy.json' },
      ],
      tierName: 'standard',
      tier,
      pinAtLeastMin: false,
      targetPinAtLeastMin: true,
    }),
    null,
  );
  assert.equal(
    planExistingBranchRecovery({
      branchExists: true,
      planHasChanges: false,
      openPulls: [],
      targetBranch,
      aheadBy: 2,
      changedFiles: [
        { filename: '.github/workflows/risk-gate.yml' },
        { filename: '.github/governance/policy.json' },
      ],
      tierName: 'standard',
      tier,
      pinAtLeastMin: true,
      targetPinAtLeastMin: false,
    }),
    null,
  );

  assert.equal(
    planExistingBranchRecovery({
      branchExists: true,
      planHasChanges: false,
      openPulls: [{ head: { ref: targetBranch } }],
      targetBranch,
      aheadBy: 2,
      changedFiles: [{ filename: '.github/workflows/risk-gate.yml' }],
      tierName: 'standard',
      tier,
      pinAtLeastMin: true,
      targetPinAtLeastMin: true,
    }),
    null,
  );
  assert.equal(
    planExistingBranchRecovery({
      branchExists: true,
      planHasChanges: false,
      openPulls: [],
      targetBranch,
      aheadBy: 0,
      changedFiles: [{ filename: '.github/workflows/risk-gate.yml' }],
      tierName: 'standard',
      tier,
      pinAtLeastMin: true,
      targetPinAtLeastMin: true,
    }),
    null,
  );
});

test('replacePrGovernanceUses rewrites only targeted uses lines without corrupting other refs', async () => {
  const { replacePrGovernanceUses } = await load();
  const sample = [
    'on:',
    '  push:',
    '    branches: [main]',
    'jobs:',
    '  gate:',
    '    uses: CodeGovernanceLab/PrGovernance/.github/workflows/risk-gate.yml@main # pin',
    '  other:',
    '    steps:',
    '      - run: echo "branch is main"',
    '      - uses: actions/checkout@main',
  ].join('\n');
  const { refs, nextContent } = replacePrGovernanceUses(sample, NEW_SHA);
  assert.deepEqual(refs, ['main']);
  assert.match(nextContent, new RegExp(`risk-gate\\.yml@${NEW_SHA} # pin`));
  assert.match(nextContent, /branches: \[main\]/);
  assert.match(nextContent, /echo "branch is main"/);
  assert.match(nextContent, /actions\/checkout@main/);
});

test('an unreadable policy or pull request list is a failure, never "up to date"', () => {
  const { spawnSync } = require('node:child_process');
  const { chmodSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { delimiter, join } = require('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'train-gh-'));
  // Offline gh: pins are already current, so only the failing read can be reported.
  writeFileSync(join(dir, 'gh'), `#!/usr/bin/env node
const path = process.argv[3];
const fail = process.env.FAIL_READ;
const file = text => ({ content: Buffer.from(text).toString('base64'), sha: 'blob' });
const out = value => { process.stdout.write(JSON.stringify(value)); process.exit(0); };
if (path.includes(fail)) { process.stderr.write('HTTP 500'); process.exit(1); }
if (path.includes('/compare/')) out({ status: 'ahead' });
if (path.includes('/tags?')) out([{ name: 'v9.9.9', commit: { sha: '${NEW_SHA}' } }]);
if (path.includes('/pulls?')) out([]);
if (path.includes('/git/ref/')) process.exit(1);
if (path.includes('/contents/.github/workflows?')) out([{ name: 'risk-gate.yml' }]);
if (path.includes('/contents/.github/workflows/')) {
  out(file('uses: CodeGovernanceLab/PrGovernance/pr-governance@${NEW_SHA}'));
}
out({ default_branch: 'main' });
`);
  chmodSync(join(dir, 'gh'), 0o755);
  try {
    for (const [read, reason] of [['policy.json', /policy unreadable/], ['/pulls?', /open pull requests unreadable/]]) {
      const res = spawnSync(process.execPath, [join(__dirname, 'sync-release-train.mjs'), '--dry-run', '--sha', NEW_SHA,
        '--repo', 'QuantStrategyLab/QuantPlatformKit'], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, FAIL_READ: read },
      });
      assert.equal(res.status, 1, res.stdout + res.stderr);
      assert.match(res.stdout, reason);
      assert.match(res.stdout, /Up to date \(skipped\): 0/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('only a listed repository may be out of reach, and only because it is hidden', async () => {
  const { unreadableRepository } = await load();
  const manifest = { updated_by_hand: { 'Org/Hidden': 'private' } };
  assert.deepEqual(unreadableRepository('Org/Hidden', 'gh: Not Found (HTTP 404)', manifest),
    { list: 'deferred', reason: 'update by hand: private' });
  assert.equal(unreadableRepository('Org/Hidden', 'HTTP 500', manifest).list, 'failed');
  assert.equal(unreadableRepository('Org/Other', 'gh: Not Found (HTTP 404)', manifest).list, 'failed');
  const real = require('./policy-tiers.json');
  for (const repo of Object.keys(real.updated_by_hand)) assert.ok(real.repositories[repo], repo);
  assert.equal(
    unreadableRepository('QuantStrategyLab/QuantInternalOps', 'gh: Not Found (HTTP 404)', real).list,
    'deferred',
  );
});

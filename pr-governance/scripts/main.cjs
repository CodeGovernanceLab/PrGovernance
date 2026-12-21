'use strict';

const gate = require('./gate.cjs');
const { run, recordLabel } = require('./runner.cjs');

const POLICY_PATH = '.github/governance/policy.json';

// Account identities belong in protected configuration, not in committed
// policy files, so the owner is resolved from repository or organization
// variables and only falls back to the policy when none is configured.
function configuredOwner() {
  const raw = process.env.GOVERNANCE_OWNER_ID;
  const login = process.env.GOVERNANCE_OWNER_LOGIN;
  if (!raw && !login) return null;
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1 || typeof login !== 'string' || !login) {
    throw new Error('Incomplete owner configuration');
  }
  return { user_id: id, login };
}

function configuredCoordinator() {
  const raw = process.env.GOVERNANCE_COORDINATOR_ID;
  const login = process.env.GOVERNANCE_COORDINATOR_LOGIN;
  if (!raw && !login) return null;
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id < 1 || typeof login !== 'string' || !login) {
    throw new Error('Incomplete coordinator configuration');
  }
  return { user_id: id, login };
}

// The reviewer is resolved by the gate's shared reviewer chain: an explicit
// GOVERNANCE_REVIEWERS_JSON first, then the legacy GOVERNANCE_REVIEWER_*
// variables, then the repository policy itself. OpenCode is the default
// provider because Codex is no longer routed.

async function defaultBranch(github, context) {
  const known = context.payload?.repository?.default_branch
    || context.payload?.pull_request?.base?.ref;
  if (known) return known;
  const { data } = await github.rest.repos.get(context.repo);
  return data.default_branch;
}

async function loadPolicy(github, context, branch) {
  const { data: ref } = await github.rest.repos.getBranch({ ...context.repo, branch });
  const policyCommit = ref.commit?.sha;
  if (!gate.isSha(policyCommit)) throw new Error('Unknown policy commit');
  const { data: file } = await github.rest.repos.getContent({
    ...context.repo, path: POLICY_PATH, ref: policyCommit,
  });
  if (file.type !== 'file' || file.encoding !== 'base64' || !file.content) {
    throw new Error('Missing trusted policy');
  }
  let policy;
  try {
    policy = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
  } catch {
    throw new Error('Trusted policy is not valid JSON');
  }
  const owner = configuredOwner();
  if (owner) policy.owner = owner;
  const coordinator = configuredCoordinator();
  if (coordinator) policy.coordinator = coordinator;
  // Protected configuration overrides the committed policy, but a repository
  // that keeps accounts in policy.json keeps working too. The shared resolver
  // fails closed with every accepted input named when none is configured.
  policy = gate.resolveReviewerPolicy(policy, process.env);
  gate.validatePolicy(policy);
  // Without an owner nobody can ever satisfy owner-approved, so a missing
  // configuration must fail the check instead of silently downgrading it.
  if (!policy.owner) throw new Error('Owner configuration is required');
  return { policy, policyCommit, policySha: gate.sha256Hex(gate.canonical(policy)) };
}

async function runGate({ github, context, core }) {
  // Recording and evaluating are separate dispatch paths so the evaluate job
  // actually runs: a label record is bound to its own delivery, while an
  // evaluation may be superseded by any later event.
  if (process.env.GOVERNANCE_RECORD_LABEL === 'true') {
    return recordLabel({ github, context, core });
  }
  const fallback = context.payload?.repository?.default_branch
    || context.payload?.pull_request?.base?.ref || '';
  let branch = fallback;
  let loaded = null;
  // A missing reviewer configuration is actionable, so its fixed reason names
  // every accepted input in both the Actions log and the failure the run
  // reports. Any other exception keeps the fixed generic reason.
  let policyProblem = 'policy unavailable';
  try {
    branch = await defaultBranch(github, context);
    loaded = await loadPolicy(github, context, branch);
  } catch (error) {
    if (error?.code === gate.REVIEWER_CONFIG_CODE) {
      policyProblem = `reviewer configuration required: provide ${gate.REVIEWER_CONFIG_HINT}`;
      core?.warning?.(`Governance policy unavailable: ${policyProblem}`);
    } else {
      // A trusted policy that cannot be read must replace stale successes with
      // blocking statuses instead of leaving the pull request looking green.
      core?.warning?.(`Governance policy unavailable: ${error?.code || error?.name || 'Error'}`);
    }
  }
  if (!loaded) {
    return run({ github, context, core, policy: null, policySha: null, policyCommit: null,
      defaultBranch: branch || fallback, policyProblem });
  }
  return run({ github, context, core, ...loaded, defaultBranch: branch });
}

module.exports = { runGate, loadPolicy, defaultBranch };

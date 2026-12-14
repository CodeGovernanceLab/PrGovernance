'use strict';

const carryForward = require('./carry_forward.cjs');
// pr-governance/v3 evaluator. Pure functions only: no I/O, no timers and no Node built-ins.

const SCHEMA = 'pr-governance/v3';
const MODES = ['enforce', 'local', 'report-only'];
const POLICY_FIELDS = ['version', 'mode', 'r0_paths', 'r2_paths',
  'dependabot_template_exemption', 'max_evidence_age_hours'];
const POLICY_OPTIONAL_FIELDS = ['ai_review', 'autoland', 'owner', 'reviewer', 'reviewers', 'review_routing',
  'max_r1_diff_lines', 'blocking_severity', 'blocking_severity_by_tier', 'block_unresolved_threads',
  'require_clearing_label_on_r2', 'require_owner_approval_on_r2', 'owner_approval_paths'];
// A policy file may leave the reviewer identity to protected configuration, so
// a missing reviewer names every accepted source instead of surfacing as a
// generic field error. The three legacy variables remain a valid explicit
// configuration; downstream callers feed them from RISK_GATE_REVIEWER_*.
const REVIEWER_CONFIG_HINT = 'GOVERNANCE_REVIEWERS_JSON, repository policy reviewer/reviewers, '
  + 'or the GOVERNANCE_REVIEWER_APP_ID, GOVERNANCE_REVIEWER_USER_ID and GOVERNANCE_REVIEWER_LOGIN variables';
const REVIEWER_CONFIG_CODE = 'REVIEWER_CONFIG';
const REVIEWER_FIELDS = ['provider', 'app_id', 'user_id', 'login'];
const OWNER_FIELDS = ['user_id', 'login'];
const PROVIDERS = ['claude', 'codex', 'cursor', 'deepseek', 'opencode'];
const MARKER_NAMES = [
  'ai-review-receipt:v1',
  'codex-review-receipt:v1',
  'codex-review-state:v1',
];
const ROUTING_FIELDS = ['dispatch_mentions'];
const COMPLETE_COVERAGE = ['complete', 'completed', 'full', 'reported_complete', 'all'];
const DEPENDABOT = 'dependabot[bot]';
// Lower index is more severe. `blocking_severity` names the mildest level that
// still blocks, so P2 blocks P0, P1 and P2 while P3 stays advisory.
const SEVERITY_LEVELS = { P0: 0, CRITICAL: 0, P1: 1, HIGH: 1, P2: 2, MEDIUM: 2, P3: 3, LOW: 3 };
const BLOCKING_LEVELS = ['P0', 'P1', 'P2', 'P3'];
const DEFAULT_BLOCKING_SEVERITY = 'P2';
// Without a per-tier policy, R0/R1 block only on P1 and above even when the
// repository-wide threshold is stricter, so medium findings cannot park
// ordinary changes in repeated fix rounds.
const ORG_TIER_CEILING = { R0: 'P1', R1: 'P1' };
// An owner label bound to the evaluated head and applied after a receipt was
// posted accepts that receipt's findings milder than P1; P0/P1 still block.
const OWNER_ACCEPTANCE_CEILING = 'P1';

const lenientSeverity = (base, ceiling) => (ceiling && SEVERITY_LEVELS[ceiling] < SEVERITY_LEVELS[base] ? ceiling : base);

function effectiveBlockingSeverity(policy, tier) {
  const byTier = policy.blocking_severity_by_tier;
  const base = byTier?.[tier] || policy.blocking_severity || DEFAULT_BLOCKING_SEVERITY;
  return lenientSeverity(base, byTier ? null : ORG_TIER_CEILING[tier]);
}
const CLEARING_LABELS = ['owner-approved', 'agent-approved'];

const assert = (condition, message) => { if (!condition) throw new Error(message); };

// ---------------------------------------------------------------- digests ---

function utf8Bytes(text) {
  const bytes = [];
  for (let index = 0; index < text.length; index++) {
    const point = text.codePointAt(index);
    if (point > 0xffff) index++;
    if (point < 0x80) bytes.push(point);
    else if (point < 0x800) bytes.push(0xc0 | (point >> 6), 0x80 | (point & 63));
    else if (point < 0x10000) bytes.push(0xe0 | (point >> 12), 0x80 | ((point >> 6) & 63), 0x80 | (point & 63));
    else bytes.push(0xf0 | (point >> 18), 0x80 | ((point >> 12) & 63), 0x80 | ((point >> 6) & 63), 0x80 | (point & 63));
  }
  return Uint8Array.from(bytes);
}

const ROUND = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const rotate = (value, bits) => (value >>> bits) | (value << (32 - bits));

function sha256Hex(text) {
  const bytes = utf8Bytes(String(text));
  const total = Math.ceil((bytes.length + 9) / 64) * 64;
  const block = new Uint8Array(total);
  block.set(bytes);
  block[bytes.length] = 0x80;
  const view = new DataView(block.buffer);
  view.setUint32(total - 8, Math.floor((bytes.length * 8) / 0x100000000));
  view.setUint32(total - 4, (bytes.length * 8) >>> 0);
  const state = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const schedule = new Uint32Array(64);
  for (let offset = 0; offset < total; offset += 64) {
    for (let index = 0; index < 16; index++) schedule[index] = view.getUint32(offset + index * 4);
    for (let index = 16; index < 64; index++) {
      const a = schedule[index - 15];
      const b = schedule[index - 2];
      const s0 = rotate(a, 7) ^ rotate(a, 18) ^ (a >>> 3);
      const s1 = rotate(b, 17) ^ rotate(b, 19) ^ (b >>> 10);
      schedule[index] = (schedule[index - 16] + s0 + schedule[index - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = state;
    for (let index = 0; index < 64; index++) {
      const s1 = rotate(e, 6) ^ rotate(e, 11) ^ rotate(e, 25);
      const choice = (e & f) ^ (~e & g);
      const t1 = (h + s1 + choice + ROUND[index] + schedule[index]) >>> 0;
      const s0 = rotate(a, 2) ^ rotate(a, 13) ^ rotate(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + majority) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    state[0] = (state[0] + a) >>> 0; state[1] = (state[1] + b) >>> 0;
    state[2] = (state[2] + c) >>> 0; state[3] = (state[3] + d) >>> 0;
    state[4] = (state[4] + e) >>> 0; state[5] = (state[5] + f) >>> 0;
    state[6] = (state[6] + g) >>> 0; state[7] = (state[7] + h) >>> 0;
  }
  return state.map(value => value.toString(16).padStart(8, '0')).join('');
}

// Sorted keys and no undefined leaves: the same evidence always hashes the same.
function canonical(value) {
  if (value === undefined) return 'null';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const digest = value => sha256Hex(canonical(value));
const isSha = value => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const matchesPath = (path, rule) => rule.endsWith('/') ? path.startsWith(rule) : path === rule;
const normalizeLogin = login => String(login || '').replace(/\[bot\]$/i, '').toLowerCase();

// ----------------------------------------------------------------- policy ---

function sameKeys(object, expected, label, optional = []) {
  assert(object && typeof object === 'object' && !Array.isArray(object), `Invalid ${label}`);
  const allowed = new Set([...expected, ...optional]);
  const actual = Object.keys(object);
  assert(actual.every(key => allowed.has(key))
    && expected.every(key => Object.prototype.hasOwnProperty.call(object, key)),
    `Invalid ${label} fields`);
}

const isPositiveId = value => Number.isSafeInteger(value) && value > 0;

function validateReviewer(reviewer, label) {
  sameKeys(reviewer, REVIEWER_FIELDS, label);
  assert(PROVIDERS.includes(reviewer.provider), `Unsupported reviewer provider: ${String(reviewer.provider)}`);
  assert(isPositiveId(reviewer.app_id), `Invalid ${label} app id`);
  assert(isPositiveId(reviewer.user_id), `Invalid ${label} user id`);
  assert(typeof reviewer.login === 'string' && /^[A-Za-z0-9][A-Za-z0-9-]*\[bot\]$/.test(reviewer.login),
    `Invalid ${label} login`);
}

const sameReviewer = (left, right) => left.provider === right.provider
  && left.app_id === right.app_id
  && left.user_id === right.user_id
  && normalizeLogin(left.login) === normalizeLogin(right.login);

const reviewerConfigError = detail => Object.assign(
  new Error(`${detail}: provide ${REVIEWER_CONFIG_HINT}`),
  { code: REVIEWER_CONFIG_CODE },
);

// Explicit reviewer configuration wins over the repository policy. A full JSON
// chain is tried first, then the three legacy variables; a partial legacy set
// fails closed instead of silently falling back to the committed policy.
function reviewersFromEnv(env = {}) {
  const raw = env.GOVERNANCE_REVIEWERS_JSON;
  if (!raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw reviewerConfigError('GOVERNANCE_REVIEWERS_JSON is not valid JSON');
  }
  if (!Array.isArray(parsed) || !parsed.length) {
    throw reviewerConfigError('GOVERNANCE_REVIEWERS_JSON must be a non-empty array');
  }
  return parsed;
}

function reviewerFromEnv(env = {}) {
  const appId = env.GOVERNANCE_REVIEWER_APP_ID;
  const userId = env.GOVERNANCE_REVIEWER_USER_ID;
  const login = env.GOVERNANCE_REVIEWER_LOGIN;
  if (!appId && !userId && !login) return null;
  const app = Number(appId);
  const user = Number(userId);
  if (!Number.isSafeInteger(app) || app < 1 || !Number.isSafeInteger(user) || user < 1
    || typeof login !== 'string' || !login) {
    throw reviewerConfigError('Incomplete reviewer configuration');
  }
  return { provider: env.GOVERNANCE_REVIEWER_PROVIDER || 'opencode', app_id: app, user_id: user, login };
}

// The gate and the nudge both resolve a reviewer through this function, so a
// receipt is judged against exactly the identities the gate would accept.
function resolveReviewerPolicy(policy, env = {}) {
  const resolved = { ...policy };
  const reviewers = reviewersFromEnv(env);
  if (reviewers) {
    resolved.reviewers = reviewers;
    resolved.reviewer = reviewers[0];
  } else {
    const reviewer = reviewerFromEnv(env);
    if (reviewer) {
      resolved.reviewer = reviewer;
      resolved.reviewers = [reviewer];
    }
  }
  if (resolved.reviewer === undefined
    && !(Array.isArray(resolved.reviewers) && resolved.reviewers.length > 0)) {
    throw reviewerConfigError('Reviewer configuration is required');
  }
  return resolved;
}

function reviewerChain(policy) {
  const chain = Array.isArray(policy.reviewers) && policy.reviewers.length
    ? policy.reviewers
    : [policy.reviewer];
  for (const entry of chain) validateReviewer(entry, 'reviewer');
  if (policy.reviewer !== undefined) {
    assert(sameReviewer(chain[0], policy.reviewer), 'reviewer must match reviewers[0]');
  }
  const ids = new Set();
  for (const entry of chain) {
    assert(!ids.has(entry.user_id), 'Duplicate reviewer user id in reviewers');
    ids.add(entry.user_id);
  }
  return chain;
}

function validatePolicy(policy) {
  sameKeys(policy, POLICY_FIELDS, 'policy', POLICY_OPTIONAL_FIELDS);
  assert(policy.version === SCHEMA, `Unsupported policy version: ${String(policy.version)}`);
  assert(MODES.includes(policy.mode), `Unsupported policy mode: ${String(policy.mode)}`);
  assert(policy.reviewer !== undefined || (Array.isArray(policy.reviewers) && policy.reviewers.length > 0),
    `Reviewer configuration is required: provide ${REVIEWER_CONFIG_HINT}`);
  if (policy.reviewer !== undefined) validateReviewer(policy.reviewer, 'reviewer');
  if (policy.reviewers !== undefined) reviewerChain(policy);
  // The owner comes from protected repository variables, so the committed
  // policy may leave it out. When it is present, it must be well formed.
  if (policy.owner !== undefined) {
    sameKeys(policy.owner, OWNER_FIELDS, 'owner');
    assert(isPositiveId(policy.owner.user_id), 'Invalid owner user id');
    assert(typeof policy.owner.login === 'string' && policy.owner.login.length > 0, 'Invalid owner login');
  }
  for (const field of ['r0_paths', 'r2_paths', 'owner_approval_paths']) {
    if (field === 'owner_approval_paths' && policy[field] === undefined) continue;
    const rules = policy[field];
    assert(Array.isArray(rules), `Invalid ${field}`);
    assert(new Set(rules).size === rules.length, `Duplicate rule in ${field}`);
    for (const rule of rules) {
      assert(typeof rule === 'string' && rule.length > 0 && !rule.startsWith('/') && !rule.includes('\\')
        && !rule.replace(/\/$/, '').split('/').some(part => part === '..' || part === '.' || part === ''),
      `Invalid ${field} rule: ${String(rule)}`);
    }
  }
  assert(typeof policy.dependabot_template_exemption === 'boolean', 'Invalid dependabot_template_exemption');
  assert(typeof policy.max_evidence_age_hours === 'number' && policy.max_evidence_age_hours >= 1
    && policy.max_evidence_age_hours <= 720, 'Invalid max_evidence_age_hours');
  if (policy.ai_review !== undefined) {
    assert(['advisory', 'required'].includes(policy.ai_review), 'Invalid ai_review');
  }
  if (policy.blocking_severity !== undefined) {
    assert(BLOCKING_LEVELS.includes(policy.blocking_severity), 'Invalid blocking_severity');
  }
  if (policy.blocking_severity_by_tier !== undefined) {
    const byTier = policy.blocking_severity_by_tier;
    assert(byTier && typeof byTier === 'object' && !Array.isArray(byTier)
      && Object.entries(byTier).every(([tier, level]) => ['R0', 'R1', 'R2'].includes(tier)
        && BLOCKING_LEVELS.includes(level)), 'Invalid blocking_severity_by_tier');
  }
  if (policy.block_unresolved_threads !== undefined) {
    assert(typeof policy.block_unresolved_threads === 'boolean', 'Invalid block_unresolved_threads');
  }
  if (policy.require_clearing_label_on_r2 !== undefined) {
    assert(typeof policy.require_clearing_label_on_r2 === 'boolean', 'Invalid require_clearing_label_on_r2');
  }
  if (policy.require_owner_approval_on_r2 !== undefined) {
    assert(typeof policy.require_owner_approval_on_r2 === 'boolean', 'Invalid require_owner_approval_on_r2');
  }
  assert(!(policy.require_owner_approval_on_r2 === true && policy.require_clearing_label_on_r2 === false),
    'Conflicting R2 clearing policy flags');
  if (policy.max_r1_diff_lines !== undefined) {
    assert(Number.isSafeInteger(policy.max_r1_diff_lines) && policy.max_r1_diff_lines >= 50
      && policy.max_r1_diff_lines <= 5000, 'Invalid max_r1_diff_lines');
  }
  if (policy.review_routing !== undefined) {
    sameKeys(policy.review_routing, ROUTING_FIELDS, 'review_routing');
    const mentions = policy.review_routing.dispatch_mentions;
    assert(Array.isArray(mentions) && mentions.length > 0, 'Invalid dispatch_mentions');
    for (const mention of mentions) {
      assert(typeof mention === 'string' && mention.length > 0, 'Invalid dispatch mention');
    }
  }
  return policy;
}

// --------------------------------------------------------- path classifyng ---

const PROTECTED_TOKEN = new RegExp('(^|[/_.-])(auth(?:entication|orization)?|oauth|login|session|tokens?'
  + '|credentials?|secrets?|iam|permissions?|privacy|storage|trad(?:e|es|ing)|execut(?:ion|or)s?|orders?'
  + '|brokers?|risk|deploy(?:ment)?|release|runtime|strateg(?:y|ies)|governance|settings?|config(?:uration)?)'
  + '([/_.-]|$)');
const MANIFEST = new RegExp('(^|/)(dockerfile(?:\\..*)?|docker-compose[^/]*|compose\\.ya?ml|vercel\\.json'
  + '|wrangler\\.(?:toml|jsonc?)|firebase\\.json|package(?:-lock)?\\.json|requirements[^/]*|pyproject\\.toml'
  + '|setup\\.(?:py|cfg)|uv\\.lock|poetry\\.lock|yarn\\.lock|pnpm-lock\\.yaml|makefile|.*\\.config\\.[^/]+'
  + '|\\.ruff\\.toml|ruff-shared\\.toml|pyrightconfig\\.json|\\.importlinter|importlinter\\.toml'
  + '|build\\.gradle(?:\\.kts)?|settings\\.gradle(?:\\.kts)?|\\.pre-commit-config\\.yaml'
  + '|knip\\.jsonc?|\\.jscpd\\.json)$');
const LOCKFILE_OR_PROSE = /(?:^|\/)(?:package-lock\.json|uv\.lock|poetry\.lock|yarn\.lock|pnpm-lock\.yaml|cargo\.lock|gemfile\.lock)$|\.(?:md|txt|rst)$/i;
const FIXTURE_PATH = /(?:^|\/)fixtures(?:\/|$)/i;
const TEST_PATH = /(?:^|\/)(?:tests?|__tests__|spec)(?:\/|$)|(?:\.|_)(?:test|spec)\.[^/]+$/i;
const TEST_SKIP_DIRECTIVE = /\b(?:unittest\.skip(?:If|Unless)?|pytest\.mark\.(?:skip|skipif|xfail)|(?:test|it|describe)\.skip|skipTest\s*\()/;
const DEFAULT_MAX_R1_DIFF_LINES = 500;
const GOVERNANCE_SCRIPT = /^scripts\/[^/]*(?:check|verify|validate|hygiene|lint)[^/]*\.(?:py|sh|js|cjs|mjs|ts)$/;
const SECRET_MATERIAL = /\.(?:tf|tfvars|pem|key|p12|pfx)$/;

function pathTier(path, policy) {
  assert(typeof path === 'string' && path.length > 0 && !path.startsWith('/') && !path.includes('\\')
    && !path.split('/').some(part => part === '..' || part === '.' || part === ''), 'Unknown path');
  const lowered = path.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  // Protected paths outrank prose, examples and fixtures: a document that names
  // a credential is not low risk.
  if (lowered.startsWith('.github/')
    || /(^|\/)(agents|claude)\.md$/.test(lowered)
    || /(^|\/)(codeowners|\.coderabbit\.ya?ml|\.env(?:[._-](?!(?:example|sample|template)$).*)?)$/.test(lowered)
    || PROTECTED_TOKEN.test(lowered)
    || MANIFEST.test(lowered)
    || GOVERNANCE_SCRIPT.test(lowered)
    || SECRET_MATERIAL.test(lowered)
    || policy.r2_paths.some(rule => matchesPath(path, rule))) return 'R2';
  return policy.r0_paths.some(rule => matchesPath(path, rule)) && /\.(?:md|txt)$/.test(lowered) ? 'R0' : 'R1';
}

const isWorkflowPath = path => path.startsWith('.github/workflows/');

// A workflow is unprivileged when it can reach no credential and no write scope:
// explicit top-level permissions with no write, no secrets context except
// secrets.GITHUB_TOKEN, no environment, no OIDC, no privileged triggers, no
// self-hosted runner, and every remote action pinned. Matching is deliberately broad: a false "privileged" only
// sends a Dependabot repin to the owner.
const PRIVILEGED_WORKFLOW = [
  /\bsecrets\b(?!\.GITHUB_TOKEN\b)/,
  /(?:^|[\s{,])['"]?environment['"]?\s*:/m,
  /\bself-hosted\b/,
  /\bid-token\b/,
  /\b(?:pull_request_target|workflow_run)\b/,
  /\bwrite-all\b|[\s{,]['"]?[a-z-]+['"]?\s*:\s*['"]?write\b/,
];
function unprivilegedWorkflow(text) {
  if (typeof text !== 'string' || !/^permissions\s*:/m.test(text)) return false;
  if (PRIVILEGED_WORKFLOW.some(re => re.test(text))) return false;
  for (const m of text.matchAll(/(?:^|[\s{,])['"]?uses['"]?\s*:\s*['"]?([^'"\s#,}]+)/gm)) {
    const ref = m[1];
    if (ref.startsWith('./')) continue;
    if (ref.startsWith('docker://') ? !ref.includes('@sha256:') : !/^[^@]+@[0-9a-f]{40}$/.test(ref)) return false;
  }
  return true;
}

function isCoreOwnerPath(path) {
  const lowered = path.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  return lowered.startsWith('.github/workflows/')
    || lowered.startsWith('.github/governance/')
    || lowered.startsWith('pr-governance/')
    || lowered.startsWith('governance/')
    || /(^|\/)(codeowners|\.env(?:[._-](?!(?:example|sample|template)$).*)?)$/.test(lowered)
    || SECRET_MATERIAL.test(lowered);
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

// The gate itself is bumped through the same Dependabot flow it enforces, so a
// repin of this action cannot depend on a label the gated version would deny.
const GOVERNANCE_ACTION = /^(?:CodeGovernanceLab|Pigbibi)\/PrGovernance(?:\/|$)/i;

// The files endpoint may omit large text patches. Collection can recover them
// from an immutable compare diff; classification still requires exact counts.
function completePatch(file) {
  const patch = typeof file.patch === 'string' ? file.patch : '';
  const lines = patch.split('\n');
  return lines.filter(line => line.startsWith('+')).length === file.additions
    && lines.filter(line => line.startsWith('-')).length === file.deletions
    && Boolean(patch || (file.additions === 0 && file.deletions === 0 && file.status === 'renamed'));
}

function classify(files, expected, policy, options = {}) {
  assert(Array.isArray(files) && files.length > 0 && files.length === expected && files.length < 3000,
    'Incomplete file list');
  assert(new Set(files.map(file => file.filename)).size === files.length, 'Duplicate file');
  const dependabot = options.dependabot || {};
  const allowlisted = dependabot.detected && Array.isArray(dependabot.action_files) ? dependabot.action_files : [];
  const managed = dependabot.detected && Array.isArray(dependabot.managed_files) ? dependabot.managed_files : [];
  let tier = 'R0';
  const rules = [];
  let effectiveDiffLines = 0;
  let newMonolith = false;
  let ownerRedline = false;
  const scopedOwnerRules = Array.isArray(policy.owner_approval_paths) ? policy.owner_approval_paths : null;
  const maxR1DiffLines = Number.isSafeInteger(policy.max_r1_diff_lines)
    ? policy.max_r1_diff_lines : DEFAULT_MAX_R1_DIFF_LINES;
  for (const file of files) {
    assert(['added', 'modified', 'removed', 'renamed', 'copied', 'changed'].includes(file.status), 'Unknown file status');
    assert(isSha(file.sha), 'Missing file object SHA');
    assert(Number.isSafeInteger(file.additions) && file.additions >= 0
      && Number.isSafeInteger(file.deletions) && file.deletions >= 0, 'Unknown diff size');
    if (file.status === 'renamed') assert(file.previous_filename, 'Missing previous path');
    const paths = [file.filename, file.previous_filename].filter(Boolean);
    let fileTier = paths.map(path => pathTier(path, policy)).sort().at(-1);
    let fileOwnerRedline = paths.some(path => isCoreOwnerPath(path)
      || (scopedOwnerRules !== null && scopedOwnerRules.some(rule => matchesPath(path, rule))));
    if (fileOwnerRedline) fileTier = 'R2';
    // Count actual hunk lines: missing or truncated patches cannot attest coverage.
    const patch = file.patch || '';
    const lines = patch.split('\n');
    assert(completePatch(file), 'Incomplete patch');
    const changed = lines.filter(line => /^[+-]/.test(line)).map(line => line.slice(1));
    // R0 is deliberately narrow: even inline code, links and HTML need a reviewer.
    if (fileTier === 'R0' && (file.status !== 'modified'
      || changed.some(line => /[`~<>\[\]{}\\$]|^\s{4}|(?:https?:|javascript:|\b(?:curl|wget|npm|python|sudo|bash)\b)/i.test(line)))) fileTier = 'R1';
    if (paths.some(path => /\.(?:md|txt)$/.test(path))
      && changed.some(line => /\b(?:auth|iam|secret|credential|permission|trading|orders?|strategy|deploy|workflow|owner-approved)\b|认证|授权|凭据|交易|下单|部署/i.test(line))) fileTier = 'R2';
    // Adding test-skipping directives in test files escalates to R2 so test weakening cannot silently merge.
    const added = lines.filter(line => line.startsWith('+') && !line.startsWith('+++')).map(line => line.slice(1));
    if (TEST_PATH.test(file.filename) && added.some(line => TEST_SKIP_DIRECTIVE.test(line))) {
      fileTier = 'R2';
      fileOwnerRedline = true;
    }
    // A verified Dependabot update inside an allowlisted workflow is nothing but
    // a repin, so it may merge without a clearing label. Everything else in a
    // workflow definition still needs one.
    if (fileTier === 'R2' && dependabot.detected && isWorkflowPath(file.filename)
      && !file.previous_filename) {
      const repinned = actionRepinTargets(file);
      if (repinned && (allowlisted.includes(file.filename)
        || repinned.every(target => GOVERNANCE_ACTION.test(target)))) {
        fileTier = 'R1';
        fileOwnerRedline = false;
      }
    }
    // A verified Dependabot update confined to a manifest the repository lists in
    // its own Dependabot policy is routine maintenance, not a hand-edited
    // manifest: no clearing label is required.
    if (fileTier === 'R2' && managed.includes(file.filename) && file.status === 'modified'
      && !file.previous_filename) {
      fileTier = 'R1';
      fileOwnerRedline = false;
    }
    if (!LOCKFILE_OR_PROSE.test(file.filename) && !FIXTURE_PATH.test(file.filename)) {
      effectiveDiffLines += file.additions + file.deletions;
      if (file.status === 'added' && !TEST_PATH.test(file.filename) && file.additions > maxR1DiffLines) {
        newMonolith = true;
      }
    }
    if (fileTier > tier) tier = fileTier;
    if (fileOwnerRedline) ownerRedline = true;
    rules.push({ paths, tier: fileTier });
  }
  let volumeEscalated = false;
  if ((effectiveDiffLines > maxR1DiffLines || newMonolith) && tier < 'R2' && !dependabot.detected) {
    tier = 'R2';
    volumeEscalated = true;
  }
  return { tier, rules, effectiveDiffLines, newMonolith, volumeEscalated, ownerRedline };
}

// --------------------------------------------------------------- evidence ---

function binding(snapshot, policySha) {
  const pr = snapshot.pr;
  assert(isSha(pr.head.sha) && isSha(pr.base.sha), 'Unknown commit');
  assert(isSha(snapshot.policyCommit), 'Unknown policy commit');
  return {
    repository: snapshot.repository,
    repository_id: pr.base?.repo?.id ?? null,
    pr_number: pr.number,
    head_sha: pr.head.sha,
    base_sha: pr.base.sha,
    policy_commit: snapshot.policyCommit,
    policy_sha256: policySha,
    diff_sha256: digest(snapshot.files.map(file => ({
      filename: file.filename,
      previous_filename: file.previous_filename || null,
      status: file.status,
      sha: file.sha,
      additions: file.additions,
      deletions: file.deletions,
      patch: file.patch || '',
    })).sort((left, right) => (left.filename < right.filename ? -1 : left.filename > right.filename ? 1 : 0))),
  };
}

// Bodies never enter a digest or a log line: only identity and timing do.
const stableComment = comment => ({
  id: comment.id,
  user: { id: comment.user?.id ?? null, login: comment.user?.login ?? null, type: comment.user?.type ?? null },
  created_at: comment.created_at ?? null,
  updated_at: comment.updated_at ?? null,
});

const stableThread = thread => ({
  id: thread.id,
  isResolved: thread.isResolved === true,
  isOutdated: thread.isOutdated === true,
  author: thread.author?.login ?? null,
});

const sameLogin = (user, reviewer) => Boolean(user) && normalizeLogin(user.login) === normalizeLogin(reviewer.login);

function matchesReviewer(user, reviewer) {
  return sameLogin(user, reviewer) && user.id === reviewer.user_id;
}

// GraphQL returns the thread author login for every thread but the numeric id
// only when the viewer may read it, so a present id has to match and an absent
// one falls back to the normalised login.
function matchesThreadAuthor(author, reviewer) {
  if (!sameLogin(author, reviewer)) return false;
  if (author.id === undefined || author.id === null) return true;
  return author.id === reviewer.user_id;
}

// Collects every marker occurrence, terminated by `-->`. A marker whose body
// contains the terminator therefore fails to parse instead of being accepted.
function markerPayloads(body, name) {
  const needle = new RegExp(`<!--\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*`, 'g');
  const payloads = [];
  let match;
  while ((match = needle.exec(body)) !== null) {
    const start = match.index + match[0].length;
    const end = body.indexOf('-->', start);
    payloads.push(end < 0 ? null : body.slice(start, end).trim());
  }
  return payloads;
}

const carriesMarker = body => MARKER_NAMES.some(name => markerPayloads(body, name).length > 0);

const REVIEW_TEXT = {
  review_complete: 'Reviewer evidence covers this head',
  review_pending: 'Waiting for reviewer evidence on this head',
  review_running: 'Reviewer review is still running on this head',
  review_malformed: 'Newest reviewer marker is malformed or ambiguous',
  review_stale: 'Reviewer evidence covers another commit',
  review_findings: 'Reviewer reported unresolved findings',
  review_findings_unknown: 'Reviewer findings state is not reported',
  review_partial: 'Reviewer coverage is incomplete',
  review_expired: 'Reviewer evidence exceeds the policy age limit',
  review_threads: 'Unresolved reviewer threads remain on this head',
  review_advisory: 'Reviewer findings are advisory on this head',
  review_dependabot_exempt: 'Automated patch/minor dependency update: AI review exempt',
};

// Severity may arrive as a field the reviewer sets, or only as the badge and
// heading a reviewer writes. The scan is deliberately narrow: a miss keeps the
// finding blocking, so a phrasing change can never silently downgrade it.
function severityFromBody(body, advisory = false) {
  let worst = null;
  const take = name => {
    const level = SEVERITY_LEVELS[String(name).toUpperCase()];
    if (level !== undefined && (worst === null || level < worst)) worst = level;
  };
  for (const match of String(body).matchAll(/\*\*\[(CRITICAL|HIGH|MEDIUM|LOW)\]\*\*/gi)) take(match[1]);
  for (const match of String(body).matchAll(/· \*\*(Critical|High|Medium|Low)\*\*/g)) take(match[1]);
  for (const match of String(body).matchAll(/badge\/(P[0-3])-/g)) take(match[1]);
  if (advisory) {
    for (const match of String(body).matchAll(/\*\*\[(P[0-3])\]\*\*/g)) take(match[1]);
  }
  return worst;
}

function markerSeverity(review) {
  // Both sources are read and the worst wins: a marker that names a mild
  // maximum while listing a severe finding must not become advisory.
  let worst = Object.hasOwn(SEVERITY_LEVELS, review.max_severity)
    ? SEVERITY_LEVELS[review.max_severity] : null;
  if (!Array.isArray(review.findings)) return worst;
  for (const finding of review.findings) {
    const level = Object.hasOwn(SEVERITY_LEVELS, finding?.severity ?? '')
      ? SEVERITY_LEVELS[finding.severity] : undefined;
    if (level !== undefined && (worst === null || level < worst)) worst = level;
  }
  return worst;
}

function normalizeMarker(format, payload) {
  const receipt = format === 'ai-review-receipt:v1' || format === 'codex-review-receipt:v1';
  const review = receipt ? payload?.review : payload?.code_review;
  if (!review || typeof review !== 'object' || Array.isArray(review)) return null;
  if (typeof review.commit_sha !== 'string') return null;
  if (receipt) {
    const unresolved = review.unresolved_findings;
    let flagged = null;
    if (typeof unresolved === 'boolean') flagged = unresolved;
    else if (Number.isSafeInteger(unresolved) && unresolved >= 0) flagged = unresolved > 0;
    const coverage = typeof review.coverage === 'string' ? review.coverage.trim().toLowerCase() : '';
    // Legacy codex-review-receipt:v1 often omits status and means completed; an
    // explicit non-completed status must stay pending/running instead of passing.
    const status = typeof review.status === 'string' && review.status
      ? review.status
      : 'completed';
    return { commit_sha: review.commit_sha, status, unresolved: flagged,
      severity: markerSeverity(review),
      coverage: COMPLETE_COVERAGE.includes(coverage) ? 'complete' : 'partial', coverage_raw: coverage || null };
  }
  const unresolved = review.has_unresolved_findings;
  return {
    commit_sha: review.commit_sha,
    status: typeof review.status === 'string' ? review.status : '',
    unresolved: typeof unresolved === 'boolean' ? unresolved : null,
    severity: markerSeverity(review),
    coverage: 'complete',
    coverage_raw: null,
  };
}

function matchesAnyReviewer(user, chain) {
  return chain.some(reviewer => matchesReviewer(user, reviewer));
}

function evaluateReviewerComment(comment, stamp, chain, empty, snapshot, policy, now) {
  const bound = { ...empty, comment_id: comment.id };
  const found = [];
  for (const name of MARKER_NAMES) {
    for (const payload of markerPayloads(comment.body, name)) found.push({ name, payload });
  }
  if (found.length !== 1) return { ...bound, state: 'failure', reason: 'review_malformed' };
  let parsed;
  try {
    parsed = JSON.parse(found[0].payload);
  } catch {
    return { ...bound, state: 'failure', reason: 'review_malformed' };
  }
  const evidence = normalizeMarker(found[0].name, parsed);
  if (!evidence) return { ...bound, state: 'failure', reason: 'review_malformed' };
  const matched = chain.find(reviewer => matchesReviewer(comment.user, reviewer));
  Object.assign(bound, { provider: matched?.provider ?? empty.provider, format: found[0].name,
    commit_sha: evidence.commit_sha, coverage: evidence.coverage, unresolved: evidence.unresolved,
    severity: evidence.severity });
  if (evidence.status !== 'completed') return { ...bound, state: 'pending', reason: 'review_running' };
  if (evidence.commit_sha !== snapshot.pr.head.sha) return { ...bound, state: 'failure', reason: 'review_stale' };
  if (evidence.unresolved === null) return { ...bound, state: 'failure', reason: 'review_findings_unknown' };
  // Coverage and freshness decide whether the verdict is usable at all, so they
  // precede the severity question: a partial or expired review never becomes
  // advisory just because the finding it could not finish was mild.
  if (evidence.coverage !== 'complete') return { ...bound, state: 'failure', reason: 'review_partial' };
  const limit = policy.max_evidence_age_hours * 3600;
  if (!Number.isFinite(stamp)) return { ...bound, state: 'failure', reason: 'review_malformed' };
  if (now - Math.floor(stamp / 1000) > limit) return { ...bound, state: 'failure', reason: 'review_expired' };
  if (policy.ai_review !== 'required') {
    const marker = found[0].name === 'codex-review-state:v1' ? parsed.code_review : parsed.review;
    const listed = Array.isArray(marker.findings) ? marker.findings.length : 0;
    bound.count = !evidence.unresolved ? 0 : Number.isSafeInteger(marker.unresolved_findings)
      ? marker.unresolved_findings : listed || comment.body.match(/^- \*\*\[[A-Z0-9]+\]\*\*/gm)?.length || 1;
  }
  if (evidence.unresolved === true) {
    // Both the marker and the prose can carry a level, and a marker that names a
    // mild maximum while the body reports a severe finding must stay blocking.
    const severity = [evidence.severity, severityFromBody(comment.body, policy.ai_review !== 'required')]
      .filter(Number.isInteger)
      .reduce((worst, level) => (worst === null || level < worst ? level : worst), null);
    if (policy.ai_review !== 'required') {
      return { ...bound, state: 'success', reason: 'review_advisory', severity };
    }
    // The owner can only accept findings they could have seen: the label must
    // postdate this receipt, and an edited receipt needs a fresh label.
    const ownerAccepted = Number.isFinite(policy.owner_accepted_at) && policy.owner_accepted_at > stamp;
    const blocking = policy.blocking_severity || DEFAULT_BLOCKING_SEVERITY;
    const threshold = SEVERITY_LEVELS[ownerAccepted ? lenientSeverity(blocking, OWNER_ACCEPTANCE_CEILING) : blocking];
    // Only findings above the policy threshold are advisory; an unreadable
    // severity stays blocking.
    if (severity !== null && severity > threshold) {
      return { ...bound, state: 'success', reason: 'review_advisory', severity };
    }
    return { ...bound, state: 'failure', reason: 'review_findings', severity };
  }
  return { ...bound, state: 'success', reason: 'review_complete' };
}

function reviewerEvidence(snapshot, policy, now) {
  const chain = reviewerChain(policy);
  const primary = chain[0];
  const empty = { provider: primary.provider, state: 'pending', reason: 'review_pending', comment_id: null,
    format: null, commit_sha: null, coverage: null, unresolved: null, severity: null };
  const candidates = (snapshot.comments || [])
    .filter(comment => matchesAnyReviewer(comment.user, chain) && typeof comment.body === 'string'
      && carriesMarker(comment.body))
    .map(comment => {
      assert(Number.isSafeInteger(comment.id) && comment.id > 0, 'Unknown comment metadata');
      return { comment, stamp: Date.parse(comment.updated_at) };
    })
    .sort((left, right) => (right.stamp || 0) - (left.stamp || 0) || right.comment.id - left.comment.id);
  if (!candidates.length) return empty;
  // Evaluate the newest marker-bearing comment per distinct reviewer identity
  // so a clean receipt from one provider cannot silently erase blocking
  // findings posted by another provider on the same head.
  const latestByReviewer = [];
  const seenReviewers = new Set();
  for (const entry of candidates) {
    const key = entry.comment.user.id;
    if (seenReviewers.has(key)) continue;
    seenReviewers.add(key);
    latestByReviewer.push(evaluateReviewerComment(entry.comment, entry.stamp, chain, empty, snapshot, policy, now));
  }
  // Scope aggregation to reviewers who spoke on this head (plus malformed
  // latest markers, which cannot prove which head they targeted). If none
  // targeted this head yet, fall back to the newest overall verdict (stale).
  const onHead = latestByReviewer.filter(item => item.commit_sha === snapshot.pr.head.sha || item.reason === 'review_malformed');
  if (!onHead.length) return latestByReviewer[0];
  if (policy.ai_review !== 'required') {
    const usable = onHead.filter(item => item.state === 'success');
    if (usable.length) {
      const worst = usable.filter(item => item.unresolved)
        .sort((a, b) => (a.severity ?? 99) - (b.severity ?? 99))[0];
      return { ...(worst || usable[0]), count: usable.reduce((sum, item) => sum + item.count, 0) };
    }
  }
  // Substantive failures (blocking findings, partial coverage, malformed or
  // unknown findings) always win over another provider's clean receipt so a
  // second reviewer can never erase a reported problem.
  const substantiveFailures = onHead.filter(
    item => item.state === 'failure' && item.reason !== 'review_expired',
  );
  if (substantiveFailures.length) {
    substantiveFailures.sort((left, right) => {
      const leftRank = left.reason === 'review_findings' ? 0 : 1;
      const rightRank = right.reason === 'review_findings' ? 0 : 1;
      if (leftRank !== rightRank) return leftRank - rightRank;
      const leftSev = Number.isInteger(left.severity) ? left.severity : 99;
      const rightSev = Number.isInteger(right.severity) ? right.severity : 99;
      return leftSev - rightSev;
    });
    return substantiveFailures[0];
  }
  // A fresh completed clean/advisory verdict from a fallback reviewer unblocks
  // a stalled/crashed running marker or an expired receipt from another
  // provider on the same head.
  const successes = onHead.filter(item => item.state === 'success');
  if (successes.length) {
    const advisory = successes
      .filter(item => item.reason === 'review_advisory')
      .sort((left, right) => (Number.isInteger(left.severity) ? left.severity : 99)
        - (Number.isInteger(right.severity) ? right.severity : 99));
    return advisory[0] || successes[0];
  }
  const expired = onHead.find(item => item.reason === 'review_expired');
  if (expired) return expired;
  return onHead[0];
}

function unresolvedReviewerThreads(snapshot, policy) {
  const chain = reviewerChain(policy);
  return (snapshot.threads || [])
    .filter(thread => thread.isResolved !== true && chain.some(reviewer => matchesThreadAuthor(thread.author, reviewer)))
    .map(thread => thread.id)
    .sort();
}

const DEPENDABOT_ZERO_MINOR_RE = /from v?0\.(\d+)\S* to v?0\.(\d+)/gi;
const DEPENDABOT_VERSION_TRANSITION_RE = /from v?\d+(?:\.\d+)*\S* to v?\d+(?:\.\d+)*\S*/i;

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function lineMentionsDependency(line, name) {
  const escaped = escapeRegex(name);
  const re = new RegExp(`(?<![A-Za-z0-9_./@-])${escaped}(?![A-Za-z0-9_./@-])`, 'i');
  return re.test(line);
}

function parseDependabotEntries(block) {
  const entries = [];
  const lines = block.split(/\r?\n/);
  let current = null;
  for (const line of lines) {
    const depMatch = /^\s*-\s+dependency-name:\s*["']?([^\s"']+)["']?\s*$/i.exec(line);
    if (depMatch) {
      current = { name: depMatch[1].trim(), kind: null };
      entries.push(current);
      continue;
    }
    const typeMatch = /^\s*update-type:\s*version-update:semver-(patch|minor|major)\s*$/i.exec(line);
    if (typeMatch) {
      if (!current || current.kind !== null) {
        current = { name: '', kind: typeMatch[1].toLowerCase() };
        entries.push(current);
      } else {
        current.kind = typeMatch[1].toLowerCase();
      }
    }
  }
  return entries;
}

function dependabotUpdateType(commits) {
  if (!Array.isArray(commits) || commits.length !== 1) return 'unknown';
  const msg = String(commits[0]?.commit?.message || '');
  const splitIdx = msg.indexOf('updated-dependencies:');
  if (splitIdx < 0) return 'unknown';
  const block = msg.slice(splitIdx + 'updated-dependencies:'.length);
  const entries = parseDependabotEntries(block);
  if (!entries.length || entries.some(entry => entry.kind === null)) return 'unknown';
  const found = entries.map(entry => entry.kind);
  if (found.includes('major')) return 'major';
  if (found.includes('minor')) {
    for (const m of msg.matchAll(DEPENDABOT_ZERO_MINOR_RE)) {
      if (m[1] !== m[2]) return 'major';
    }
    // For grouped minor updates, require every semver-minor dependency to have its own
    // exact-name `from X to Y` version transition so an unprinted 0.x breaking minor bump
    // cannot slip past the 0.x guard even when sibling deps print transitions.
    if (entries.length > 1) {
      const msgLines = msg.split(/\r?\n/);
      for (const entry of entries) {
        if (entry.kind !== 'minor') continue;
        if (!entry.name) return 'unknown';
        const covered = msgLines.some(
          line => lineMentionsDependency(line, entry.name) && DEPENDABOT_VERSION_TRANSITION_RE.test(line),
        );
        if (!covered) return 'unknown';
      }
    }
    return 'minor';
  }
  return 'patch';
}

// Dependency manifests and lockfiles that Dependabot updates without executable code.
const DEPENDABOT_MANIFEST_FILE_RE = /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|npm-shrinkwrap\.json|pyproject\.toml|uv\.lock|poetry\.lock|Pipfile(?:\.lock)?|requirements(?:[-_.A-Za-z0-9]+)?\.txt|setup\.cfg|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|Gemfile(?:\.lock)?|Package\.swift|Package\.resolved|Podfile(?:\.lock)?|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|gradle\.lockfile|libs\.versions\.toml|pom\.xml|composer\.json|composer\.lock|pubspec\.yaml|pubspec\.lock|mix\.exs|mix\.lock|Directory\.Packages\.props|packages\.lock\.json|\.terraform\.lock\.hcl)$/i;

function isDependencyManifestFile(filePath) {
  const clean = String(filePath || '').trim().replace(/^\.\//, '');
  if (!clean) return false;
  return DEPENDABOT_MANIFEST_FILE_RE.test(clean);
}

function isMergeCommit(commit) {
  return Array.isArray(commit?.parents) && commit.parents.length > 1;
}

function isVerifiedDependabotCommit(commit) {
  return !isMergeCommit(commit)
    && commit?.author?.login === DEPENDABOT
    && commit?.committer?.login === 'web-flow'
    && commit?.commit?.verification?.verified === true;
}

function isVerifiedDependabotBaseMerge(commit, ownerLogin, baseRef, baseSha, verifiedMergesBySha, prCommitShas) {
  if (commit?.committer?.login !== 'web-flow') return false;
  if (commit?.commit?.verification?.verified !== true) return false;
  if (!isSha(commit?.sha) || !isSha(baseSha)) return false;
  if (!Array.isArray(commit?.parents) || commit.parents.length !== 2) return false;
  const [p0, p1] = commit.parents.map(p => p?.sha);
  if (!isSha(p0) || !isSha(p1)) return false;
  if (!prCommitShas || !prCommitShas.has(p0)) return false;
  const author = String(commit?.author?.login || '');
  const allowedAuthor = author === DEPENDABOT
    || author.endsWith('[bot]')
    || (ownerLogin && normalizeLogin(author) === normalizeLogin(ownerLogin));
  if (!allowedAuthor) return false;
  const firstLine = String(commit?.commit?.message || '').split(/\r?\n/)[0] || '';
  const msgOk = baseRef
    ? (firstLine.startsWith(`Merge branch '${baseRef}' into `) || firstLine === `Merge branch '${baseRef}'`)
    : /^Merge branch '[^']+'(?: into .+)?$/.test(firstLine);
  if (!msgOk) return false;
  // Cryptographic merge-source check: second parent must be pr.base.sha itself
  // or backed by verified base-ancestry evidence collected by runner.cjs.
  if (p1 === baseSha) return true;
  const proof = verifiedMergesBySha?.get(commit.sha);
  return Boolean(
    proof
    && proof.base_ancestor === true
    && proof.base_sha === baseSha
    && Array.isArray(proof.parents)
    && proof.parents.length === 2
    && proof.parents[0] === p0
    && proof.parents[1] === p1,
  );
}

function dependabotEvidence(snapshot, policy) {
  const result = { detected: false, update_type: null, action_files: [], managed_files: [],
    template_exempt: false, manifest_template_exempt: false };
  if (snapshot.pr.user?.login !== DEPENDABOT) return result;
  const commits = snapshot.commits || [];
  // The commits API truncates at 250 entries; an incomplete history cannot prove
  // who wrote every commit in the head.
  if (!commits.length || commits.length >= 250) return result;
  const policyFile = snapshot.dependabotPolicy;
  const actionFiles = Array.isArray(policyFile?.action_files)
    ? policyFile.action_files.filter(path => typeof path === 'string').sort()
    : [];
  // `files` is the repository's own declaration of the manifests Dependabot may
  // update, so a verified update confined to them is routine maintenance.
  const managedFiles = Array.isArray(policyFile?.files)
    ? policyFile.files.filter(path => typeof path === 'string').sort()
    : [];
  const files = Array.isArray(snapshot.files) ? snapshot.files : [];
  const filesComplete = files.length > 0
    && (snapshot.pr.changed_files == null || files.length === snapshot.pr.changed_files);
  const manifestsOnly = filesComplete && files.every(file => {
    if (!file || typeof file.filename !== 'string' || !file.filename) return false;
    if (!isDependencyManifestFile(file.filename)) return false;
    if (file.previous_filename && !isDependencyManifestFile(file.previous_filename)) return false;
    return true;
  });
  const verified = commits.every(isVerifiedDependabotCommit);
  const hasDependabotCommit = commits.some(isVerifiedDependabotCommit);
  const baseSha = snapshot.pr.base?.sha;
  const prCommitShas = new Set(commits.map(c => c?.sha).filter(isSha));
  const verifiedMergesBySha = new Map(
    (Array.isArray(snapshot.dependabotBaseMerges) ? snapshot.dependabotBaseMerges : [])
      .filter(entry => entry && isSha(entry.sha))
      .map(entry => [entry.sha, entry]),
  );
  const verifiedOrBaseMerge = hasDependabotCommit && commits.every(commit => (
    isMergeCommit(commit)
      ? isVerifiedDependabotBaseMerge(
        commit, policy.owner?.login, snapshot.pr.base?.ref, baseSha, verifiedMergesBySha, prCommitShas,
      )
      : isVerifiedDependabotCommit(commit)
  ));
  const manifestTemplateExempt = verifiedOrBaseMerge && manifestsOnly;
  const policyTemplateExempt = verified && verifiedOrBaseMerge && manifestsOnly && policy.dependabot_template_exemption === true;
  if (!verified) {
    return { ...result, action_files: actionFiles, managed_files: managedFiles,
      template_exempt: false, manifest_template_exempt: manifestTemplateExempt };
  }
  return { detected: true, update_type: dependabotUpdateType(commits),
    action_files: actionFiles, managed_files: managedFiles,
    template_exempt: policyTemplateExempt, manifest_template_exempt: manifestTemplateExempt };
}

const filesFingerprint = files => carryForward.filesFingerprint(files, { isSha, digest });

function labelEvidence(snapshot, policy) {
  const events = (snapshot.timeline || []).filter(event => event.event === 'labeled' || event.event === 'unlabeled');
  const present = new Set((snapshot.pr.labels || []).map(label => label.name));
  const records = {};
  for (const name of CLEARING_LABELS) {
    const latest = events.filter(event => event.label?.name === name)
      .sort((left, right) => right.id - left.id)[0];
    if (!latest || latest.event !== 'labeled' || !present.has(name)) continue;
    if (name === 'owner-approved' && latest.actor?.id !== policy.owner?.user_id) continue;
    if (!Number.isSafeInteger(latest.id) || latest.id < 1 || !Number.isSafeInteger(latest.actor?.id)) continue;
    const expected = `${name} for PR ${snapshot.pr.number} at event ${latest.id} on this head`;
    const bound = (snapshot.statuses || []).some(status => status.context === 'clearing-label'
      && status.state === 'success' && status.description === expected);
    const carried = !bound && name === 'owner-approved'
      && carryForward.ownerApprovalCarriedForward(snapshot, latest, expected, { isSha, digest });
    if (!bound && !carried) continue;
    records[name] = { event_id: latest.id, actor_id: latest.actor.id, actor_login: latest.actor.login ?? null,
      ...(carried ? { carried_from: snapshot.carriedOwnerApproval.approved_sha } : {}) };
  }
  const applied = records['owner-approved'] ? 'owner' : records['agent-approved'] ? 'agent' : null;
  return { applied, records, present: [...present].filter(name => CLEARING_LABELS.includes(name)).sort() };
}

function templateVerdict(snapshot, policy, dependabot) {
  if (dependabot?.manifest_template_exempt === true
    || (dependabot?.detected && dependabot?.template_exempt === true && policy.dependabot_template_exemption === true)) {
    return { ok: true, exempt: true, state: 'success', description: 'Automated dependency update: template not required' };
  }
  const ok = completeTemplate(snapshot.pr.body);
  return { ok, exempt: false, state: ok ? 'success' : 'failure',
    description: ok ? 'PR template sections complete' : 'Fill in AI, changes and verification sections' };
}

const GATE_TEXT = {
  clearing_label_required: 'needs owner-approved or agent-approved',
  pr_template_incomplete: 'PR template incomplete',
  ai_review_pending: 'waiting for reviewer',
};

function evaluate(snapshot, policy, policySha, now = Math.floor(Date.now() / 1000)) {
  validatePolicy(policy);
  assert(typeof policySha === 'string' && /^[a-f0-9]{64}$/.test(policySha), 'Unknown policy digest');
  assert(snapshot && snapshot.complete === true, 'Incomplete snapshot');
  const pr = snapshot.pr;
  assert(pr && pr.state === 'open', 'Only open pull requests are evaluated');
  assert(Number.isSafeInteger(pr.number) && pr.number > 0, 'Unknown pull request number');
  assert(Array.isArray(snapshot.commits) && snapshot.commits.length === pr.commits
    && snapshot.commits.length > 0 && snapshot.commits.length < 250, 'Incomplete commit list');
  for (const field of ['comments', 'threads', 'timeline', 'statuses']) {
    assert(Array.isArray(snapshot[field]), `Incomplete ${field}`);
  }
  const dependabot = dependabotEvidence(snapshot, policy);
  const risk = classify(snapshot.files, pr.changed_files, policy, { dependabot });
  const expected = binding(snapshot, policySha);
  const template = templateVerdict(snapshot, policy, dependabot);
  const labels = labelEvidence(snapshot, policy);
  const threads = unresolvedReviewerThreads(snapshot, policy);
  const required = policy.ai_review === 'required';
  const ownerEventId = labels.applied === 'owner' ? labels.records['owner-approved']?.event_id : null;
  const ownerEvent = ownerEventId && snapshot.timeline.find(event => event.id === ownerEventId);
  const reviewPolicy = { ...policy, blocking_severity: effectiveBlockingSeverity(policy, risk.tier),
    owner_accepted_at: ownerEvent ? Date.parse(ownerEvent.created_at) : null };
  let review = reviewerEvidence(snapshot, reviewPolicy, now);
  // Keep missing evidence visible to nudge. Only the merge verdict passes it.
  if (!required && review.state !== 'success') {
    review = { ...review, state: 'success', reason: 'review_no_receipt' };
  }
  if (required && dependabot.detected
    && (dependabot.update_type === 'patch' || dependabot.update_type === 'minor')
    && risk.tier !== 'R2'
    && review.state !== 'failure') {
    review = { ...review, state: 'success', reason: 'review_dependabot_exempt' };
  }
  const blockThreads = required && policy.block_unresolved_threads !== false;
  if (threads.length && blockThreads && review.state !== 'failure') {
    review = { ...review, state: 'failure', reason: 'review_threads' };
  }
  const blocking = blockThreads ? threads.map(id => `thread:${id}`) : [];
  if (review.reason === 'review_findings') blocking.push('marker:unresolved_findings');
  const hasScopedOwnerPaths = Array.isArray(policy.owner_approval_paths);
  const needsOwnerOnly = risk.tier === 'R2'
    && policy.require_owner_approval_on_r2 === true
    && (!hasScopedOwnerPaths || risk.ownerRedline);
  const needsClearingLabel = risk.tier === 'R2' && (needsOwnerOnly || policy.require_clearing_label_on_r2 !== false);
  const tierOK = !needsClearingLabel || (needsOwnerOnly ? labels.applied === 'owner' : labels.applied !== null);
  const allowed = review.state === 'success' && tierOK && template.ok;
  let reason;
  if (review.state === 'failure') reason = review.reason;
  else if (!tierOK) reason = 'clearing_label_required';
  else if (!template.ok) reason = 'pr_template_incomplete';
  else if (review.state === 'pending') reason = 'ai_review_pending';
  else reason = review.reason;
  const gateState = !tierOK ? 'failure'
    : review.state === 'pending' ? 'pending'
      : allowed ? 'success' : 'failure';
  // Two labels, two claims: the gate names which one cleared the high-risk path
  // so an agent-cleared merge is visible instead of passing as a human review.
  const cleared = labels.applied === 'owner' ? 'cleared by owner-approved'
    : labels.applied === 'agent' ? 'cleared by agent-approved, NOT confirmed by the owner' : null;
  const ownerRequiredText = risk.volumeEscalated
    ? 'diff volume exceeded; needs owner-approved'
    : 'needs owner-approved';
  const gateReasonText = reason === 'clearing_label_required' && needsOwnerOnly
    ? ownerRequiredText
    : reason === 'clearing_label_required' && risk.volumeEscalated
      ? 'diff volume exceeded; needs owner-approved or agent-approved'
      : (GATE_TEXT[reason] || REVIEW_TEXT[reason] || reason);
  const level = review.severity == null ? 'unknown' : `P${review.severity}`;
  const description = required ? REVIEW_TEXT[review.reason]
    : review.reason === 'review_no_receipt' ? 'no receipt (advisory)'
      : review.count ? `${review.count} finding(s), highest ${level} (advisory)` : '0 findings (advisory)';
  const advisory = !required ? description : review.reason === 'review_advisory'
    ? `advisory findings (${level})`
    : null;
  const verified = [cleared, advisory].filter(Boolean).join('; ') || 'review verified';
  const gateDescription = gateState === 'success'
    ? `${risk.tier}: ${verified}`
    : gateState === 'pending' ? `${risk.tier}: waiting for reviewer`
      : `${risk.tier}: ${gateReasonText}`;
  const evidenceSha = digest({
    binding: expected,
    tier: risk.tier,
    mode: policy.mode,
    review: { format: review.format, comment_id: review.comment_id, commit_sha: review.commit_sha,
      coverage: review.coverage, unresolved: review.unresolved, severity: review.severity,
      ...(required ? {} : { count: review.count ?? null }),
      state: review.state, reason: review.reason },
    threads: (snapshot.threads || []).map(stableThread),
    labels: { applied: labels.applied, records: labels.records },
    template: { ok: template.ok, exempt: template.exempt },
    dependabot,
    commits: (snapshot.commits || []).map(commit => ({ author: commit.author?.login ?? null,
      committer: commit.committer?.login ?? null, verified: commit.commit?.verification?.verified === true })),
  });
  return {
    policy_version: SCHEMA,
    mode: policy.mode,
    tier: risk.tier,
    rules: risk.rules,
    binding: expected,
    review: { ...review, description },
    template,
    labels,
    dependabot,
    blocking_findings: blocking,
    allowed,
    reason,
    evidence_sha256: evidenceSha,
    statuses: [
      { context: 'pr-template', state: template.state, description: template.description },
      { context: 'ai-review', state: review.state, description },
      { context: 'risk-gate', state: gateState, description: gateDescription },
    ],
  };
}

// --------------------------------------------------------------- base drift ---

// Only changes to executable private gate code invalidate unrelated open PRs;
// policy.json and prose/doc updates are evaluated live from policyCommit.
const BASE_REVIEW_DEPENDENCY_RE = /^governance\/merge_gate\.py$/i;
const BASE_BUILD_MANIFEST_RE = /(?:^|\/)(?:package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|npm-shrinkwrap\.json|pyproject\.toml|uv\.lock|poetry\.lock|Pipfile(?:\.lock)?|requirements(?:-[A-Za-z0-9_.-]+)?\.txt|Cargo\.toml|Cargo\.lock|go\.mod|go\.sum|Gemfile(?:\.lock)?|Package\.swift|Package\.resolved|Podfile(?:\.lock)?|build\.gradle(?:\.kts)?|settings\.gradle(?:\.kts)?|libs\.versions\.toml|pom\.xml|tsconfig(?:\.[A-Za-z0-9_.-]+)?\.json)$/i;
const BASE_NON_CODE_PATH_RE = /^(?:\.github\/workflows\/|docs\/)|(?:\.(?:md|txt|rst))$/i;

function normalizedPaths(files) {
  const out = [];
  for (const f of Array.isArray(files) ? files : []) {
    for (const raw of [f?.filename, f?.previous_filename]) {
      const clean = String(raw || '').trim().replace(/^\.\//, '');
      if (clean) out.push(clean);
    }
  }
  return out;
}

function matchesPrefixEntry(filePath, prefix) {
  const clean = String(prefix || '').trim().replace(/^\.\//, '');
  if (!clean) return false;
  return clean.endsWith('/') ? filePath.startsWith(clean) : filePath === clean || filePath.startsWith(`${clean}/`);
}

// Fail-closed check: returns true when commits added on base since pr.base.sha
// overlap the PR's exact files, build manifests, explicit shared_module_paths,
// or executable gate code. Sibling files in the same directory and policy/docs
// updates return false to prevent cascading redundant reviews.
function isBaseDriftRelevant({ baseCompare, prFiles, policy } = {}) {
  if (!baseCompare || typeof baseCompare !== 'object') return true;
  if (String(baseCompare.status || '').trim().toLowerCase() !== 'ahead') return true;
  if (!Array.isArray(baseCompare.files) || baseCompare.files.length === 0 || baseCompare.files.length >= 300) return true;
  if (!Array.isArray(prFiles) || prFiles.length === 0) return true;

  const basePaths = normalizedPaths(baseCompare.files);
  const prPaths = normalizedPaths(prFiles);
  if (!basePaths.length || !prPaths.length) return true;

  const prPathSet = new Set(prPaths);
  for (const p of basePaths) {
    if (prPathSet.has(p)) return true;
    if (BASE_REVIEW_DEPENDENCY_RE.test(p)) return true;
  }

  const prCodePaths = prPaths.filter(p => !BASE_NON_CODE_PATH_RE.test(p));
  if (prCodePaths.length > 0) {
    const sharedPrefixes = Array.isArray(policy?.shared_module_paths) ? policy.shared_module_paths : [];
    for (const p of basePaths) {
      if (BASE_BUILD_MANIFEST_RE.test(p)) return true;
      if (sharedPrefixes.some(prefix => matchesPrefixEntry(p, prefix))) return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------- template ---

function completeTemplate(body) {
  // Whitespace prevents joining delimiters; an unterminated comment hides the rest.
  const text = (body || '').replace(/<!--[\s\S]*?(?:-->|$)/g, ' ');
  const sections = [...text.matchAll(/^#{1,6}\s+(.+)\r?\n([\s\S]*?)(?=^#{1,6}\s|$(?![\s\S]))/gm)];
  const used = new Set();
  const present = pattern => {
    const index = sections.findIndex(([, heading, content], position) => !used.has(position) && pattern.test(heading)
      && content.replace(/```[\s\S]*?```/g, '').replace(/[-*]\s*\[[ x]\]/g, '').trim().length > 3
      && !/^\s*(?:TODO|TBD|N\/A|placeholder|\.\.\.|…|Describe the change.*|Which AI tool.*|List the checks.*)\s*$/i.test(content));
    if (index < 0) return false;
    used.add(index);
    return true;
  };
  return present(/\bAI\b|模型|人工智能/i)
    && present(/what changed|summary|problem|changes|变更|改动|做了什么/i)
    && present(/how verified|verif|validat|test(?:ing| plan)?|验证|测试/i);
}

module.exports = {
  effectiveBlockingSeverity,
  SCHEMA, MODES, CLEARING_LABELS, MARKER_NAMES, REVIEW_TEXT, REVIEWER_CONFIG_CODE, REVIEWER_CONFIG_HINT,
  sha256Hex, canonical, digest, isSha,
  validatePolicy, reviewerChain, validateReviewer, reviewersFromEnv, reviewerFromEnv, resolveReviewerPolicy,
  pathTier, completePatch, classify, completeTemplate, binding,
  stableComment, stableThread, matchesReviewer, matchesAnyReviewer, matchesThreadAuthor, normalizeLogin, markerPayloads,
  reviewerEvidence, dependabotEvidence, isDependencyManifestFile, isMergeCommit, isVerifiedDependabotCommit, labelEvidence, filesFingerprint, templateVerdict, evaluate,
  isBaseDriftRelevant, unprivilegedWorkflow,
};

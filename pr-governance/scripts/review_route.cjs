'use strict';

// Claude is the only subscription reviewer. CLAUDE_REVIEW_ENABLED turns it on
// and defaults to off. CODEX_REVIEW_ENABLED is ignored: Codex is no longer
// routed. When Claude is off, or it has reported a quota failure, the review is
// the DeepSeek API. Cursor and Bugbot are not part of this route.

const ON = new Set(['1', 'true', 'yes', 'on']);
const OFF = new Set(['0', 'false', 'no', 'off']);
const AUTO = new Set(['auto']);
const MENTION = {
  claude: '@claude review',
};

function flagEnabled(value, fallback) {
  if (value == null) return fallback;
  const text = String(value).trim().toLowerCase();
  if (!text) return fallback;
  if (ON.has(text)) return true;
  if (OFF.has(text)) return false;
  if (AUTO.has(text)) return 'auto';
  throw new Error(`Invalid review subscription flag: ${value}`);
}

function flagsFromEnv(env) {
  const claude = flagEnabled(env.CLAUDE_REVIEW_ENABLED, false);
  return {
    claudeMode: claude,
    claudeEnabled: claude === 'auto' ? true : claude,
  };
}

function selectReviewRoute({ claudeEnabled, quotaProviders = [] }) {
  const blocked = new Set(quotaProviders);
  const providers = [];
  if (claudeEnabled && !blocked.has('claude')) providers.push('claude');
  if (!providers.length) {
    return { kind: 'deepseek', providers: ['deepseek'], mentions: [] };
  }
  return {
    kind: 'subscription',
    providers,
    mentions: providers.map(name => MENTION[name]),
  };
}

module.exports = { flagEnabled, flagsFromEnv, selectReviewRoute };

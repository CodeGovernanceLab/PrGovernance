'use strict';

// Deterministic path-rule validation/matching and PR template validation helpers.

function matchesSegment(segment, pattern) {
  if (!pattern.includes('*')) return segment === pattern;
  const parts = pattern.split('*');
  let pos = 0;
  if (parts[0] && !segment.startsWith(parts[0])) return false;
  pos = parts[0].length;
  const last = parts[parts.length - 1];
  if (last && !segment.endsWith(last)) return false;
  const limit = segment.length - last.length;
  if (pos > limit) return false;
  for (let i = 1; i < parts.length - 1; i++) {
    if (!parts[i]) continue;
    const found = segment.indexOf(parts[i], pos);
    if (found < 0 || found + parts[i].length > limit) return false;
    pos = found + parts[i].length;
  }
  return true;
}

// Supports exact paths, trailing-slash directory prefixes, single-segment `*`,
// and multi-segment `**` glob segments without regex ReDoS risk.
function matchesPath(path, rule) {
  if (!rule.includes('*')) return rule.endsWith('/') ? path.startsWith(rule) : path === rule;
  const normalizedRule = rule.endsWith('/') ? `${rule}**` : rule;
  const trailingGlobstar = normalizedRule === '**' || normalizedRule.endsWith('/**');
  const pSegs = path.split('/');
  const rSegs = normalizedRule.split('/');
  const memo = new Map();
  const match = (pi, ri) => {
    const key = `${pi}:${ri}`;
    if (memo.has(key)) return memo.get(key);
    let ok = false;
    if (ri === rSegs.length) {
      ok = pi === pSegs.length;
    } else if (rSegs[ri] === '**') {
      const isFinal = ri === rSegs.length - 1;
      ok = isFinal && trailingGlobstar
        ? pi < pSegs.length
        : (match(pi, ri + 1) || (pi < pSegs.length && match(pi + 1, ri)));
    } else if (pi < pSegs.length && matchesSegment(pSegs[pi], rSegs[ri])) {
      ok = match(pi + 1, ri + 1);
    }
    memo.set(key, ok);
    return ok;
  };
  return match(0, 0);
}

function isValidPathRule(rule) {
  return typeof rule === 'string' && rule.length > 0 && !rule.startsWith('/') && !rule.includes('\\')
    && !/[?\[\]]/.test(rule)
    && !rule.replace(/\/$/, '').split('/').some(part => part === '..' || part === '.' || part === ''
      || (part.includes('**') && part !== '**'));
}

const AI_NO_ASSISTANCE_RE = /^\s*(?:none|no|no\s+ai(?:\s+(?:used|assistance))?|n\/a|human(?:-only|\s+only)?|manual|无|没有|未用|未使用(?:\s*ai)?)[.。!！]*\s*$/i;
const PLACEHOLDER_RE = /^\s*(?:TODO|TBD|N\/A|placeholder|\.\.\.|…|Describe the change.*|Which AI tool.*|List the checks.*)\s*$/i;

function completeTemplate(body) {
  // Whitespace prevents joining delimiters; an unterminated comment hides the rest.
  const text = (body || '').replace(/<!--[\s\S]*?(?:-->|$)/g, ' ');
  const sections = [...text.matchAll(/^#{1,6}\s+(.+)\r?\n([\s\S]*?)(?=^#{1,6}\s|$(?![\s\S]))/gm)];
  const used = new Set();
  const present = (pattern, { allowNoAi = false } = {}) => {
    const index = sections.findIndex(([, heading, content], position) => {
      if (used.has(position) || !pattern.test(heading)) return false;
      const cleaned = content.replace(/```[\s\S]*?```/g, '').replace(/[-*]\s*\[[ x]\]/g, '').trim();
      if (allowNoAi && AI_NO_ASSISTANCE_RE.test(cleaned)) return true;
      return cleaned.length > 3 && !PLACEHOLDER_RE.test(content);
    });
    if (index < 0) return false;
    used.add(index);
    return true;
  };
  return present(/\bAI\b|模型|人工智能/i, { allowNoAi: true })
    && present(/what changed|summary|problem|changes|变更|改动|做了什么/i)
    && present(/how verified|verif|validat|test(?:ing| plan)?|验证|测试/i);
}

module.exports = { matchesPath, isValidPathRule, completeTemplate };

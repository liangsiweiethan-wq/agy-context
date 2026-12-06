export const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC\uFF70]+/gu;
const HAS_WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const OUTER_UNICODE_PUNCT_RE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;

function hasBalancedParenInner(str) {
  let depth = 0;
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === '(') depth += 1;
    else if (str[i] === ')') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function countChar(str, ch) {
  let count = 0;
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === ch) count += 1;
  }
  return count;
}

function stripOuterQuotesAndParens(rawToken) {
  let token = rawToken;
  let changed = true;

  while (changed && token.length > 0) {
    changed = false;

    for (const q of ['"', "'"]) {
      const qCount = countChar(token, q);
      if (token.length >= 2 && token.startsWith(q) && token.endsWith(q)) {
        token = token.slice(1, -1);
        changed = true;
      } else if (qCount % 2 === 1) {
        if (token.startsWith(q)) {
          token = token.slice(1);
          changed = true;
        } else if (token.endsWith(q)) {
          token = token.slice(0, -1);
          changed = true;
        }
      }
    }

    if (!token) break;

    const openCount = countChar(token, '(');
    const closeCount = countChar(token, ')');

    if (token.startsWith('(') && openCount > closeCount) {
      token = token.slice(1);
      changed = true;
    } else if (token.endsWith(')') && closeCount > openCount) {
      token = token.slice(0, -1);
      changed = true;
    } else if (
      token.length >= 2
      && token.startsWith('(')
      && token.endsWith(')')
      && hasBalancedParenInner(token.slice(1, -1))
    ) {
      token = token.slice(1, -1);
      changed = true;
    }
  }

  return token;
}

function extractNonCjkTerms(query) {
  const nonCjkText = query.replace(CJK_RUN_RE, ' ');
  const rawTokens = nonCjkText.split(/\s+/);
  const terms = [];
  const seen = new Set();

  for (const raw of rawTokens) {
    if (!raw) continue;
    const cleaned = stripOuterQuotesAndParens(raw).trim();
    if (!cleaned || !HAS_WORD_CHAR_RE.test(cleaned)) continue;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      terms.push(cleaned);
    }
  }

  return terms;
}

function toBigrams(chars) {
  if (chars.length === 1) return [chars[0]];
  const out = [];
  for (let i = 0; i < chars.length - 1; i += 1) {
    out.push(chars[i] + chars[i + 1]);
  }
  return out;
}

/**
 * Pad CJK script runs with spaces so mixed no-space CJK+ASCII tokens separate cleanly in FTS5 unicode61.
 */
export function segmentCjkForFts(text) {
  return String(text ?? '').replace(CJK_RUN_RE, ' $& ');
}

/**
 * Extract overlapping CJK character 2-grams (and 1-char singletons) joined by spaces.
 */
export function extractCjkBigrams(text) {
  if (typeof text !== 'string' || !text) return '';
  const runs = text.match(CJK_RUN_RE);
  if (!runs) return '';

  const tokens = [];
  for (const run of runs) {
    const chars = Array.from(run);
    if (chars.length === 1) {
      tokens.push(chars[0]);
    } else if (chars.length >= 2) {
      for (let i = 0; i < chars.length - 1; i += 1) {
        tokens.push(chars[i] + chars[i + 1]);
      }
    }
  }
  return tokens.join(' ');
}

/**
 * Parse a user search query into safe FTS5 MATCH clauses, single CJK chars, CJK runs >= 3, and non-CJK terms.
 */
export function tokenizeSearchQuery(query) {
  if (typeof query !== 'string') {
    return {
      ftsMatch: null,
      singleCjkChars: [],
      cjkRuns: [],
      terms: [],
      isEmpty: true,
    };
  }

  const sanitized = query.replace(/\0/g, ' ');
  if (!sanitized.trim()) {
    return {
      ftsMatch: null,
      singleCjkChars: [],
      cjkRuns: [],
      terms: [],
      isEmpty: true,
    };
  }

  const clauses = [];
  const clauseSet = new Set();
  const singleCjkChars = [];
  const singleSet = new Set();
  const cjkRuns = [];
  const runSet = new Set();

  const cjkMatches = sanitized.match(CJK_RUN_RE) ?? [];
  for (const run of cjkMatches) {
    const chars = Array.from(run);
    if (chars.length === 1) {
      if (!singleSet.has(chars[0])) {
        singleSet.add(chars[0]);
        singleCjkChars.push(chars[0]);
      }
    } else if (chars.length >= 2) {
      const phrase = toBigrams(chars).join(' ');
      const clause = `cjk_bigrams:"${phrase}"`;
      if (!clauseSet.has(clause)) {
        clauseSet.add(clause);
        clauses.push(clause);
      }
      if (chars.length >= 3 && !runSet.has(run)) {
        runSet.add(run);
        cjkRuns.push(run);
      }
    }
  }

  const terms = extractNonCjkTerms(sanitized);
  for (const term of terms) {
    const escaped = term.replace(/"/g, '""');
    const clause = `raw_text:"${escaped}"`;
    if (!clauseSet.has(clause)) {
      clauseSet.add(clause);
      clauses.push(clause);
    }
  }

  const ftsMatch = clauses.length > 0 ? clauses.join(' AND ') : null;
  const isEmpty = clauses.length === 0 && singleCjkChars.length === 0;

  return {
    ftsMatch,
    singleCjkChars,
    cjkRuns,
    terms,
    isEmpty,
  };
}

/**
 * Extract lowercased non-CJK terms (stripped of outer Unicode punctuation) and CJK runs >= 1 char.
 */
export function extractHighlightTerms(query) {
  if (typeof query !== 'string') return [];
  const sanitized = query.replace(/\0/g, ' ');
  if (!sanitized.trim()) return [];

  const result = [];
  const seen = new Set();

  for (const term of extractNonCjkTerms(sanitized)) {
    const stripped = term.replace(OUTER_UNICODE_PUNCT_RE, '').trim();
    if (!stripped) continue;
    const lower = stripped.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      result.push(lower);
    }
  }

  const cjkMatches = sanitized.match(CJK_RUN_RE) ?? [];
  for (const run of cjkMatches) {
    if (!seen.has(run)) {
      seen.add(run);
      result.push(run);
    }
  }

  return result;
}

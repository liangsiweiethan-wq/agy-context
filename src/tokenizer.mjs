import {
  expandTermSynonyms,
  MAX_EXPANDED_CLAUSES,
  MAX_SYNONYMS_PER_TERM,
} from './synonyms.mjs';

export const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC\uFF70]+/gu;
const HAS_CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC\uFF70]/u;
const HAS_WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const OUTER_UNICODE_PUNCT_RE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const MAX_QUERY_BRANCHES = 8;
const RELAX_STOPWORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'in', 'on', 'for', 'is', 'are', 'be', 'and', 'or', 'by', 'at', 'as', 'it',
  '的', '了', '在', '是', '和',
]);
const MAX_SAFE_REGEX_LEN = 200;
const MAX_REGEX_QUANT_MIN = 50;
const MAX_REGEX_QUANT_MAX = 100;
const MAX_REGEX_VAR_QUANTS = 8;
const MAX_REGEX_UNBOUNDED_QUANTS = 4;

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

function buildCjkFtsClause(run) {
  const chars = Array.from(run);
  if (chars.length < 2) return null;
  const phrase = toBigrams(chars).join(' ');
  return `cjk_bigrams:"${phrase}"`;
}

function buildLatinFtsClause(term) {
  const escaped = term.replace(/"/g, '""');
  return `raw_text:"${escaped}"`;
}

function termToFtsClause(term) {
  if (HAS_CJK_CHAR_RE.test(term)) {
    return buildCjkFtsClause(term);
  }
  return buildLatinFtsClause(term);
}

function extractOrderedUnits(rawText) {
  const sanitized = String(rawText ?? '').replace(/\0/g, ' ');
  const units = [];
  const seen = new Set();

  const pushSpanTerms = (span) => {
    if (!span) return;
    for (const term of extractNonCjkTerms(span)) {
      const key = `term:${term.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        units.push({ kind: 'term', value: term });
      }
    }
  };

  let lastIdx = 0;
  for (const match of sanitized.matchAll(CJK_RUN_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIdx) {
      pushSpanTerms(sanitized.slice(lastIdx, idx));
    }
    const run = match[0];
    const chars = Array.from(run);
    if (chars.length === 1) {
      const key = `cjk1:${run}`;
      if (!seen.has(key)) {
        seen.add(key);
        units.push({ kind: 'singleCjk', value: run });
      }
    } else if (chars.length >= 2) {
      const key = `cjk:${run}`;
      if (!seen.has(key)) {
        seen.add(key);
        units.push({ kind: 'cjkRun', value: run });
      }
    }
    lastIdx = idx + run.length;
  }

  if (lastIdx < sanitized.length) {
    pushSpanTerms(sanitized.slice(lastIdx));
  }

  return units;
}

function isEscapedAt(str, idx) {
  let backslashes = 0;
  for (let j = idx - 1; j >= 0 && str[j] === '\\'; j -= 1) {
    backslashes += 1;
  }
  return backslashes % 2 === 1;
}

function findBalancedQuoteSpans(sanitized) {
  const quotePositions = [];
  for (let i = 0; i < sanitized.length; i += 1) {
    if (sanitized[i] === '"' && !isEscapedAt(sanitized, i)) {
      quotePositions.push(i);
    }
  }
  const spans = [];
  for (let i = 0; i + 1 < quotePositions.length; i += 2) {
    spans.push([quotePositions[i], quotePositions[i + 1]]);
  }
  return spans;
}

function findStandaloneOrIndices(sanitized) {
  const quoteSpans = findBalancedQuoteSpans(sanitized);
  const candidates = [];
  let spanIdx = 0;

  for (let i = 0; i < sanitized.length; i += 1) {
    while (spanIdx < quoteSpans.length && i > quoteSpans[spanIdx][1]) {
      spanIdx += 1;
    }
    if (spanIdx < quoteSpans.length && i >= quoteSpans[spanIdx][0] && i <= quoteSpans[spanIdx][1]) {
      i = quoteSpans[spanIdx][1];
      continue;
    }

    if (
      sanitized[i] === 'O'
      && sanitized[i + 1] === 'R'
      && (i === 0 || /\s/.test(sanitized[i - 1]))
      && (i + 2 === sanitized.length || /\s/.test(sanitized[i + 2]))
    ) {
      candidates.push({ start: i, end: i + 2 });
      i += 1;
    }
  }

  return candidates;
}

function normalizeBranchDedupKey(branch) {
  const normFts = branch.ftsMatch
    ? branch.ftsMatch
      .split(' AND ')
      .map((clause) => clause.toLowerCase())
      .sort()
      .join(' AND ')
    : '';
  const normSingle = [...branch.singleCjkChars].sort().join('\0');
  const normRuns = [...branch.cjkRuns].sort().join('\0');
  return `${normFts}|${normSingle}|${normRuns}`;
}

function toPlanBranch(rawBranch) {
  const tok = tokenizeSearchQuery(rawBranch);
  return {
    rawBranch,
    ftsMatch: tok.ftsMatch,
    singleCjkChars: tok.singleCjkChars,
    cjkRuns: tok.cjkRuns,
    terms: tok.terms,
    isEmpty: tok.isEmpty,
    hasTokens: !tok.isEmpty,
  };
}

/**
 * Parse a search query into up to 8 deduplicated OR branches outside balanced double quotes.
 * Respects \" escapes and treats trailing unclosed quotes as literal so subsequent ORs still split.
 * If fewer than 2 segments are searchable, keeps 1 literal branch without splitting (e.g. 'NOT AND OR').
 */
export function parseSearchQueryPlan(query) {
  if (typeof query !== 'string') {
    return {
      originalQuery: '',
      isMultiBranch: false,
      branchesTruncated: false,
      branches: [],
    };
  }

  const sanitized = query.replace(/\0/g, ' ');
  const trimmed = sanitized.trim();
  if (!trimmed) {
    return {
      originalQuery: query,
      isMultiBranch: false,
      branchesTruncated: false,
      branches: [],
    };
  }

  const candidates = findStandaloneOrIndices(sanitized);
  if (candidates.length === 0) {
    return {
      originalQuery: query,
      isMultiBranch: false,
      branchesTruncated: false,
      branches: [toPlanBranch(trimmed)],
    };
  }

  const rawSegments = [];
  let segmentStart = 0;
  for (const { start, end } of candidates) {
    rawSegments.push(sanitized.slice(segmentStart, start).trim());
    segmentStart = end;
  }
  rawSegments.push(sanitized.slice(segmentStart).trim());

  const searchableBranches = [];
  for (const seg of rawSegments) {
    if (!seg) continue;
    const branch = toPlanBranch(seg);
    if (branch.hasTokens) {
      searchableBranches.push(branch);
    }
  }

  if (searchableBranches.length < 2) {
    return {
      originalQuery: query,
      isMultiBranch: false,
      branchesTruncated: false,
      branches: [toPlanBranch(trimmed)],
    };
  }

  const uniqueBranches = [];
  const seenKeys = new Set();
  for (const branch of searchableBranches) {
    const key = normalizeBranchDedupKey(branch);
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      uniqueBranches.push(branch);
    }
  }

  const branchesTruncated = uniqueBranches.length > MAX_QUERY_BRANCHES;
  const branches = branchesTruncated
    ? uniqueBranches.slice(0, MAX_QUERY_BRANCHES)
    : uniqueBranches;

  return {
    originalQuery: query,
    isMultiBranch: branches.length > 1,
    branchesTruncated,
    branches,
  };
}

function makeEmptyExpandedPlan() {
  return {
    canExpand: false,
    branchesTruncated: false,
    branches: [],
    expandedTerms: [],
    longCjkGroups: [],
    highlightTerms: [],
  };
}

function lookupUnitSynonyms(unit) {
  const direct = expandTermSynonyms(unit.value, MAX_SYNONYMS_PER_TERM);
  if (direct.length > 0 || unit.kind !== 'term') {
    return direct;
  }
  const stripped = unit.value.replace(OUTER_UNICODE_PUNCT_RE, '').trim();
  if (stripped && stripped !== unit.value) {
    return expandTermSynonyms(stripped, MAX_SYNONYMS_PER_TERM);
  }
  return [];
}

function toGroupMatchString(term) {
  if (HAS_CJK_CHAR_RE.test(term)) {
    return term;
  }
  const stripped = term.replace(OUTER_UNICODE_PUNCT_RE, '').trim();
  return (stripped || term).toLowerCase();
}

function dedupeTerms(items) {
  const out = [];
  const seenCjk = new Set();
  const seenLatin = new Set();

  for (const item of items) {
    if (HAS_CJK_CHAR_RE.test(item)) {
      if (!seenCjk.has(item)) {
        seenCjk.add(item);
        out.push(item);
      }
    } else {
      const lower = item.toLowerCase();
      if (!seenLatin.has(lower)) {
        seenLatin.add(lower);
        out.push(item);
      }
    }
  }

  return out;
}

/**
 * Expand eligible CJK (>=2 char) and non-CJK terms in a parsed query plan using bidirectional synonyms,
 * capping total FTS5 clauses at MAX_EXPANDED_CLAUSES (24) and recording longCjkGroups (>=3-char CJK safety).
 * Note: callers executing expanded branches should post-filter against branch.longCjkGroups rather than
 * requiring the unexpanded branch.cjkRuns literal, since synonyms may satisfy a >=3-char CJK group.
 */
export function buildExpandedQueryPlan(basePlan) {
  if (!basePlan || !Array.isArray(basePlan.branches) || basePlan.branches.length === 0) {
    return makeEmptyExpandedPlan();
  }

  const branchStates = [];
  let baseClauseCount = 0;

  for (const branch of basePlan.branches) {
    const units = extractOrderedUnits(branch.rawBranch);
    const ftsUnits = [];
    for (const unit of units) {
      if (unit.kind !== 'cjkRun' && unit.kind !== 'term') continue;
      const origClause = termToFtsClause(unit.value);
      if (!origClause) continue;

      const candidateAlts = [];
      for (const alt of lookupUnitSynonyms(unit)) {
        const altClause = termToFtsClause(alt);
        if (!altClause) continue;
        candidateAlts.push({ term: alt, clause: altClause });
      }

      ftsUnits.push({
        kind: unit.kind,
        value: unit.value,
        origClause,
        candidateAlts,
        seenClauses: new Set([origClause]),
        selectedAlts: [],
      });
      baseClauseCount += 1;
    }
    branchStates.push({ branch, units, ftsUnits });
  }

  if (baseClauseCount === 0 || baseClauseCount >= MAX_EXPANDED_CLAUSES) {
    return makeEmptyExpandedPlan();
  }

  const hasAnyCandidate = branchStates.some(
    (state) => state.ftsUnits.some((unit) => unit.candidateAlts.length > 0)
  );
  if (!hasAnyCandidate) {
    return makeEmptyExpandedPlan();
  }

  let remainingBudget = MAX_EXPANDED_CLAUSES - baseClauseCount;
  let totalAddedAlts = 0;

  for (let round = 0; round < MAX_SYNONYMS_PER_TERM && remainingBudget > 0; round += 1) {
    for (const state of branchStates) {
      if (remainingBudget <= 0) break;
      for (const unit of state.ftsUnits) {
        if (remainingBudget <= 0) break;
        if (round >= unit.candidateAlts.length) continue;
        const candidate = unit.candidateAlts[round];
        if (unit.seenClauses.has(candidate.clause)) continue;

        unit.seenClauses.add(candidate.clause);
        unit.selectedAlts.push(candidate);
        remainingBudget -= 1;
        totalAddedAlts += 1;
      }
    }
  }

  if (totalAddedAlts === 0) {
    return makeEmptyExpandedPlan();
  }

  const planOrigCjk = new Set();
  const planOrigLatin = new Set();
  for (const state of branchStates) {
    for (const unit of state.ftsUnits) {
      if (HAS_CJK_CHAR_RE.test(unit.value)) {
        planOrigCjk.add(unit.value);
      } else {
        planOrigLatin.add(toGroupMatchString(unit.value));
      }
    }
  }

  const allSelectedAlts = [];
  const allNewAlts = [];
  const allLongCjkGroups = [];
  const expandedBranches = [];

  for (const state of branchStates) {
    const { branch, ftsUnits } = state;
    const branchGroupClauses = [];
    const branchLongCjkGroups = [];
    const branchRawAlts = [];

    for (const unit of ftsUnits) {
      const clauses = [unit.origClause, ...unit.selectedAlts.map((a) => a.clause)];
      const groupFts = clauses.length > 1 ? `(${clauses.join(' OR ')})` : clauses[0];
      branchGroupClauses.push(groupFts);

      const groupTerms = [unit.value, ...unit.selectedAlts.map((a) => a.term)];
      const hasLongCjk = groupTerms.some(
        (t) => HAS_CJK_CHAR_RE.test(t) && Array.from(t).length >= 3
      );
      if (hasLongCjk) {
        const matchStrings = dedupeTerms(groupTerms.map(toGroupMatchString));
        branchLongCjkGroups.push(matchStrings);
        allLongCjkGroups.push(matchStrings);
      }

      for (const alt of unit.selectedAlts) {
        branchRawAlts.push(alt.term);
        allSelectedAlts.push(alt.term);
        if (HAS_CJK_CHAR_RE.test(alt.term)) {
          if (!planOrigCjk.has(alt.term)) {
            allNewAlts.push(alt.term);
          }
        } else if (!planOrigLatin.has(toGroupMatchString(alt.term))) {
          allNewAlts.push(alt.term);
        }
      }
    }

    const branchFtsMatch = branchGroupClauses.length > 0
      ? branchGroupClauses.join(' AND ')
      : null;

    const branchExpandedTerms = dedupeTerms(branchRawAlts);
    const branchHighlightTerms = dedupeTerms([
      ...extractHighlightTerms(branch.rawBranch),
      ...branchExpandedTerms.map(toGroupMatchString),
    ]);

    expandedBranches.push({
      rawBranch: branch.rawBranch,
      ftsMatch: branchFtsMatch,
      singleCjkChars: branch.singleCjkChars,
      cjkRuns: branch.cjkRuns,
      longCjkGroups: branchLongCjkGroups,
      expandedTerms: branchExpandedTerms,
      highlightTerms: branchHighlightTerms,
      terms: branch.terms,
      isEmpty: branch.isEmpty,
      hasTokens: branch.hasTokens,
    });
  }

  const expandedTerms = dedupeTerms(allNewAlts.length > 0 ? allNewAlts : allSelectedAlts);
  const highlightTerms = dedupeTerms(
    expandedBranches.flatMap((branch) => branch.highlightTerms)
  );

  return {
    canExpand: true,
    originalQuery: basePlan.originalQuery,
    isMultiBranch: expandedBranches.length > 1,
    branchesTruncated: Boolean(basePlan.branchesTruncated),
    branches: expandedBranches,
    expandedTerms,
    longCjkGroups: allLongCjkGroups,
    highlightTerms,
  };
}

function unitToRelaxedBranch(unit) {
  if (unit.kind === 'cjkRun') {
    const chars = Array.from(unit.value);
    return {
      rawBranch: unit.value,
      ftsMatch: buildCjkFtsClause(unit.value),
      singleCjkChars: [],
      cjkRuns: chars.length >= 3 ? [unit.value] : [],
      terms: [],
      isEmpty: false,
      hasTokens: true,
    };
  }
  if (unit.kind === 'singleCjk') {
    return {
      rawBranch: unit.value,
      ftsMatch: null,
      singleCjkChars: [unit.value],
      cjkRuns: [],
      terms: [],
      isEmpty: false,
      hasTokens: true,
    };
  }
  return {
    rawBranch: unit.value,
    ftsMatch: buildLatinFtsClause(unit.value),
    singleCjkChars: [],
    cjkRuns: [],
    terms: [unit.value],
    isEmpty: false,
    hasTokens: true,
  };
}

/**
 * Relax multi-unit single-branch OR multi-branch queries into up to 8 deduplicated
 * individual unit branches (filtering common stopwords when non-stopwords remain).
 */
export function buildRelaxedQueryPlan(basePlan) {
  if (!basePlan || !Array.isArray(basePlan.branches) || basePlan.branches.length === 0) {
    return { canRelax: false, branches: [], highlightTerms: [], truncated: false };
  }

  const activeBranches = basePlan.branches.filter((b) => b && !b.isEmpty && b.hasTokens);
  if (activeBranches.length === 0) {
    return { canRelax: false, branches: [], highlightTerms: [], truncated: false };
  }

  const branchUnitLists = activeBranches.map((b) => extractOrderedUnits(b.rawBranch));
  const hasMultiUnitBranch = branchUnitLists.some((units) => units.length >= 2);
  if (!hasMultiUnitBranch) {
    return { canRelax: false, branches: [], highlightTerms: [], truncated: false };
  }

  const originalSingleUnitKeys = new Set();
  for (const units of branchUnitLists) {
    if (units.length === 1) {
      const cleanKey = units[0].value.replace(OUTER_UNICODE_PUNCT_RE, '').toLowerCase();
      if (cleanKey) {
        originalSingleUnitKeys.add(cleanKey);
      }
    }
  }

  const dedupedUnits = [];
  const seenKeys = new Set();
  for (const units of branchUnitLists) {
    for (const unit of units) {
      const key = unit.value.replace(OUTER_UNICODE_PUNCT_RE, '').toLowerCase();
      if (!key) continue;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        dedupedUnits.push({ unit, cleanKey: key });
      }
    }
  }

  const nonStopwordPairs = dedupedUnits.filter(
    ({ cleanKey }) => !RELAX_STOPWORDS.has(cleanKey)
  );
  const stopwordRemoved = nonStopwordPairs.length > 0 && nonStopwordPairs.length < dedupedUnits.length;
  const selectedPairs = nonStopwordPairs.length > 0 ? nonStopwordPairs : dedupedUnits;
  const truncated = selectedPairs.length > MAX_QUERY_BRANCHES;
  const cappedPairs = selectedPairs.slice(0, MAX_QUERY_BRANCHES);

  if (cappedPairs.length === 0) {
    return { canRelax: false, branches: [], highlightTerms: [], truncated: false };
  }

  if (cappedPairs.length === 1) {
    if (!stopwordRemoved || originalSingleUnitKeys.has(cappedPairs[0].cleanKey)) {
      return { canRelax: false, branches: [], highlightTerms: [], truncated: false };
    }
  }

  const cappedUnits = cappedPairs.map(({ unit }) => unit);
  const branches = cappedUnits.map(unitToRelaxedBranch);
  const highlightTerms = extractHighlightTerms(
    cappedUnits.map((unit) => unit.value).join(' ')
  );

  return {
    canRelax: true,
    branches,
    highlightTerms,
    truncated,
  };
}

function makeInvalidRegexError(message) {
  const err = new Error(message);
  err.code = 'INVALID_REGEX';
  return err;
}

function parseRegexQuantifier(pattern, pos) {
  if (pos >= pattern.length) return null;
  const ch = pattern[pos];

  if (ch === '*' || ch === '+' || ch === '?') {
    let end = pos + 1;
    if (end < pattern.length && pattern[end] === '?') {
      end += 1;
    }
    return {
      end,
      min: ch === '+' ? 1 : 0,
      max: ch === '?' ? 1 : Infinity,
    };
  }

  if (ch === '{') {
    const match = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos));
    if (!match) {
      throw makeInvalidRegexError('Invalid regex: malformed quantifier');
    }
    const min = Number(match[1]);
    const hasComma = match[2] !== undefined;
    const hasMaxDigits = hasComma && match[2].length > 0;
    const max = !hasComma
      ? min
      : (hasMaxDigits ? Number(match[2]) : Infinity);

    if (!Number.isSafeInteger(min) || min > MAX_REGEX_QUANT_MIN) {
      throw makeInvalidRegexError(`Invalid regex: quantifier lower bound exceeds ${MAX_REGEX_QUANT_MIN}`);
    }
    if (Number.isFinite(max) && (!Number.isSafeInteger(max) || max > MAX_REGEX_QUANT_MAX)) {
      throw makeInvalidRegexError(`Invalid regex: quantifier upper bound exceeds ${MAX_REGEX_QUANT_MAX}`);
    }
    if (min > max) {
      throw makeInvalidRegexError('Invalid regex: quantifier min exceeds max');
    }

    let end = pos + match[0].length;
    if (end < pattern.length && pattern[end] === '?') {
      end += 1;
    }
    return { end, min, max };
  }

  return null;
}

function makeRegexGroupFrame() {
  return {
    minLen: 0,
    maxLen: 0,
    branchHasVar: false,
    branchVarOpen: false,
    branchStartsWithVar: false,
    branchHasFixedBeforeVar: false,
    hasAlternation: false,
    hasQuantifier: false,
    groupMinLen: Infinity,
    groupMaxLen: 0,
    anyBranchHasVar: false,
    anyBranchStartsWithVar: false,
    anyBranchEndsWithVar: false,
    canBeEmpty: false,
  };
}

function finalizeRegexBranch(frame) {
  frame.groupMinLen = Math.min(frame.groupMinLen, frame.minLen);
  frame.groupMaxLen = Math.max(frame.groupMaxLen, frame.maxLen);
  if (frame.minLen === 0) frame.canBeEmpty = true;
  if (frame.branchHasVar) frame.anyBranchHasVar = true;
  if (frame.branchStartsWithVar) frame.anyBranchStartsWithVar = true;
  if (frame.branchVarOpen) frame.anyBranchEndsWithVar = true;

  frame.minLen = 0;
  frame.maxLen = 0;
  frame.branchHasVar = false;
  frame.branchVarOpen = false;
  frame.branchStartsWithVar = false;
  frame.branchHasFixedBeforeVar = false;
}

/**
 * Compile a user-supplied regex pattern with static ReDoS protection and flag 'iu'.
 * Rejects empty/oversized/NUL patterns, backreferences, lookarounds, star-height >= 2,
 * quantified alternations, oversized bounded quantifiers, adjacent variable-length atoms
 * without a mandatory fixed-length separator, > 8 variable quantifiers, and > 4 unbounded quantifiers.
 */
export function compileSafeRegex(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw makeInvalidRegexError('Invalid regex: pattern must be a non-empty string');
  }
  if (pattern.length > MAX_SAFE_REGEX_LEN) {
    throw makeInvalidRegexError(`Invalid regex: pattern length exceeds ${MAX_SAFE_REGEX_LEN}`);
  }
  if (pattern.includes('\0')) {
    throw makeInvalidRegexError('Invalid regex: NUL byte is not allowed');
  }

  const stack = [makeRegexGroupFrame()];
  let inCharClass = false;
  let varQuantCount = 0;
  let unboundedQuantCount = 0;

  const consumeQuantifierCounts = (quant) => {
    if (!quant) return;
    if (quant.min !== quant.max) {
      varQuantCount += 1;
      if (varQuantCount > MAX_REGEX_VAR_QUANTS) {
        throw makeInvalidRegexError(`Invalid regex: too many variable-length quantifiers (max ${MAX_REGEX_VAR_QUANTS})`);
      }
    }
    if (quant.max === Infinity) {
      unboundedQuantCount += 1;
      if (unboundedQuantCount > MAX_REGEX_UNBOUNDED_QUANTS) {
        throw makeInvalidRegexError(`Invalid regex: too many unbounded quantifiers (max ${MAX_REGEX_UNBOUNDED_QUANTS})`);
      }
    }
  };

  const appendSimpleAtom = (quant) => {
    const frame = stack[stack.length - 1];
    consumeQuantifierCounts(quant);

    const min = quant ? quant.min : 1;
    const max = quant ? quant.max : 1;

    if (quant) {
      frame.hasQuantifier = true;
    }

    if (min !== max) {
      if (frame.branchVarOpen) {
        throw makeInvalidRegexError('Invalid regex: adjacent variable-length quantified atoms without fixed separator');
      }
      frame.branchHasVar = true;
      frame.branchVarOpen = true;
      if (!frame.branchHasFixedBeforeVar) {
        frame.branchStartsWithVar = true;
      }
    } else if (min >= 1) {
      frame.branchVarOpen = false;
      if (!frame.branchHasVar) {
        frame.branchHasFixedBeforeVar = true;
      }
    }

    frame.minLen += min;
    frame.maxLen = (frame.maxLen === Infinity || max === Infinity) ? Infinity : frame.maxLen + max;
  };

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];

    if (inCharClass) {
      if (ch === '\\') {
        if (i + 1 >= pattern.length) {
          throw makeInvalidRegexError('Invalid regex: trailing escape in character class');
        }
        i += 1;
      } else if (ch === ']') {
        inCharClass = false;
        const quant = parseRegexQuantifier(pattern, i + 1);
        appendSimpleAtom(quant);
        if (quant) {
          i = quant.end - 1;
        }
      }
      continue;
    }

    if (ch === '[') {
      inCharClass = true;
      continue;
    }

    if (ch === '\\') {
      if (i + 1 >= pattern.length) {
        throw makeInvalidRegexError('Invalid regex: trailing escape');
      }
      const next = pattern[i + 1];
      if (next >= '1' && next <= '9') {
        throw makeInvalidRegexError('Invalid regex: backreferences are not allowed');
      }
      if (next === 'k' && pattern[i + 2] === '<') {
        throw makeInvalidRegexError('Invalid regex: named backreferences are not allowed');
      }

      if (next === 'b' || next === 'B') {
        const quant = parseRegexQuantifier(pattern, i + 2);
        if (quant) {
          throw makeInvalidRegexError('Invalid regex: quantified word-boundary assertion is not allowed');
        }
        i += 1;
        continue;
      }

      let atomEnd = i + 2;
      if ((next === 'p' || next === 'P' || next === 'u') && pattern[i + 2] === '{') {
        const closeBrace = pattern.indexOf('}', i + 3);
        if (closeBrace === -1) {
          throw makeInvalidRegexError('Invalid regex: unclosed unicode escape');
        }
        atomEnd = closeBrace + 1;
      } else if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(pattern.slice(i + 2, i + 6))) {
        atomEnd = i + 6;
      } else if (next === 'x' && /^[0-9a-fA-F]{2}$/.test(pattern.slice(i + 2, i + 4))) {
        atomEnd = i + 4;
      } else if (next === 'c' && i + 2 < pattern.length && /[A-Za-z]/.test(pattern[i + 2])) {
        atomEnd = i + 3;
      }

      const quant = parseRegexQuantifier(pattern, atomEnd);
      appendSimpleAtom(quant);
      if (quant) {
        i = quant.end - 1;
      } else {
        i = atomEnd - 1;
      }
      continue;
    }

    if (ch === '(') {
      const frame = makeRegexGroupFrame();
      if (pattern[i + 1] === '?') {
        const rest = pattern.slice(i);
        if (
          rest.startsWith('(?=')
          || rest.startsWith('(?!')
          || rest.startsWith('(?<=')
          || rest.startsWith('(?<!')
        ) {
          throw makeInvalidRegexError('Invalid regex: lookarounds are not allowed');
        }
        if (rest.startsWith('(?:')) {
          stack.push(frame);
          i += 2;
          continue;
        }
        if (rest.startsWith('(?<')) {
          const closeAngle = pattern.indexOf('>', i + 3);
          if (closeAngle === -1) {
            throw makeInvalidRegexError('Invalid regex: unclosed named group');
          }
          stack.push(frame);
          i = closeAngle;
          continue;
        }
        const flagMatch = /^\(\?[ims-]+:/.exec(rest);
        if (flagMatch) {
          stack.push(frame);
          i += flagMatch[0].length - 1;
          continue;
        }
        throw makeInvalidRegexError('Invalid regex: unsupported group syntax');
      }
      stack.push(frame);
      continue;
    }

    if (ch === ')') {
      if (stack.length <= 1) {
        throw makeInvalidRegexError('Invalid regex: unmatched closing parenthesis');
      }
      const group = stack.pop();
      finalizeRegexBranch(group);

      const quant = parseRegexQuantifier(pattern, i + 1);
      if (quant) {
        if ((group.hasQuantifier || group.hasAlternation) && quant.max > 1) {
          throw makeInvalidRegexError('Invalid regex: nested quantifier or quantified alternation');
        }
        consumeQuantifierCounts(quant);
        i = quant.end - 1;
      }

      const parent = stack[stack.length - 1];
      parent.hasQuantifier = parent.hasQuantifier || group.hasQuantifier || (quant !== null);
      parent.hasAlternation = parent.hasAlternation || group.hasAlternation;

      const qMin = quant ? quant.min : 1;
      const qMax = quant ? quant.max : 1;

      if (qMin !== qMax) {
        if (parent.branchVarOpen) {
          throw makeInvalidRegexError('Invalid regex: adjacent variable-length quantified atoms without fixed separator');
        }
        parent.branchHasVar = true;
        parent.branchVarOpen = true;
        if (!parent.branchHasFixedBeforeVar) {
          parent.branchStartsWithVar = true;
        }
      } else if (qMin >= 1) {
        const groupIsFixedMandatory = (
          group.groupMinLen === group.groupMaxLen
          && group.groupMinLen >= 1
          && !group.anyBranchHasVar
        );

        if (parent.branchVarOpen && group.anyBranchStartsWithVar) {
          throw makeInvalidRegexError('Invalid regex: adjacent variable-length quantified atoms without fixed separator');
        }
        if (group.anyBranchHasVar) {
          parent.branchHasVar = true;
        }
        if (!parent.branchHasFixedBeforeVar) {
          if (group.anyBranchStartsWithVar) {
            parent.branchStartsWithVar = true;
          } else if (groupIsFixedMandatory) {
            parent.branchHasFixedBeforeVar = true;
          }
        }
        if (groupIsFixedMandatory) {
          parent.branchVarOpen = false;
        } else if (!group.hasAlternation && !group.canBeEmpty) {
          parent.branchVarOpen = group.anyBranchEndsWithVar;
        } else {
          parent.branchVarOpen = parent.branchVarOpen || group.anyBranchEndsWithVar;
        }
      }

      const addMin = (group.groupMinLen === 0 || qMin === 0) ? 0 : group.groupMinLen * qMin;
      const addMax = (group.groupMaxLen === 0 || qMax === 0)
        ? 0
        : ((group.groupMaxLen === Infinity || qMax === Infinity) ? Infinity : group.groupMaxLen * qMax);
      parent.minLen += addMin;
      parent.maxLen = (parent.maxLen === Infinity || addMax === Infinity) ? Infinity : parent.maxLen + addMax;
      continue;
    }

    if (ch === '|') {
      const frame = stack[stack.length - 1];
      frame.hasAlternation = true;
      finalizeRegexBranch(frame);
      continue;
    }

    if (ch === '^' || ch === '$') {
      const quant = parseRegexQuantifier(pattern, i + 1);
      if (quant) {
        throw makeInvalidRegexError('Invalid regex: misplaced quantifier');
      }
      continue;
    }

    if (ch === '.') {
      const quant = parseRegexQuantifier(pattern, i + 1);
      appendSimpleAtom(quant);
      if (quant) {
        i = quant.end - 1;
      }
      continue;
    }

    if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
      throw makeInvalidRegexError('Invalid regex: misplaced quantifier');
    }

    let atomEnd = i + 1;
    const code = pattern.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < pattern.length) {
      const nextCode = pattern.charCodeAt(i + 1);
      if (nextCode >= 0xDC00 && nextCode <= 0xDFFF) {
        atomEnd = i + 2;
      }
    }

    const quant = parseRegexQuantifier(pattern, atomEnd);
    appendSimpleAtom(quant);
    if (quant) {
      i = quant.end - 1;
    } else {
      i = atomEnd - 1;
    }
  }

  if (inCharClass) {
    throw makeInvalidRegexError('Invalid regex: unclosed character class');
  }
  if (stack.length !== 1) {
    throw makeInvalidRegexError('Invalid regex: unclosed parenthesis group');
  }

  try {
    return new RegExp(pattern, 'iu');
  } catch (err) {
    throw makeInvalidRegexError(`Invalid regex: ${err?.message || 'syntax error'}`);
  }
}

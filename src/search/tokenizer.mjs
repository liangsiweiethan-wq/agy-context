import { expandTermSynonyms, MAX_EXPANDED_CLAUSES, MAX_SYNONYMS_PER_TERM } from './synonyms.mjs';

export const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC\uFF70]+/gu;
const HAS_CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC\uFF70]/u;
const HAS_WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const OUTER_UNICODE_PUNCT_RE = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
const MAX_QUERY_BRANCHES = 8;
const RELAX_STOPWORDS = new Set([
  'a', 'an', 'the', 'to', 'of', 'in', 'on', 'for', 'is', 'are', 'be', 'and', 'or', 'by', 'at', 'as', 'it',
  '的', '了', '在', '是', '和',
]);

const pushUnique = (arr, set, val) => {
  if (!set.has(val)) { set.add(val); arr.push(val); }
};
const countChar = (str, ch) => {
  let n = 0;
  for (let i = 0; i < str.length; i += 1) if (str[i] === ch) n += 1;
  return n;
};
function hasBalancedParenInner(str) {
  let depth = 0;
  for (let i = 0; i < str.length; i += 1) {
    if (str[i] === '(') depth += 1;
    else if (str[i] === ')' && --depth < 0) return false;
  }
  return depth === 0;
}

function stripOuterQuotesAndParens(rawToken) {
  let tok = rawToken;
  for (let changed = true; changed && tok.length > 0;) {
    changed = false;
    for (const q of ['"', "'"]) {
      const qc = countChar(tok, q);
      if (tok.length >= 2 && tok.startsWith(q) && tok.endsWith(q)) { tok = tok.slice(1, -1); changed = true; }
      else if (qc % 2 === 1 && (tok.startsWith(q) || tok.endsWith(q))) { tok = tok.startsWith(q) ? tok.slice(1) : tok.slice(0, -1); changed = true; }
    }
    if (!tok) break;
    const opens = countChar(tok, '('), closes = countChar(tok, ')');
    const trimParen = (tok.startsWith('(') && opens > closes) || (tok.endsWith(')') && closes > opens)
      || (tok.length >= 2 && tok.startsWith('(') && tok.endsWith(')') && hasBalancedParenInner(tok.slice(1, -1)));
    if (trimParen) {
      tok = tok.startsWith('(') && tok.endsWith(')') && opens === closes ? tok.slice(1, -1) : (opens > closes ? tok.slice(1) : tok.slice(0, -1));
      changed = true;
    }
  }
  return tok;
}

function extractNonCjkTerms(query) {
  const terms = [], seen = new Set();
  for (const raw of query.replace(CJK_RUN_RE, ' ').split(/\s+/)) {
    if (!raw) continue;
    const cleaned = stripOuterQuotesAndParens(raw).trim();
    if (cleaned && HAS_WORD_CHAR_RE.test(cleaned)) pushUnique(terms, seen, cleaned);
  }
  return terms;
}

function toBigrams(chars) {
  if (chars.length === 1) return [chars[0]];
  const out = [];
  for (let i = 0; i < chars.length - 1; i += 1) out.push(chars[i] + chars[i + 1]);
  return out;
}
/** Pad CJK script runs with spaces so mixed no-space CJK+ASCII tokens separate cleanly in FTS5 unicode61. */
export const segmentCjkForFts = (text) => String(text ?? '').replace(CJK_RUN_RE, ' $& ');
/** Extract overlapping CJK character 2-grams (and 1-char singletons) joined by spaces. */
export function extractCjkBigrams(text) {
  if (typeof text !== 'string' || !text) return '';
  const runs = text.match(CJK_RUN_RE);
  if (!runs) return '';
  const tokens = [];
  for (const run of runs) tokens.push(...toBigrams(Array.from(run)));
  return tokens.join(' ');
}
const buildCjkFtsClause = (run) => {
  const chars = Array.from(run);
  return chars.length < 2 ? null : `cjk_bigrams:"${toBigrams(chars).join(' ')}"`;
};
const buildLatinFtsClause = (term) => `raw_text:"${term.replace(/"/g, '""')}"`;
const termToFtsClause = (term) => (HAS_CJK_CHAR_RE.test(term) ? buildCjkFtsClause(term) : buildLatinFtsClause(term));

/** Parse a user search query into FTS5 MATCH clauses, single CJK chars, CJK runs >= 3, and non-CJK terms. */
export function tokenizeSearchQuery(query) {
  const empty = { ftsMatch: null, singleCjkChars: [], cjkRuns: [], terms: [], isEmpty: true };
  if (typeof query !== 'string') return empty;
  const sanitized = query.replace(/\0/g, ' ');
  if (!sanitized.trim()) return empty;

  const clauses = [], clauseSet = new Set();
  const singleCjkChars = [], singleSet = new Set();
  const cjkRuns = [], runSet = new Set();

  for (const run of sanitized.match(CJK_RUN_RE) ?? []) {
    const chars = Array.from(run);
    if (chars.length === 1) pushUnique(singleCjkChars, singleSet, chars[0]);
    else if (chars.length >= 2) {
      const clause = buildCjkFtsClause(run);
      if (clause) pushUnique(clauses, clauseSet, clause);
      if (chars.length >= 3) pushUnique(cjkRuns, runSet, run);
    }
  }
  const terms = extractNonCjkTerms(sanitized);
  for (const term of terms) pushUnique(clauses, clauseSet, buildLatinFtsClause(term));

  return {
    ftsMatch: clauses.length > 0 ? clauses.join(' AND ') : null,
    singleCjkChars, cjkRuns, terms,
    isEmpty: clauses.length === 0 && singleCjkChars.length === 0,
  };
}

/** Extract lowercased non-CJK terms (stripped of outer Unicode punctuation) and CJK runs >= 1 char. */
export function extractHighlightTerms(query) {
  if (typeof query !== 'string') return [];
  const sanitized = query.replace(/\0/g, ' ');
  if (!sanitized.trim()) return [];
  const result = [], seen = new Set();
  for (const term of extractNonCjkTerms(sanitized)) {
    const lower = term.replace(OUTER_UNICODE_PUNCT_RE, '').trim().toLowerCase();
    if (lower) pushUnique(result, seen, lower);
  }
  for (const run of sanitized.match(CJK_RUN_RE) ?? []) pushUnique(result, seen, run);
  return result;
}

function extractOrderedUnits(rawText) {
  const sanitized = String(rawText ?? '').replace(/\0/g, ' ');
  const units = [], seen = new Set();
  const pushSpan = (span) => {
    for (const value of extractNonCjkTerms(span)) {
      const key = `term:${value.toLowerCase()}`;
      if (!seen.has(key)) { seen.add(key); units.push({ kind: 'term', value }); }
    }
  };
  let lastIdx = 0;
  for (const match of sanitized.matchAll(CJK_RUN_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIdx) pushSpan(sanitized.slice(lastIdx, idx));
    const run = match[0];
    const kind = Array.from(run).length === 1 ? 'singleCjk' : 'cjkRun';
    const key = `${kind}:${run}`;
    if (!seen.has(key)) { seen.add(key); units.push({ kind, value: run }); }
    lastIdx = idx + run.length;
  }
  if (lastIdx < sanitized.length) pushSpan(sanitized.slice(lastIdx));
  return units;
}

function findStandaloneOrIndices(sanitized) {
  const quotes = [];
  for (let i = 0; i < sanitized.length; i += 1) {
    if (sanitized[i] === '"') {
      let bs = 0;
      for (let j = i - 1; j >= 0 && sanitized[j] === '\\'; j -= 1) bs += 1;
      if (bs % 2 === 0) quotes.push(i);
    }
  }
  const spans = [];
  for (let i = 0; i + 1 < quotes.length; i += 2) spans.push([quotes[i], quotes[i + 1]]);
  const out = [];
  for (let i = 0, si = 0; i < sanitized.length; i += 1) {
    while (si < spans.length && i > spans[si][1]) si += 1;
    if (si < spans.length && i >= spans[si][0] && i <= spans[si][1]) { i = spans[si][1]; continue; }
    if (sanitized[i] === 'O' && sanitized[i + 1] === 'R'
      && (i === 0 || /\s/.test(sanitized[i - 1])) && (i + 2 === sanitized.length || /\s/.test(sanitized[i + 2]))) {
      out.push({ start: i, end: i + 2 });
      i += 1;
    }
  }
  return out;
}

function normalizeBranchDedupKey(branch) {
  const normFts = branch.ftsMatch ? branch.ftsMatch.split(' AND ').map((c) => c.toLowerCase()).sort().join(' AND ') : '';
  return `${normFts}|${[...branch.singleCjkChars].sort().join('\0')}|${[...branch.cjkRuns].sort().join('\0')}`;
}

const toPlanBranch = (rawBranch) => {
  const tok = tokenizeSearchQuery(rawBranch);
  return { rawBranch, ...tok, hasTokens: !tok.isEmpty };
};

const makePlan = (originalQuery, branches = [], branchesTruncated = false) => ({
  originalQuery, isMultiBranch: branches.length > 1, branchesTruncated, branches_truncated: branchesTruncated, branches,
});

/** Parse a search query into up to 8 deduplicated OR branches outside balanced double quotes. */
export function parseSearchQueryPlan(query) {
  if (typeof query !== 'string') return makePlan('');
  const sanitized = query.replace(/\0/g, ' '), trimmed = sanitized.trim();
  if (!trimmed) return makePlan(query);

  const candidates = findStandaloneOrIndices(sanitized);
  if (candidates.length === 0) return makePlan(query, [toPlanBranch(trimmed)]);

  const rawSegments = [];
  let segStart = 0;
  for (const { start, end } of candidates) { rawSegments.push(sanitized.slice(segStart, start).trim()); segStart = end; }
  rawSegments.push(sanitized.slice(segStart).trim());

  const searchable = rawSegments.filter(Boolean).map(toPlanBranch).filter((b) => b.hasTokens);
  if (searchable.length < 2) return makePlan(query, [toPlanBranch(trimmed)]);

  const unique = [], seenKeys = new Set();
  for (const branch of searchable) {
    const key = normalizeBranchDedupKey(branch);
    if (!seenKeys.has(key)) { seenKeys.add(key); unique.push(branch); }
  }
  const branchesTruncated = unique.length > MAX_QUERY_BRANCHES;
  return makePlan(query, branchesTruncated ? unique.slice(0, MAX_QUERY_BRANCHES) : unique, branchesTruncated);
}

function lookupUnitSynonyms(unit) {
  const direct = expandTermSynonyms(unit.value, MAX_SYNONYMS_PER_TERM);
  if (direct.length > 0 || unit.kind !== 'term') return direct;
  const stripped = unit.value.replace(OUTER_UNICODE_PUNCT_RE, '').trim();
  return stripped && stripped !== unit.value ? expandTermSynonyms(stripped, MAX_SYNONYMS_PER_TERM) : [];
}

const toGroupMatchString = (term) => (
  HAS_CJK_CHAR_RE.test(term) ? term : (term.replace(OUTER_UNICODE_PUNCT_RE, '').trim() || term).toLowerCase()
);

function dedupeTerms(items) {
  const out = [], seenCjk = new Set(), seenLatin = new Set();
  for (const item of items) {
    if (HAS_CJK_CHAR_RE.test(item)) pushUnique(out, seenCjk, item);
    else if (!seenLatin.has(item.toLowerCase())) { seenLatin.add(item.toLowerCase()); out.push(item); }
  }
  return out;
}

/** Expand eligible CJK (>=2 char) and non-CJK terms using bidirectional synonyms (<= 24 FTS5 clauses). */
export function buildExpandedQueryPlan(basePlan) {
  const empty = { canExpand: false, branchesTruncated: false, branches: [], expandedTerms: [], longCjkGroups: [], highlightTerms: [] };
  if (!basePlan?.branches?.length) return empty;

  const branchStates = [];
  let baseCount = 0;
  for (const branch of basePlan.branches) {
    const ftsUnits = [];
    for (const unit of extractOrderedUnits(branch.rawBranch)) {
      if (unit.kind !== 'cjkRun' && unit.kind !== 'term') continue;
      const origClause = termToFtsClause(unit.value);
      if (!origClause) continue;
      const candidateAlts = lookupUnitSynonyms(unit).map((term) => ({ term, clause: termToFtsClause(term) })).filter((x) => x.clause);
      ftsUnits.push({ value: unit.value, origClause, candidateAlts, seenClauses: new Set([origClause]), selectedAlts: [] });
      baseCount += 1;
    }
    branchStates.push({ branch, ftsUnits });
  }
  if (baseCount === 0 || baseCount >= MAX_EXPANDED_CLAUSES || !branchStates.some((s) => s.ftsUnits.some((u) => u.candidateAlts.length > 0))) return empty;

  let remaining = MAX_EXPANDED_CLAUSES - baseCount, added = 0;
  for (let r = 0; r < MAX_SYNONYMS_PER_TERM && remaining > 0; r += 1) {
    for (const s of branchStates) {
      for (const u of s.ftsUnits) {
        if (remaining <= 0) break;
        const cand = u.candidateAlts[r];
        if (!cand || u.seenClauses.has(cand.clause)) continue;
        u.seenClauses.add(cand.clause); u.selectedAlts.push(cand); remaining -= 1; added += 1;
      }
    }
  }
  if (added === 0) return empty;

  const origCjk = new Set(), origLatin = new Set();
  for (const { ftsUnits } of branchStates) {
    for (const u of ftsUnits) HAS_CJK_CHAR_RE.test(u.value) ? origCjk.add(u.value) : origLatin.add(toGroupMatchString(u.value));
  }

  const allSelected = [], allNew = [], allLongCjkGroups = [], expandedBranches = [];
  for (const { branch, ftsUnits } of branchStates) {
    const groupClauses = [], branchLongCjk = [], branchAlts = [];
    for (const u of ftsUnits) {
      const clauses = [u.origClause, ...u.selectedAlts.map((a) => a.clause)];
      groupClauses.push(clauses.length > 1 ? `(${clauses.join(' OR ')})` : clauses[0]);
      const groupTerms = [u.value, ...u.selectedAlts.map((a) => a.term)];
      if (groupTerms.some((t) => HAS_CJK_CHAR_RE.test(t) && Array.from(t).length >= 3)) {
        const ms = dedupeTerms(groupTerms.map(toGroupMatchString));
        branchLongCjk.push(ms); allLongCjkGroups.push(ms);
      }
      for (const { term } of u.selectedAlts) {
        branchAlts.push(term); allSelected.push(term);
        if (HAS_CJK_CHAR_RE.test(term) ? !origCjk.has(term) : !origLatin.has(toGroupMatchString(term))) allNew.push(term);
      }
    }
    const expandedTerms = dedupeTerms(branchAlts);
    expandedBranches.push({
      ...branch, ftsMatch: groupClauses.length > 0 ? groupClauses.join(' AND ') : null,
      longCjkGroups: branchLongCjk, expandedTerms,
      highlightTerms: dedupeTerms([...extractHighlightTerms(branch.rawBranch), ...expandedTerms.map(toGroupMatchString)]),
    });
  }
  const branchesTruncated = Boolean(basePlan.branchesTruncated ?? basePlan.branches_truncated);
  return {
    canExpand: true, originalQuery: basePlan.originalQuery, isMultiBranch: expandedBranches.length > 1,
    branchesTruncated, branches_truncated: branchesTruncated, branches: expandedBranches,
    expandedTerms: dedupeTerms(allNew.length > 0 ? allNew : allSelected),
    longCjkGroups: allLongCjkGroups, highlightTerms: dedupeTerms(expandedBranches.flatMap((b) => b.highlightTerms)),
  };
}

function unitToRelaxedBranch(unit) {
  const isCjk = unit.kind === 'cjkRun', isSingle = unit.kind === 'singleCjk';
  return {
    rawBranch: unit.value,
    ftsMatch: isSingle ? null : (isCjk ? buildCjkFtsClause(unit.value) : buildLatinFtsClause(unit.value)),
    singleCjkChars: isSingle ? [unit.value] : [],
    cjkRuns: isCjk && Array.from(unit.value).length >= 3 ? [unit.value] : [],
    terms: !isCjk && !isSingle ? [unit.value] : [],
    isEmpty: false,
    hasTokens: true,
  };
}

/** Relax multi-unit queries into up to 8 deduplicated unit branches, stripping stopwords when non-stopwords remain. */
export function buildRelaxedQueryPlan(basePlan) {
  const empty = { canRelax: false, branches: [], highlightTerms: [], truncated: false };
  const active = basePlan?.branches?.filter((b) => b && !b.isEmpty && b.hasTokens) ?? [];
  const branchUnitLists = active.map((b) => extractOrderedUnits(b.rawBranch));
  if (!branchUnitLists.some((u) => u.length >= 2)) return empty;

  const origSingleKeys = new Set();
  const deduped = [], seen = new Set();
  for (const units of branchUnitLists) {
    if (units.length === 1) {
      const k = units[0].value.replace(OUTER_UNICODE_PUNCT_RE, '').toLowerCase();
      if (k) origSingleKeys.add(k);
    }
    for (const unit of units) {
      const cleanKey = unit.value.replace(OUTER_UNICODE_PUNCT_RE, '').toLowerCase();
      if (cleanKey && !seen.has(cleanKey)) { seen.add(cleanKey); deduped.push({ unit, cleanKey }); }
    }
  }
  const nonStop = deduped.filter(({ cleanKey }) => !RELAX_STOPWORDS.has(cleanKey));
  const stopwordRemoved = nonStop.length > 0 && nonStop.length < deduped.length;
  const selected = nonStop.length > 0 ? nonStop : deduped;
  const truncated = selected.length > MAX_QUERY_BRANCHES;
  const capped = selected.slice(0, MAX_QUERY_BRANCHES);
  if (capped.length === 0 || (capped.length === 1 && (!stopwordRemoved || origSingleKeys.has(capped[0].cleanKey)))) return empty;

  const cappedUnits = capped.map(({ unit }) => unit);
  return { canRelax: true, branches: cappedUnits.map(unitToRelaxedBranch), highlightTerms: extractHighlightTerms(cappedUnits.map((u) => u.value).join(' ')), truncated };
}

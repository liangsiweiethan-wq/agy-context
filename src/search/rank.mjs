function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Slice a string without splitting UTF-16 surrogate pairs at either boundary. */
export function safeSlice(text, start, end) {
  if (typeof text !== 'string' || text.length === 0) return '';
  let s = Math.max(0, start);
  let e = Math.min(text.length, end);
  if (s > 0 && s < text.length && isLowSurrogate(text.charCodeAt(s)) && isHighSurrogate(text.charCodeAt(s - 1))) {
    s += 1;
  }
  if (e > s && e < text.length && isLowSurrogate(text.charCodeAt(e)) && isHighSurrogate(text.charCodeAt(e - 1))) {
    e -= 1;
  }
  return text.slice(s, e);
}

function extractCenteredWindow(normalized, anchor, winStart, maxLen) {
  let start = winStart;
  let end = Math.min(normalized.length, start + maxLen);
  if (end === normalized.length) {
    start = Math.max(0, end - maxLen);
  }

  const hasPrefix = start > 0;
  const hasSuffix = end < normalized.length;
  const reserved = (hasPrefix ? 3 : 0) + (hasSuffix ? 3 : 0);
  const innerBudget = Math.max(10, maxLen - reserved);

  if (hasPrefix && start + 14 < anchor) {
    const spaceIdx = normalized.indexOf(' ', start);
    if (spaceIdx !== -1 && spaceIdx - start <= 14 && spaceIdx + 1 < anchor) {
      start = spaceIdx + 1;
    }
  }

  end = Math.min(normalized.length, start + innerBudget);
  if (hasSuffix && end < normalized.length) {
    const spaceIdx = normalized.lastIndexOf(' ', end);
    if (spaceIdx > start + Math.floor(innerBudget * 0.6)) {
      end = spaceIdx;
    }
  }

  let core = safeSlice(normalized, start, end).trim();
  if (core.length > innerBudget) {
    core = safeSlice(core, 0, innerBudget).trimEnd();
  }
  return `${hasPrefix ? '...' : ''}${core}${hasSuffix ? '...' : ''}`;
}

/** Create a compact match-centered snippet around highlight terms. */
export function makeSnippet(text, terms = [], maxLen = 300) {
  if (typeof text !== 'string' || text.length === 0 || maxLen <= 0) return '';
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) return normalized;

  const cleanTerms = Array.isArray(terms)
    ? terms.filter((t) => typeof t === 'string' && t.length > 0).map((t) => t.toLowerCase())
    : [];
  if (cleanTerms.length === 0) {
    return maxLen <= 3 ? safeSlice(normalized, 0, maxLen) : `${safeSlice(normalized, 0, maxLen - 3).trimEnd()}...`;
  }

  const lower = normalized.toLowerCase();
  const anchors = [];
  for (const term of cleanTerms) {
    const idx = lower.indexOf(term);
    if (idx !== -1) anchors.push(idx);
  }
  if (anchors.length === 0) {
    return maxLen <= 3 ? safeSlice(normalized, 0, maxLen) : `${safeSlice(normalized, 0, maxLen - 3).trimEnd()}...`;
  }

  let bestStart = 0;
  let bestCoverage = -1;
  let bestAnchor = anchors[0];
  for (const anchor of anchors) {
    const winStart = Math.max(0, anchor - Math.floor(maxLen * 0.35));
    const winLower = lower.slice(winStart, Math.min(normalized.length, winStart + maxLen));
    let coverage = 0;
    for (const term of cleanTerms) {
      if (winLower.includes(term)) coverage += 1;
    }
    if (coverage > bestCoverage || (coverage === bestCoverage && anchor < bestAnchor)) {
      bestCoverage = coverage;
      bestStart = winStart;
      bestAnchor = anchor;
    }
  }

  return extractCenteredWindow(normalized, bestAnchor, bestStart, maxLen);
}

/** Create a snippet centered on a regex match offset and length. */
export function makeRegexSnippet(text, matchIndex, matchLen = 0, maxLen = 300) {
  if (typeof text !== 'string' || text.length === 0 || maxLen <= 0) return '';
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) return normalized;

  const leadWs = text.length - text.trimStart().length;
  let anchor = 0;
  if (Number.isFinite(matchIndex) && matchIndex > leadWs) {
    anchor = text.slice(leadWs, matchIndex).replace(/\s+/g, ' ').length;
  }
  anchor = Math.min(normalized.length, Math.max(0, anchor));
  const safeMatchLen = Number.isFinite(matchLen) && matchLen > 0 ? Math.min(matchLen, Math.floor(maxLen * 0.4)) : 0;
  const winStart = Math.max(0, anchor - Math.floor((maxLen - safeMatchLen) * 0.35));
  return extractCenteredWindow(normalized, anchor, winStart, maxLen);
}

function getRoleBoost(type) {
  if (type === 'USER_INPUT' || type === 'PLANNER_RESPONSE') return 0.12;
  if (type === 'ERROR_MESSAGE') return 0.08;
  return 0;
}

function hitKey(hit) {
  return `${hit.conversation_id ?? ''}::${hit.step_index}`;
}

/**
 * Fuse ordered FTS5 and semantic candidate lists via Reciprocal Rank Fusion (RRF).
 * Supports optional weights and top-rank bonus so exact #1 matches stay prominent.
 */
export function fuseWithRrf(ftsHits = [], semanticHits = [], k = 60, opts = {}) {
  const safeK = Number.isFinite(k) && k > 0 ? k : 60;
  const ftsWeight = Number.isFinite(opts?.ftsWeight) && opts.ftsWeight >= 0 ? opts.ftsWeight : 1;
  const semanticWeight = Number.isFinite(opts?.semanticWeight) && opts.semanticWeight >= 0 ? opts.semanticWeight : 1;
  const topRankBonus = opts?.topRankBonus !== false;
  const map = new Map();

  const ingestList = (list, kind, weight) => {
    if (!Array.isArray(list) || weight <= 0) return;
    const seenInList = new Set();
    for (let i = 0; i < list.length; i += 1) {
      const hit = list[i];
      if (!hit || !Number.isInteger(hit.step_index)) continue;
      const key = hitKey(hit);
      if (seenInList.has(key)) continue;
      seenInList.add(key);

      const contrib = weight / (safeK + i + 1);
      const existing = map.get(key);
      if (!existing) {
        map.set(key, {
          ...hit,
          rrf_score: contrib,
          fts_rank: kind === 'fts' ? i : Infinity,
          semantic_rank: kind === 'semantic' ? i : Infinity,
        });
      } else {
        existing.rrf_score += contrib;
        if (kind === 'fts') {
          existing.fts_rank = i;
          if (hit.snippet) existing.snippet = hit.snippet;
          if (hit.matchedBranches !== undefined) existing.matchedBranches = hit.matchedBranches;
        } else {
          existing.semantic_rank = i;
          if (typeof hit.semantic_score === 'number') existing.semantic_score = hit.semantic_score;
          if (!existing.snippet && hit.snippet) existing.snippet = hit.snippet;
        }
      }
    }
  };

  ingestList(ftsHits, 'fts', ftsWeight);
  ingestList(semanticHits, 'semantic', semanticWeight);

  const merged = Array.from(map.values());
  if (merged.length === 0) return [];

  if (topRankBonus) {
    for (const entry of merged) {
      const bestRank = Math.min(entry.fts_rank, entry.semantic_rank);
      if (bestRank === 0) entry.rrf_score += 0.05;
      else if (bestRank <= 2) entry.rrf_score += 0.02;
    }
  }

  merged.sort((a, b) => {
    if (b.rrf_score !== a.rrf_score) return b.rrf_score - a.rrf_score;
    const bestRankA = Math.min(a.fts_rank, a.semantic_rank);
    const bestRankB = Math.min(b.fts_rank, b.semantic_rank);
    if (bestRankA !== bestRankB) return bestRankA - bestRankB;
    return b.step_index - a.step_index;
  });

  const maxRrf = merged[0].rrf_score;
  return merged.map(({ fts_rank: _f, semantic_rank: _s, ...rest }) => ({
    ...rest,
    score: Number(rest.rrf_score.toFixed(6)),
    relNorm: maxRrf > 0 ? rest.rrf_score / maxRrf : 1,
  }));
}

/** Rank search candidates with hybrid, recent, or relevance ordering and return snake_case hit objects. */
export function rankCandidates(candidates, { sort = 'hybrid', limit = 8, is_cross_session = false } = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];

  const scored = candidates.map((item) => {
    const denomStep = Math.max(1, item.maxStepIndex ?? item.max_step_index ?? 1);
    const baseRelNorm = Number.isFinite(item.relNorm) ? item.relNorm : 1;
    const branchBoost = 1 + 0.15 * Math.max(0, (item.matchedBranches ?? 1) - 1);
    const boostedRelNorm = baseRelNorm * branchBoost;
    const stepRecency = item.step_index / denomStep;
    const roleBoost = getRoleBoost(item.type);
    const sessionRankIndex = item.sessionRankIndex ?? 0;
    const recencyWeight = is_cross_session ? Math.max(0.7, 1 - sessionRankIndex * 0.05) : 1;
    const hybridScore = (0.60 * baseRelNorm + 0.32 * stepRecency + roleBoost) * branchBoost * recencyWeight;

    let displayScore = hybridScore;
    if (sort === 'recent') {
      displayScore = is_cross_session ? recencyWeight * (0.96 + 0.04 * stepRecency) : stepRecency;
    } else if (sort === 'relevance') {
      displayScore = boostedRelNorm;
    }

    return {
      item,
      boostedRelNorm,
      hybridScore,
      updatedAtMs: item.updatedAtMs ?? 0,
      sessionRankIndex,
      score: Number(displayScore.toFixed(4)),
    };
  });

  scored.sort((a, b) => {
    if (sort === 'recent') {
      if (is_cross_session) {
        if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
        if (a.sessionRankIndex !== b.sessionRankIndex) return a.sessionRankIndex - b.sessionRankIndex;
      }
      return b.item.step_index - a.item.step_index;
    }
    if (sort === 'relevance') {
      if (b.boostedRelNorm !== a.boostedRelNorm) return b.boostedRelNorm - a.boostedRelNorm;
    } else if (b.hybridScore !== a.hybridScore) {
      return b.hybridScore - a.hybridScore;
    }
    if (is_cross_session) {
      if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
      if (a.sessionRankIndex !== b.sessionRankIndex) return a.sessionRankIndex - b.sessionRankIndex;
    }
    return b.item.step_index - a.item.step_index;
  });

  return scored.slice(0, limit).map(({ item, score }) => ({
    ...(is_cross_session && item.conversation_id !== undefined ? { conversation_id: item.conversation_id } : {}),
    step_index: item.step_index,
    created_at: item.created_at,
    source: item.source,
    type: item.type,
    chars: Number(item.chars ?? 0),
    score,
    ...(typeof item.semantic_score === 'number' ? { semantic_score: item.semantic_score } : {}),
    snippet: item.snippet ?? '',
    files: Array.isArray(item.files) ? item.files : [],
  }));
}

/** Build a SQL predicate matching a speaker/step role filter (`all|user|assistant|error|tool|system`). */
export function buildRoleFilterClause(role, alias = 's') {
  const p = alias ? `${alias}.` : '';
  switch (role) {
    case 'all':
      return '';
    case 'user':
      return `(UPPER(${p}type) = 'USER_INPUT' OR (LOWER(${p}source) = 'user' AND UPPER(${p}type) NOT IN ('GENERIC', 'SYSTEM_MESSAGE', 'CHECKPOINT', 'ERROR_MESSAGE', 'TOOL_CALL', 'TOOL_RESULT')))`;
    case 'assistant':
      return `(UPPER(${p}type) = 'PLANNER_RESPONSE' OR (LOWER(${p}source) IN ('assistant', 'model', 'planner') AND UPPER(${p}type) NOT IN ('GENERIC', 'SYSTEM_MESSAGE', 'CHECKPOINT', 'ERROR_MESSAGE', 'TOOL_CALL', 'TOOL_RESULT')))`;
    case 'error':
      return `(UPPER(${p}type) = 'ERROR_MESSAGE' OR LOWER(${p}source) = 'error')`;
    case 'tool':
      return `(UPPER(${p}type) IN ('GENERIC', 'TOOL_CALL', 'TOOL_RESULT') OR LOWER(${p}source) = 'tool')`;
    case 'system':
      return `(UPPER(${p}type) IN ('SYSTEM_MESSAGE', 'CHECKPOINT') OR LOWER(${p}source) = 'system')`;
    default:
      throw new Error(`Invalid role filter: ${role}`);
  }
}

/** Append common role, noise/system, after_step, and before_step SQL conditions. */
export function appendCommonSqlFilters(conditions, params, { role = 'all', includeSystem = false, afterStep = null, beforeStep = null }, alias = 's') {
  const p = alias ? `${alias}.` : '';
  const roleClause = buildRoleFilterClause(role, alias);
  if (roleClause) conditions.push(roleClause);
  if (!includeSystem && role !== 'system') conditions.push(`${p}is_noise = 0`);
  if (afterStep !== null) {
    conditions.push(`${p}step_index >= ?`);
    params.push(afterStep);
  }
  if (beforeStep !== null) {
    conditions.push(`${p}step_index <= ?`);
    params.push(beforeStep);
  }
}

/** Parse serialized `files_json` safely into a string array. */
export function safeParseFilesJson(filesJson) {
  if (typeof filesJson !== 'string' || !filesJson) return [];
  try {
    const parsed = JSON.parse(filesJson);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Build a normalized search candidate record from a DB row and session metadata. */
export function buildSearchCandidate(row, relNorm, snippet, meta, extra = {}) {
  const stepIndex = Number(row.step_index);
  return {
    conversation_id: row.conversation_id,
    step_index: stepIndex,
    source: row.source,
    type: row.type,
    created_at: row.created_at,
    chars: Number(row.chars ?? 0),
    relNorm,
    snippet,
    files: safeParseFilesJson(row.files_json),
    maxStepIndex: meta?.maxStepIndex ?? stepIndex,
    updatedAtMs: meta?.updatedAtMs ?? 0,
    sessionRankIndex: meta?.sessionRankIndex ?? 0,
    ...extra,
  };
}


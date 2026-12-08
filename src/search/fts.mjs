import { LARGE_COLD_SESSION_BYTES, VALID_MODES, VALID_ROLES, VALID_SORTS, VALID_SOURCES, isPlainObject, makeCodedError } from '../core/config.mjs';
import { validateConversationId } from '../core/paths.mjs';
import { refreshSessionCatalog } from '../index/catalog.mjs';
import { closeDbQuietly, openIndexDb, pruneIndexedStepsIfNeeded, touchSessionAccess } from '../index/db.mjs';
import { syncConversationSteps } from '../index/sync.mjs';
import { decodeSqlText, sqlNulSafeText } from '../core/sqlite.mjs';
import { resolveEffectiveSearchMode, runHybridSemanticPhase } from '../semantic/hybrid.mjs';
import { searchSemanticCandidates } from '../semantic/vector.mjs';
import { appendCommonSqlFilters, buildSearchCandidate, makeRegexSnippet, makeSnippet, rankCandidates } from './rank.mjs';
import { compileSafeRegex, runRegexScanOffThread, startRegexWorkerEarly } from './regex-guard.mjs';
import { buildExpandedQueryPlan, buildRelaxedQueryPlan, extractHighlightTerms, parseSearchQueryPlan, segmentCjkForFts } from './tokenizer.mjs';

const HAS_CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC\uFF70]/u;
const JS_VERIFY_SCAN_LIMIT = 5000;
const MULTI_BRANCH_STEP_LIMIT = 20000;
const REGEX_BATCH_SIZE = 100;
const MAX_REGEX_SCAN_ROWS = 2000;
const MAX_REGEX_SCAN_CHARS = 2_000_000;
const MAX_REGEX_BLOB_BYTES = MAX_REGEX_SCAN_CHARS * 4;

const assertArg = (cond, msg) => { if (!cond) throw makeCodedError(msg, 'INVALID_ARGUMENT'); };
const assertEnum = (val, set, name) => { assertArg(typeof val === 'string' && set.has(val), `Invalid ${name}: ${val}`); return val; };
const parseBool = (val, def, name) => { const v = val ?? def; assertArg(typeof v === 'boolean', `${name} must be a boolean`); return v; };
const normLatin = (text) => segmentCjkForFts(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const stepKey = (r) => `${r.conversation_id}::${r.step_index}`;
const appendSourceRootCond = (conds, params, source) => {
  if (source !== 'all') { conds.push('EXISTS (SELECT 1 FROM sessions sess WHERE sess.conversation_id = s.conversation_id AND sess.source_root = ?)'); params.push(source); }
};

function buildFtsFromClause(hasFtsMatch, crossSession, afterStep, beforeStep, maxStepIndex) {
  if (!hasFtsMatch) return 'FROM steps s';
  const narrow = !crossSession && (
    (afterStep !== null && beforeStep !== null && beforeStep >= afterStep && beforeStep - afterStep <= 1000)
    || (afterStep === null && beforeStep !== null && beforeStep >= 0 && beforeStep <= 1000)
    || (afterStep !== null && beforeStep === null && Number.isInteger(maxStepIndex) && maxStepIndex >= afterStep && maxStepIndex - afterStep <= 1000)
  );
  return narrow ? 'FROM steps_fts JOIN steps s ON s.id = steps_fts.rowid' : 'FROM steps_fts CROSS JOIN steps s ON s.id = steps_fts.rowid';
}

function rowPassesChecks(row, singleCjkChars, longCjkGroups, isExpanded) {
  const ftsText = typeof row.fts_text === 'string' ? row.fts_text : '';
  if (singleCjkChars.some((ch) => !ftsText.includes(ch))) return false;
  if (!isExpanded || longCjkGroups.length === 0) return true;
  const padded = ` ${normLatin(ftsText)} `;
  return longCjkGroups.every((group) => group.some((term) => (
    HAS_CJK_CHAR_RE.test(term) ? ftsText.includes(term) : (normLatin(term).length > 0 && padded.includes(` ${normLatin(term)} `))
  )));
}

function countOccurrences(haystack, needle) {
  let count = 0, pos = 0;
  while (needle && (pos = haystack.indexOf(needle, pos)) !== -1) { count += 1; pos += needle.length; }
  return count;
}

export function resolveDefaultSearchMs(mode, targetKind, semCfg) {
  if (mode === 'regex') return targetKind === 'single' ? 1500 : 2000;
  return (mode === 'semantic' || mode === 'hybrid') && Number.isFinite(semCfg?.timeout_ms) ? Math.max(5000, semCfg.timeout_ms + 1000) : 5000;
}
function parseStepBound(val, name) {
  if (val === undefined) return null;
  assertArg(Number.isSafeInteger(val) && val >= 0, `${name} must be >= 0`);
  return val;
}

function parseSearchParams(params, envOpts = {}) {
  assertArg(isPlainObject(params), 'params must be a plain object');
  const hasSingle = params.conversation_id !== undefined, hasArray = params.conversation_ids !== undefined;
  assertArg(hasSingle !== hasArray, 'Provide either conversation_id or conversation_ids');

  const requestedMode = params.mode !== undefined ? assertEnum(params.mode, VALID_MODES, 'mode') : undefined;
  const resolved = resolveEffectiveSearchMode(requestedMode, envOpts);
  const mode = resolved.mode;
  const role = assertEnum(params.role ?? 'all', VALID_ROLES, 'role');
  const sort = assertEnum(params.sort ?? 'hybrid', VALID_SORTS, 'sort');
  const source = assertEnum(params.source ?? envOpts?.source ?? 'all', VALID_SOURCES, 'source');
  const expand = parseBool(params.expand, true, 'expand');
  const includeSystem = parseBool(params.include_system, false, 'include_system');
  const limit = params.limit ?? 8;
  assertArg(Number.isInteger(limit) && limit >= 1 && limit <= 20, 'limit must be an integer between 1 and 20');

  const query = params.query;
  if (mode === 'regex') compileSafeRegex(query);
  else assertArg(typeof query === 'string' && query.trim() && !query.includes('\0') && query.length <= 2000, 'query must be a non-empty string <= 2000 chars without NUL');

  let targetKind = 'single', targetIds = [], excludeId = null, workspace = null, maxSessions = 6, afterStep = null, beforeStep = null;
  if (hasSingle && params.conversation_id === '*') {
    targetKind = 'wildcard';
    assertArg(params.after_step === undefined && params.before_step === undefined, 'after_step and before_step are not supported for "*"');
    if (params.exclude_conversation_id !== undefined) excludeId = validateConversationId(params.exclude_conversation_id);
    if (params.workspace !== undefined) {
      assertArg(typeof params.workspace === 'string' && !params.workspace.includes('\0') && params.workspace.length <= 256, 'Invalid workspace');
      workspace = params.workspace.replace(/\\/g, '/').toLowerCase();
    }
    maxSessions = params.max_sessions ?? 6;
    assertArg(Number.isInteger(maxSessions) && maxSessions >= 1 && maxSessions <= 15, 'max_sessions must be 1..15');
  } else if (hasArray) {
    targetKind = 'array';
    assertArg(params.after_step === undefined && params.before_step === undefined, 'after_step and before_step are only supported for a single conversation_id');
    assertArg(Array.isArray(params.conversation_ids) && params.conversation_ids.length >= 1 && params.conversation_ids.length <= 15, 'conversation_ids must be an array of 1..15 IDs');
    targetIds = Array.from(new Set(params.conversation_ids.map((id) => validateConversationId(id))));
  } else {
    targetIds = [validateConversationId(params.conversation_id)];
    afterStep = parseStepBound(params.after_step, 'after_step');
    beforeStep = parseStepBound(params.before_step, 'before_step');
    assertArg(afterStep === null || beforeStep === null || afterStep <= beforeStep, 'after_step must be <= before_step');
  }

  const defaultMs = resolveDefaultSearchMs(mode, targetKind, resolved.semCfg);
  const rawDeadline = params.deadline_ms ?? params.deadlineMs ?? envOpts?.deadline_ms ?? envOpts?.deadlineMs;
  if (rawDeadline !== undefined) assertArg(typeof rawDeadline === 'number' && Number.isFinite(rawDeadline) && rawDeadline > 0, 'deadline_ms must be > 0');
  return {
    query, mode, semCfg: resolved.semCfg, configError: resolved.configError, role, sort, expand, includeSystem, limit, targetKind, targetIds, excludeId, source, workspace, maxSessions,
    afterStep, beforeStep, deadlineAt: Number.isFinite(envOpts?.deadlineAt) ? envOpts.deadlineAt : (Date.now() + (rawDeadline ?? defaultMs)), crossSession: targetKind !== 'single',
  };
}

function queryBranchRows(db, { selectCols, fromSql, whereSql, scoreParams, baseParams, orderByRel }, { sort, isMultiBranch, candidateLimit, branchSqlCount, hasLongCjk, bumpCount }) {
  const fetchSlice = (orderSql, cap) => db.prepare(`SELECT ${selectCols} ${fromSql} ${whereSql} ${orderSql} LIMIT ?`).all(...scoreParams, ...baseParams, cap);
  if (hasLongCjk) {
    return { rows: fetchSlice(sort === 'recent' ? 'ORDER BY s.step_index DESC' : orderByRel, JS_VERIFY_SCAN_LIMIT), partial: branchSqlCount > JS_VERIFY_SCAN_LIMIT, countedViaSql: false, branchTotal: 0 };
  }
  const canReuse = isMultiBranch && sort !== 'recent' && branchSqlCount <= JS_VERIFY_SCAN_LIMIT;
  let partial = isMultiBranch && sort !== 'recent' && branchSqlCount > JS_VERIFY_SCAN_LIMIT;
  if (isMultiBranch && !canReuse) {
    if (branchSqlCount > MULTI_BRANCH_STEP_LIMIT) partial = true;
    db.prepare(`SELECT s.conversation_id, s.step_index ${fromSql} ${whereSql} LIMIT ?`).all(...baseParams, MULTI_BRANCH_STEP_LIMIT).forEach(bumpCount);
  }
  let rows;
  if (sort === 'recent') rows = fetchSlice('ORDER BY s.step_index DESC', isMultiBranch ? Math.max(candidateLimit, 50) : candidateLimit);
  else if (sort === 'relevance' || (isMultiBranch && branchSqlCount <= JS_VERIFY_SCAN_LIMIT)) rows = fetchSlice(orderByRel, isMultiBranch ? JS_VERIFY_SCAN_LIMIT : candidateLimit);
  else {
    const localMap = new Map();
    const relRows = fetchSlice(orderByRel, isMultiBranch ? 3000 : 400);
    for (const r of relRows) localMap.set(stepKey(r), r);
    if (branchSqlCount > relRows.length) {
      for (const r of fetchSlice('ORDER BY s.step_index DESC', isMultiBranch ? 2000 : 200)) {
        const k = stepKey(r);
        if (!localMap.has(k)) localMap.set(k, r);
      }
    }
    rows = Array.from(localMap.values());
  }
  if (canReuse) rows.forEach(bumpCount);
  return { rows, partial, countedViaSql: !isMultiBranch, branchTotal: branchSqlCount };
}

function executeGlobalFtsPlan(db, targetIds, plan, opts) {
  const { role, source, includeSystem, afterStep, beforeStep, sort, candidateLimit, isExpanded, crossSession, sessionMetaById, deadlineAt } = opts;
  const highlightTerms = Array.isArray(plan?.highlightTerms) ? plan.highlightTerms : Array.from(new Set((plan?.branches ?? []).flatMap((b) => extractHighlightTerms(b?.rawBranch ?? ''))));
  const branches = plan?.branches ?? [], isMultiBranch = branches.length > 1;
  const candidateMap = new Map(), branchCountByKey = new Map(), placeholders = targetIds.map(() => '?').join(', ');
  const maxStepIndex = !crossSession ? (sessionMetaById.get(targetIds[0])?.maxStepIndex ?? -1) : -1;
  let singleBranchTotal = 0, countedViaSql = false, partial = false, ranAny = false;

  for (const branch of branches) {
    if (Date.now() >= deadlineAt) { partial = true; break; }
    if (!branch || branch.isEmpty || !branch.hasTokens) continue;
    const ftsMatch = branch.ftsMatch || null, singleCjkChars = branch.singleCjkChars ?? [];
    const cjkRuns = isExpanded ? [] : (branch.cjkRuns ?? []), longCjkGroups = isExpanded ? (branch.longCjkGroups ?? []) : [];
    if (!ftsMatch && singleCjkChars.length === 0) continue;

    const conds = [`s.conversation_id IN (${placeholders})`], baseParams = [...targetIds];
    if (ftsMatch) { conds.push('steps_fts MATCH ?'); baseParams.push(ftsMatch); }
    for (const needle of [...singleCjkChars, ...cjkRuns]) { conds.push('INSTR(COALESCE(s.fts_text, s.raw_text), ?) > 0'); baseParams.push(needle); }
    appendCommonSqlFilters(conds, baseParams, { role, includeSystem, afterStep, beforeStep }, 's');
    appendSourceRootCond(conds, baseParams, source);

    const whereSql = `WHERE ${conds.join(' AND ')}`;
    const fromSql = buildFtsFromClause(Boolean(ftsMatch), crossSession, afterStep, beforeStep, maxStepIndex);
    const scoreParams = ftsMatch ? [] : singleCjkChars;
    const scoreSelect = ftsMatch ? 'bm25(steps_fts) AS bm25_score' : `-(${singleCjkChars.map(() => "(LENGTH(COALESCE(s.fts_text, s.raw_text)) - LENGTH(REPLACE(COALESCE(s.fts_text, s.raw_text), ?, '')))").join(' + ')}) AS bm25_score`;
    const branchSqlCount = Number(db.prepare(`SELECT COUNT(*) AS cnt ${fromSql} ${whereSql}`).get(...baseParams)?.cnt ?? 0);
    if (Date.now() >= deadlineAt) { partial = true; break; }
    ranAny = true;
    if (branchSqlCount === 0) continue;

    const bumpCount = (r) => { const k = stepKey(r); branchCountByKey.set(k, (branchCountByKey.get(k) ?? 0) + 1); };
    const selectCols = `s.conversation_id, s.step_index, s.source, s.type, s.created_at, ${sqlNulSafeText('s.raw_text')} AS raw_text, ${sqlNulSafeText('COALESCE(s.fts_text, s.raw_text)')} AS fts_text, s.files_json, ${scoreSelect}`;
    const orderByRel = ftsMatch ? 'ORDER BY bm25(steps_fts) ASC, s.step_index DESC' : 'ORDER BY bm25_score ASC, s.step_index DESC';
    const fetched = queryBranchRows(db, { selectCols, fromSql, whereSql, scoreParams, baseParams, orderByRel }, { sort, isMultiBranch, candidateLimit, branchSqlCount, hasLongCjk: longCjkGroups.length > 0, bumpCount });
    if (fetched.partial) partial = true;
    if (fetched.countedViaSql) { singleBranchTotal = fetched.branchTotal; countedViaSql = true; }

    let rows = fetched.rows.map((r) => ({ ...r, raw_text: decodeSqlText(r.raw_text) ?? '', fts_text: decodeSqlText(r.fts_text) ?? '' }));
    if (longCjkGroups.length > 0) { rows = rows.filter((r) => rowPassesChecks(r, singleCjkChars, longCjkGroups, isExpanded)); rows.forEach(bumpCount); }

    const scored = rows.map((row) => ({ row, rawNeg: ftsMatch ? Math.max(0, -Number(row.bm25_score ?? 0) || 0) : singleCjkChars.reduce((acc, ch) => acc + countOccurrences(row.fts_text ?? '', ch), 0) }));
    const maxNeg = scored.reduce((m, x) => (x.rawNeg > m ? x.rawNeg : m), 0);
    for (const { row, rawNeg } of scored) {
      const key = stepKey(row), relNorm = maxNeg > 0 ? Math.min(1, rawNeg / maxNeg) : 1, existing = candidateMap.get(key);
      const rawChars = typeof row.raw_text === 'string' ? row.raw_text.length : 0;
      if (!existing) candidateMap.set(key, buildSearchCandidate({ ...row, chars: rawChars }, relNorm, makeSnippet((row.fts_text || row.raw_text), highlightTerms, 300), sessionMetaById.get(row.conversation_id)));
      else if (relNorm > existing.relNorm) existing.relNorm = relNorm;
    }
  }
  return { totalMatches: countedViaSql ? singleBranchTotal : branchCountByKey.size, partial, ranAny, candidates: Array.from(candidateMap.entries()).map(([k, item]) => ({ ...item, matchedBranches: Math.max(1, branchCountByKey.get(k) ?? 1) })) };
}

const withReadSnapshot = (db, fn) => {
  db.exec('BEGIN;');
  try { const res = fn(); db.exec('COMMIT;'); return res; }
  catch (err) { try { db.exec('ROLLBACK;'); } catch { /* ignore */ } throw err; }
};

function verifySnapshotIds(db, ids, sessionMetaById, source) {
  const stmt = db.prepare('SELECT source_root, source_file, source_dev, source_ino, indexed_offset, prefix_sha256, indexed_steps, max_step FROM sessions WHERE conversation_id = ?');
  const activeIds = [];
  let drifted = false;
  for (const cid of ids) {
    const exp = sessionMetaById.get(cid), live = stmt.get(cid);
    const genOk = live && (source === 'all' || live.source_root === source) && (!exp?.sourceRoot || (live.source_root === exp.sourceRoot && live.source_file === exp.sourceFile && (!exp.sourceDev || (live.source_dev === exp.sourceDev && live.source_ino === exp.sourceIno && Number(live.indexed_offset) === Number(exp.indexedOffset) && live.prefix_sha256 === exp.prefixSha256))));
    if (!genOk) { drifted = true; continue; }
    activeIds.push(cid);
    sessionMetaById.set(cid, { ...(exp ?? {}), totalSteps: Number(live.indexed_steps ?? 0), maxStepIndex: Number(live.max_step ?? -1) });
  }
  return { activeIds, drifted };
}

function executeGlobalRegex(db, targetIds, cfg, sessionMetaById) {
  const snapRes = withReadSnapshot(db, () => {
    const snap = verifySnapshotIds(db, targetIds, sessionMetaById, cfg.source);
    if (snap.activeIds.length === 0) return { snap, chunks: [], capped: false };
    const baseConds = [`s.conversation_id IN (${snap.activeIds.map(() => '?').join(', ')})`], baseParams = [...snap.activeIds];
    appendCommonSqlFilters(baseConds, baseParams, { role: cfg.role, includeSystem: cfg.includeSystem, afterStep: cfg.afterStep, beforeStep: cfg.beforeStep }, 's');
    appendSourceRootCond(baseConds, baseParams, cfg.source);
    const chunks = [];
    let cursorId = null, capped = false, scannedRows = 0, scannedChars = 0;
    while (Date.now() < cfg.deadlineAt && scannedRows <= MAX_REGEX_SCAN_ROWS) {
      const want = Math.min(REGEX_BATCH_SIZE, MAX_REGEX_SCAN_ROWS - scannedRows + 1);
      const conds = cursorId !== null ? [...baseConds, 's.id < ?'] : baseConds, params = cursorId !== null ? [...baseParams, cursorId] : baseParams;
      const stmt = db.prepare(`SELECT s.id, s.conversation_id, s.step_index, s.source, s.type, s.created_at, s.files_json, LENGTH(CAST(s.raw_text AS BLOB)) AS raw_bytes, LENGTH(CAST(COALESCE(s.fts_text, s.raw_text) AS BLOB)) AS fts_bytes, CASE WHEN LENGTH(CAST(s.raw_text AS BLOB)) <= ? THEN ${sqlNulSafeText('s.raw_text')} END AS raw_text, CASE WHEN LENGTH(CAST(COALESCE(s.fts_text, s.raw_text) AS BLOB)) <= ? THEN ${sqlNulSafeText('COALESCE(s.fts_text, s.raw_text)')} END AS fts_text FROM steps s WHERE ${conds.join(' AND ')} ORDER BY s.id DESC LIMIT ?`);
      const rowById = new Map(), items = [];
      let batchFetched = 0;
      for (const row of stmt.iterate(MAX_REGEX_BLOB_BYTES, MAX_REGEX_BLOB_BYTES, ...params, want)) {
        batchFetched += 1;
        if (scannedRows >= MAX_REGEX_SCAN_ROWS) { capped = true; break; }
        const rawBytes = Number(row.raw_bytes ?? 0), ftsBytes = Number(row.fts_bytes ?? rawBytes);
        if (rawBytes > MAX_REGEX_BLOB_BYTES || ftsBytes > MAX_REGEX_BLOB_BYTES || (cfg.includeSystem && row.raw_text === null) || (!cfg.includeSystem && row.fts_text === null)) { capped = true; break; }
        const rawDecoded = decodeSqlText(row.raw_text), ftsDecoded = decodeSqlText(row.fts_text);
        const searchable = cfg.includeSystem ? (rawDecoded ?? '') : (ftsDecoded ?? '');
        const rawChars = Math.max(rawDecoded ? rawDecoded.length : 0, rawBytes);
        const rowChars = Math.max(searchable.length, rawChars, ftsBytes);
        if (scannedChars + rowChars > MAX_REGEX_SCAN_CHARS) { capped = true; break; }
        cursorId = Number(row.id); scannedRows += 1; scannedChars += rowChars;
        rowById.set(cursorId, { row: { ...row, chars: rawChars }, searchable });
        items.push({ id: cursorId, step_index: Number(row.step_index), text: searchable });
      }
      if (items.length === 0) break;
      chunks.push({ items, rowById });
      if (capped || batchFetched < want) break;
    }
    return { snap, chunks, capped };
  });

  const candidates = [];
  let partial = snapRes.snap.drifted || snapRes.capped || Date.now() >= cfg.deadlineAt, totalMatches = 0, ranWorker = snapRes.chunks.length === 0 && Date.now() < cfg.deadlineAt;
  for (const { items, rowById } of snapRes.chunks) {
    if (Date.now() >= cfg.deadlineAt) { partial = true; break; }
    const scanRes = runRegexScanOffThread(items, cfg.query, cfg.deadlineAt);
    if (scanRes.timed_out) partial = true;
    if (!scanRes.timed_out || scanRes.matches.length > 0) ranWorker = true;
    for (const match of scanRes.matches) { const entry = rowById.get(match.id); if (entry) { totalMatches += 1; candidates.push(buildSearchCandidate(entry.row, 1, makeRegexSnippet(entry.searchable, match.index, match.match_len ?? 0, 300), sessionMetaById.get(entry.row.conversation_id), { matchedBranches: 1 })); } }
    if (scanRes.timed_out) break;
  }
  return { totalMatches, partial: partial || Date.now() >= cfg.deadlineAt, candidates, activeIds: ranWorker ? snapRes.snap.activeIds : [], drifted: snapRes.snap.drifted };
}

function runThreeStageFts(db, syncedIds, cfg, basePlan, sessionMetaById) {
  let matchMode = 'exact', expandedTerms = [], attemptedExpanded = [], branchesTruncated = Boolean(basePlan.branchesTruncated);
  const common = { role: cfg.role, source: cfg.source, includeSystem: cfg.includeSystem, afterStep: cfg.afterStep, beforeStep: cfg.beforeStep, sort: cfg.sort, candidateLimit: cfg.crossSession ? Math.max(cfg.limit * 4, 32) : cfg.limit, crossSession: cfg.crossSession, sessionMetaById, deadlineAt: cfg.deadlineAt };
  let execRes = executeGlobalFtsPlan(db, syncedIds, basePlan, { ...common, isExpanded: false }), partial = execRes.partial, ranAny = execRes.ranAny;

  if (execRes.totalMatches === 0 && cfg.expand && Date.now() < cfg.deadlineAt) {
    const expandedPlan = buildExpandedQueryPlan(basePlan);
    if (expandedPlan.canExpand) {
      attemptedExpanded = expandedPlan.expandedTerms;
      execRes = executeGlobalFtsPlan(db, syncedIds, expandedPlan, { ...common, isExpanded: true });
      partial = partial || execRes.partial; ranAny = ranAny || execRes.ranAny;
      if (execRes.totalMatches > 0) { matchMode = 'expanded'; expandedTerms = attemptedExpanded; }
    }
    if (execRes.totalMatches === 0 && Date.now() < cfg.deadlineAt) {
      const relaxedPlan = buildRelaxedQueryPlan(basePlan);
      if (relaxedPlan.canRelax) {
        if (relaxedPlan.truncated) branchesTruncated = true;
        execRes = executeGlobalFtsPlan(db, syncedIds, relaxedPlan, { ...common, isExpanded: false });
        partial = partial || execRes.partial; ranAny = ranAny || execRes.ranAny;
        if (execRes.totalMatches > 0) { matchMode = 'relaxed'; expandedTerms = []; }
      }
    }
  }
  if (execRes.totalMatches === 0) expandedTerms = attemptedExpanded;
  return { ...execRes, matchMode, expandedTerms, branchesTruncated, partial, ranAny };
}

function selectWildcardTargets(db, cfg, envOpts, sessionMetaById) {
  const cat = refreshSessionCatalog(db, { ...envOpts, source: cfg.source, deadlineAt: cfg.deadlineAt });
  const conds = ['is_subagent = 0', "(approx_steps > 0 OR first_prompt != '')"], sqlParams = [];
  if (cfg.source !== 'all') { conds.push('source_root = ?'); sqlParams.push(cfg.source); }
  if (cfg.excludeId) { conds.push('conversation_id != ?'); sqlParams.push(cfg.excludeId); }
  const rows = db.prepare(`SELECT conversation_id, updated_at, workspaces_json, max_step FROM sessions WHERE ${conds.join(' AND ')} ORDER BY CAST(mtime_ns AS INTEGER) DESC, conversation_id ASC`).all(...sqlParams);
  const ids = [];
  for (const row of rows) {
    if (cfg.workspace) {
      let wsList = [];
      try { wsList = JSON.parse(row.workspaces_json || '[]'); } catch { wsList = []; }
      if (!Array.isArray(wsList) || !wsList.some((w) => String(w).replace(/\\/g, '/').toLowerCase().includes(cfg.workspace))) continue;
    }
    ids.push(row.conversation_id);
    const parsedTime = Date.parse(row.updated_at);
    sessionMetaById.set(row.conversation_id, { maxStepIndex: Number(row.max_step ?? 0), updatedAtMs: Number.isFinite(parsedTime) ? parsedTime : 0, sessionRankIndex: ids.length - 1 });
    if (ids.length >= cfg.maxSessions) break;
  }
  return { ids, partial: Boolean(cat?.partial) };
}

function syncTargetSessions(db, candidateIds, cfg, envOpts, sessionMetaById) {
  const syncedIds = [], useColdGuard = cfg.targetKind === 'wildcard';
  const syncDeadlineAt = Number.isFinite(cfg.deadlineAt) && (cfg.deadlineAt - Date.now() > 400) ? cfg.deadlineAt - 250 : cfg.deadlineAt;
  let partial = false, skippedLarge = 0, anyWrite = false, lastReason = 'CONVERSATION_NOT_FOUND';

  for (let i = 0; i < candidateIds.length; i += 1) {
    if (Date.now() >= syncDeadlineAt && cfg.crossSession) { partial = true; break; }
    const cid = candidateIds[i];
    const sync = syncConversationSteps(db, cid, { ...envOpts, source: cfg.source, ...(useColdGuard ? { maxColdBytes: LARGE_COLD_SESSION_BYTES } : {}), deadlineAt: cfg.crossSession ? syncDeadlineAt : cfg.deadlineAt });
    if (!sync.found) { lastReason = sync.reason ?? lastReason; continue; }
    if (sync.did_write) anyWrite = true;
    if (sync.skipped_large) { skippedLarge += 1; partial = true; continue; }
    if (sync.stale_cache) { partial = true; if (cfg.crossSession && sync.timed_out) break; continue; }
    if (sync.timed_out) { partial = true; if (cfg.crossSession) break; }
    if (sync.partial) partial = true;
    syncedIds.push(cid);
    const prev = sessionMetaById.get(cid);
    sessionMetaById.set(cid, { maxStepIndex: sync.max_step_index ?? prev?.maxStepIndex ?? 0, updatedAtMs: prev?.updatedAtMs ?? sync.mtime_ms ?? 0, sessionRankIndex: prev?.sessionRankIndex ?? i, totalSteps: sync.total_steps ?? 0, sourceRoot: sync.source_root ?? null, sourceFile: sync.source_file ?? null, sourceDev: sync.source_dev ?? null, sourceIno: sync.source_ino ?? null, indexedOffset: sync.byte_offset ?? 0, prefixSha256: sync.prefix_sha256 ?? '' });
  }
  return { syncedIds, partial, skippedLarge, anyWrite, lastReason };
}

/** Search single, explicit array, or wildcard "*" conversations across FTS5, regex, semantic, or hybrid modes. */
export async function searchTranscripts(params, envOpts = {}) {
  const cfg = parseSearchParams(params, envOpts);
  const semCfg = cfg.semCfg;
  if (cfg.mode === 'semantic' && !semCfg?.enabled) throw makeCodedError('Semantic search is not configured (set AGY_CONTEXT_EMBEDDING_ENDPOINT)', 'SEMANTIC_NOT_CONFIGURED');
  if (cfg.mode === 'regex') startRegexWorkerEarly();

  const { db, db_path } = openIndexDb({ ...envOpts, deadlineAt: cfg.deadlineAt });
  try {
    const sessionMetaById = new Map();
    const wild = cfg.targetKind === 'wildcard' ? selectWildcardTargets(db, cfg, envOpts, sessionMetaById) : null;
    const synced = syncTargetSessions(db, wild ? wild.ids : cfg.targetIds, cfg, envOpts, sessionMetaById);
    let partial = Boolean(wild?.partial) || synced.partial;
    if (synced.syncedIds.length === 0 && cfg.targetKind !== 'wildcard' && !partial) {
      return { ok: false, found: false, reason: synced.lastReason, ...(cfg.targetKind === 'single' ? { conversation_id: cfg.targetIds[0] } : {}), mode: cfg.mode, match_mode: cfg.mode, cross_session: cfg.crossSession, sessions_searched: 0, skipped_large: synced.skippedLarge, partial, total_matches: 0, hits: [] };
    }
    let executedIds = [], matchMode = cfg.mode, expandedTerms = [], branchesTruncated = false, totalMatches = 0, candidates = [];
    let semanticDegraded = Boolean(cfg.configError), semanticError = cfg.configError;
    const semOpts = { role: cfg.role, source: cfg.source, includeSystem: cfg.includeSystem, afterStep: cfg.afterStep, beforeStep: cfg.beforeStep, sessionMetaById, deadlineAt: cfg.deadlineAt };
    if (synced.syncedIds.length > 0 && Date.now() < cfg.deadlineAt) {
      if (cfg.mode === 'regex') {
        const res = executeGlobalRegex(db, synced.syncedIds, cfg, sessionMetaById);
        executedIds = res.activeIds; totalMatches = res.totalMatches; candidates = res.candidates; partial = partial || res.partial || res.drifted;
      } else if (cfg.mode === 'semantic') {
        const snap = withReadSnapshot(db, () => verifySnapshotIds(db, synced.syncedIds, sessionMetaById, cfg.source));
        if (snap.drifted) partial = true;
        if (snap.activeIds.length > 0) { const sem = await searchSemanticCandidates(db, snap.activeIds, cfg.query, semOpts, envOpts); executedIds = sem.executed_ids ?? []; totalMatches = sem.total_matches; candidates = sem.candidates; partial = partial || sem.partial; }
      } else {
        const basePlan = parseSearchQueryPlan(cfg.query); branchesTruncated = Boolean(basePlan.branchesTruncated);
        const ftsSnap = withReadSnapshot(db, () => {
          const snap = verifySnapshotIds(db, synced.syncedIds, sessionMetaById, cfg.source);
          return snap.activeIds.length === 0 || basePlan.branches.every((b) => b.isEmpty || !b.hasTokens) ? { snap, fts: null } : { snap, fts: runThreeStageFts(db, snap.activeIds, cfg, basePlan, sessionMetaById) };
        });
        if (ftsSnap.snap.drifted) partial = true;
        if (ftsSnap.fts) {
          matchMode = ftsSnap.fts.matchMode; expandedTerms = ftsSnap.fts.expandedTerms; branchesTruncated = ftsSnap.fts.branchesTruncated;
          totalMatches = ftsSnap.fts.totalMatches; candidates = ftsSnap.fts.candidates; partial = partial || ftsSnap.fts.partial;
          if (ftsSnap.fts.ranAny) executedIds = ftsSnap.snap.activeIds;
        } else { executedIds = ftsSnap.snap.activeIds; }
        if (cfg.mode === 'hybrid') {
          const hy = await runHybridSemanticPhase(db, executedIds, cfg, candidates, totalMatches, semCfg, semOpts, envOpts);
          partial = partial || hy.partial;
          candidates = hy.candidates;
          totalMatches = hy.totalMatches;
          if (hy.matchMode) matchMode = hy.matchMode;
          if (hy.semanticDegraded) { semanticDegraded = true; semanticError = hy.semanticError; }
        }
      }
    } else if (synced.syncedIds.length > 0) partial = true;

    if (executedIds.length > 0) touchSessionAccess(db, executedIds);
    if (synced.anyWrite && Date.now() < cfg.deadlineAt) pruneIndexedStepsIfNeeded(db, db_path, { ...envOpts, protectedIds: executedIds, deadlineAt: cfg.deadlineAt });
    const hits = rankCandidates(candidates, { sort: cfg.sort, limit: cfg.limit, is_cross_session: cfg.crossSession });
    const single = !cfg.crossSession ? sessionMetaById.get(executedIds[0]) : null, targetWithheld = cfg.targetKind !== 'wildcard' && executedIds.length === 0 && partial;
    return {
      ok: !targetWithheld, found: true, ...(targetWithheld ? { reason: synced.skippedLarge > 0 ? 'TRANSCRIPT_TOO_LARGE' : 'TIMED_OUT' } : {}),
      ...(single ? { conversation_id: executedIds[0], total_steps: single.totalSteps, max_step_index: single.maxStepIndex } : (!cfg.crossSession ? { conversation_id: cfg.targetIds[0], total_steps: 0, max_step_index: -1 } : {})),
      mode: cfg.mode, match_mode: matchMode, ...(semanticDegraded ? { semantic_degraded: true, semantic_error: semanticError } : {}), ...(expandedTerms.length > 0 ? { expanded_terms: expandedTerms } : {}), ...(branchesTruncated ? { branches_truncated: true } : {}),
      cross_session: cfg.crossSession, sessions_searched: executedIds.length, skipped_large: synced.skippedLarge, partial, total_matches: totalMatches, hits,
    };
  } finally { closeDbQuietly(db); }
}

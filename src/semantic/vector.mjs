import { createHash } from 'node:crypto';
import { VALID_SOURCES, makeCodedError } from '../core/config.mjs';
import { prepareWrite } from '../core/sqlite.mjs';
import { appendCommonSqlFilters, makeSnippet, safeParseFilesJson, safeSlice } from '../search/rank.mjs';
import { extractHighlightTerms } from '../search/tokenizer.mjs';
import { embedQueryText, embedTexts, resolveSemanticConfig } from './provider.mjs';
import { makeQueryCacheKey, setCachedQueryVector } from './query-cache.mjs';

const EMBED_BATCH_SIZE = 16;
const TEXT_FETCH_CHUNK_SIZE = 50;
const TEXT_FETCH_CHUNK_CHARS = 500_000;
export const MAX_STEP_EMBED_CHARS = 2000;
const MAX_SEMANTIC_CANDIDATE_ROWS = 2000;
const MAX_SEMANTIC_SCAN_CHARS = 2_000_000;
const HYBRID_INLINE_MIN_REMAINING_MS = 800;

export const sha256Hex = (text) => createHash('sha256').update(typeof text === 'string' ? text : '', 'utf8').digest('hex');

const appendSourceCond = (conditions, params, source, alias = 's') => {
  if (source !== 'all') {
    conditions.push(`EXISTS (SELECT 1 FROM sessions sess WHERE sess.conversation_id = ${alias}.conversation_id AND sess.source_root = ?)`);
    params.push(source);
  }
};

function buildIdChunks(rows, getChars) {
  const chunks = [];
  let ids = [], chars = 0;
  for (const r of rows) {
    const c = Number(getChars(r) ?? 0);
    if (ids.length >= TEXT_FETCH_CHUNK_SIZE || (ids.length > 0 && chars + c > TEXT_FETCH_CHUNK_CHARS)) {
      chunks.push(ids); ids = []; chars = 0;
    }
    ids.push(r.id);
    chars += c;
  }
  if (ids.length > 0) chunks.push(ids);
  return chunks;
}

/** Encode a numeric vector or Float32Array into a raw little-endian Float32 Buffer for SQLite BLOB storage. */
export function encodeVectorBlob(vec) {
  if (!vec || typeof vec.length !== 'number' || vec.length === 0) throw makeCodedError('Embedding vector must be a non-empty array', 'INVALID_VECTOR');
  const f32 = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) {
    const val = Number(vec[i]);
    if (!Number.isFinite(val)) throw makeCodedError('Embedding vector contains non-finite values', 'INVALID_VECTOR');
    f32[i] = val;
  }
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

/** Decode a SQLite BLOB (Uint8Array / Buffer / ArrayBuffer) safely into an aligned Float32Array. */
export function decodeVectorBlob(blob) {
  const bytes = blob instanceof ArrayBuffer ? new Uint8Array(blob) : (ArrayBuffer.isView(blob) ? new Uint8Array(blob.buffer, blob.byteOffset, blob.byteLength) : null);
  if (!bytes) throw makeCodedError('Vector blob must be a binary buffer or typed array', 'INVALID_VECTOR_BLOB');
  if (bytes.byteLength === 0 || bytes.byteLength % 4 !== 0) throw makeCodedError('Corrupt vector blob byte length', 'INVALID_VECTOR_BLOB');
  const out = new Float32Array(bytes.byteLength / 4);
  new Uint8Array(out.buffer).set(bytes);
  return out;
}

/** Compute cosine similarity in [-1, 1] between two equal-length vectors. */
export function cosineSimilarity(a, b) {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i], y = b[i];
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!Number.isFinite(denom) || denom <= 0) return 0;
  const sim = dot / denom;
  return sim > 1 ? 1 : (sim < -1 ? -1 : sim);
}

const matchesSessionGen = (live, exp, source) => Boolean(live && (source === 'all' || live.source_root === source) && (!exp?.sourceRoot || (live.source_root === exp.sourceRoot && live.source_file === exp.sourceFile && (!exp.sourceDev || (live.source_dev === exp.sourceDev && live.source_ino === exp.sourceIno && Number(live.indexed_offset) === Number(exp.indexedOffset) && live.prefix_sha256 === exp.prefixSha256)))));

export function upsertStepEmbeddings(db, items, vectors, model, dims, source = 'all', endpointScope = '', sessionMetaById = null) {
  const persistedIds = new Set();
  db.exec('BEGIN IMMEDIATE;');
  try {
    if (endpointScope && (db.prepare('SELECT value FROM meta WHERE key = ?').get(`embedding_endpoint:${model}`)?.value ?? null) !== endpointScope) {
      db.exec('ROLLBACK;'); return { persistedIds, scopeChanged: true };
    }
    const cids = [...new Set(items.map((x) => x.row.conversation_id))], validCids = new Set();
    if (cids.length > 0) {
      for (const s of db.prepare(`SELECT conversation_id, source_root, source_file, source_dev, source_ino, indexed_offset, prefix_sha256 FROM sessions WHERE conversation_id IN (${cids.map(() => '?').join(', ')})`).all(...cids)) {
        if (matchesSessionGen(s, sessionMetaById?.get(s.conversation_id), source)) validCids.add(s.conversation_id);
      }
    }
    const checkConds = ['s.id = ?', 's.conversation_id = ?', 's.step_index = ?'], checkTail = [];
    appendSourceCond(checkConds, checkTail, source, 's');
    const checkStepStmt = db.prepare(`SELECT s.raw_text FROM steps s WHERE ${checkConds.join(' AND ')}`);
    const upsertStmt = prepareWrite(db, 'INSERT INTO step_embeddings (step_id, model, dims, vec) VALUES (?, ?, ?, ?) ON CONFLICT(step_id) DO UPDATE SET model = excluded.model, dims = excluded.dims, vec = excluded.vec');
    for (let i = 0; i < items.length; i += 1) {
      const { row, text_sha256 } = items[i];
      if (!validCids.has(row.conversation_id)) continue;
      const liveRow = checkStepStmt.get(row.id, row.conversation_id, row.step_index, ...checkTail);
      if (!liveRow || sha256Hex(liveRow.raw_text) !== text_sha256) continue;
      upsertStmt.run(row.id, model, dims, encodeVectorBlob(vectors[i])); persistedIds.add(row.id);
    }
    db.exec('COMMIT;'); return { persistedIds, scopeChanged: false };
  } catch (err) { try { db.exec('ROLLBACK;'); } catch { /* ignore */ } throw err; }
}

export function normalizeEndpointScope(endpoint, dimensions = null, scopeOpts = null) {
  const parts = [];
  if (Number.isInteger(dimensions)) parts.push(`dims=${dimensions}`);
  const pit = typeof scopeOpts?.passage_input_type === 'string' ? scopeOpts.passage_input_type.trim() : '';
  const tr = typeof scopeOpts?.truncate === 'string' ? scopeOpts.truncate.trim() : '';
  if (pit) parts.push(`it=${encodeURIComponent(pit)}`);
  if (tr) parts.push(`tr=${encodeURIComponent(tr)}`);
  const suffix = parts.length > 0 ? `#${parts.join('&')}` : '';
  try { const u = new URL(endpoint); return sha256Hex(`${u.origin}${u.pathname}${u.search}${suffix}`); }
  catch { return endpoint ? sha256Hex(`${String(endpoint)}${suffix}`) : ''; }
}

export function ensureEndpointCacheScope(db, model, endpoint, dimensions = null, scopeOpts = null) {
  const scopeVal = normalizeEndpointScope(endpoint, dimensions, scopeOpts);
  if (!scopeVal) return '';
  const key = `embedding_endpoint:${model}`;
  const cur = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
  if (cur === scopeVal) return scopeVal;
  db.exec('BEGIN IMMEDIATE;');
  try {
    const live = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
    if (live && live !== scopeVal) prepareWrite(db, 'DELETE FROM step_embeddings WHERE model = ?').run(model);
    if (live !== scopeVal) prepareWrite(db, 'INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run(key, scopeVal);
    db.exec('COMMIT;');
    return scopeVal;
  } catch (err) {
    try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
    throw err;
  }
}

function loadCandidateMeta(db, ids, { role, source, includeSystem, afterStep, beforeStep, hybridMode = false }, model, queryDims) {
  const conditions = [`s.conversation_id IN (${ids.map(() => '?').join(', ')})`];
  const filterParams = [...ids];
  appendCommonSqlFilters(conditions, filterParams, { role, includeSystem, afterStep, beforeStep }, 's');
  appendSourceCond(conditions, filterParams, source, 's');
  if (hybridMode && role === 'all' && !includeSystem) conditions.push("(s.type IN ('USER_INPUT', 'PLANNER_RESPONSE', 'ERROR_MESSAGE') OR se.vec IS NOT NULL)");

  const stmt = db.prepare(
    `SELECT s.id, s.conversation_id, s.step_index, s.source, s.type, s.created_at,
            s.files_json, LENGTH(s.raw_text) AS chars,
            MAX(LENGTH(CAST(s.raw_text AS BLOB)), LENGTH(CAST(COALESCE(s.fts_text, '') AS BLOB))) AS scan_bytes,
            se.model AS emb_model, se.dims AS emb_dims, se.vec AS emb_vec
     FROM steps s
     LEFT JOIN step_embeddings se ON se.step_id = s.id AND se.model = ?
     WHERE ${conditions.join(' AND ')}
     ORDER BY s.step_index DESC, s.id DESC
     LIMIT ?`
  );

  const metaRows = [];
  const vectorByStepId = new Map();
  let partial = false, scannedBytes = 0, hasMissing = false;

  for (const row of stmt.iterate(model, ...filterParams, MAX_SEMANTIC_CANDIDATE_ROWS + 1)) {
    if (metaRows.length >= MAX_SEMANTIC_CANDIDATE_ROWS) { partial = true; break; }
    const rowBytes = Number(row.scan_bytes ?? 0);
    if (scannedBytes + rowBytes > MAX_SEMANTIC_SCAN_CHARS) { partial = true; break; }
    scannedBytes += rowBytes;

    let cachedOk = false;
    if (row.emb_vec && row.emb_model === model && Number(row.emb_dims) === queryDims) {
      try {
        const decoded = decodeVectorBlob(row.emb_vec);
        if (decoded.length === queryDims) { vectorByStepId.set(row.id, decoded); cachedOk = true; }
      } catch { /* re-embed corrupt cached blob */ }
    }
    if (!cachedOk) hasMissing = true;
    row.emb_vec = null;
    metaRows.push(row);
  }
  return { metaRows, vectorByStepId, partial, hasMissing };
}

/** Atomically verify endpoint scope + session generation and load candidate vectors & missing texts in one SQLite snapshot. */
export function loadScopedCandidates(db, ids, filters, model, queryDims, endpointScope = '', sessionMetaById = null) {
  db.exec('BEGIN;');
  try {
    if (endpointScope && (db.prepare('SELECT value FROM meta WHERE key = ?').get(`embedding_endpoint:${model}`)?.value ?? null) !== endpointScope) {
      db.exec('COMMIT;'); return { metaRows: [], vectorByStepId: new Map(), partial: true, hasMissing: false, scopeChanged: true, missingLoaded: null, activeIds: [] };
    }
    const activeIds = [];
    if (ids.length > 0) {
      const rowsByCid = new Map(db.prepare(`SELECT conversation_id, source_root, source_file, source_dev, source_ino, indexed_offset, prefix_sha256 FROM sessions WHERE conversation_id IN (${ids.map(() => '?').join(', ')})`).all(...ids).map((s) => [s.conversation_id, s]));
      for (const cid of ids) if (matchesSessionGen(rowsByCid.get(cid), sessionMetaById?.get(cid), filters.source)) activeIds.push(cid);
    }
    const genDrifted = activeIds.length < ids.length;
    if (activeIds.length === 0) { db.exec('COMMIT;'); return { metaRows: [], vectorByStepId: new Map(), partial: true, hasMissing: false, scopeChanged: false, missingLoaded: null, activeIds: [] }; }
    const res = loadCandidateMeta(db, activeIds, filters, model, queryDims);
    const missingLoaded = res.hasMissing ? loadMissingAndHashes(db, res.metaRows, res.vectorByStepId, filters.source) : null;
    db.exec('COMMIT;');
    return { ...res, partial: res.partial || genDrifted, scopeChanged: false, missingLoaded, activeIds };
  } catch (err) { try { db.exec('ROLLBACK;'); } catch { /* ignore */ } throw err; }
}

function loadMissingAndHashes(db, metaRows, vectorByStepId, source) {
  const rowById = new Map(metaRows.map((r) => [r.id, r])), rawShaById = new Map(), keptIds = new Set(), missingRows = [];
  let fetchedBytes = 0, charCapHit = false;
  for (const idChunk of buildIdChunks(metaRows, (r) => r.scan_bytes)) {
    const conds = [`s.id IN (${idChunk.map(() => '?').join(', ')})`], params = [...idChunk];
    appendSourceCond(conds, params, source, 's');
    const sql = `SELECT s.id, LENGTH(CAST(s.raw_text AS BLOB)) AS raw_bytes, LENGTH(CAST(COALESCE(NULLIF(s.fts_text, ''), s.raw_text) AS BLOB)) AS text_bytes, CASE WHEN LENGTH(CAST(s.raw_text AS BLOB)) <= ? THEN s.raw_text END AS raw_text, CASE WHEN LENGTH(CAST(COALESCE(NULLIF(s.fts_text, ''), s.raw_text) AS BLOB)) <= ? THEN COALESCE(NULLIF(s.fts_text, ''), s.raw_text) END AS fts_text FROM steps s WHERE ${conds.join(' AND ')} ORDER BY s.step_index DESC, s.id DESC`;
    for (const tr of db.prepare(sql).all(MAX_SEMANTIC_SCAN_CHARS, MAX_SEMANTIC_SCAN_CHARS, ...params)) {
      const rawLen = typeof tr.raw_text === 'string' ? tr.raw_text.length : 0, text = typeof tr.fts_text === 'string' ? tr.fts_text : '';
      const rowCost = Math.max(Number(tr.raw_bytes ?? 0), Number(tr.text_bytes ?? 0), rawLen, text.length);
      if (tr.raw_text === null || tr.fts_text === null || fetchedBytes + rowCost > MAX_SEMANTIC_SCAN_CHARS) { charCapHit = true; break; }
      fetchedBytes += rowCost; keptIds.add(tr.id);
      const metaRow = rowById.get(tr.id);
      if (metaRow) metaRow.chars = rawLen;
      const textSha = sha256Hex(tr.raw_text);
      rawShaById.set(tr.id, textSha);
      if (!vectorByStepId.has(tr.id) && text.trim().length > 0) missingRows.push({ row: metaRow, text: safeSlice(text, 0, MAX_STEP_EMBED_CHARS), text_sha256: textSha });
    }
    if (charCapHit) break;
  }
  return { rawShaById, missingRows, keptIds, charCapHit };
}

function fetchVerifiedSnippets(db, scored, { source, model, dims, endpointScope, vectorByStepId, sessionMetaById, didAsyncEmbed, rawShaById }) {
  db.exec('BEGIN;');
  try {
    if (endpointScope && (db.prepare('SELECT value FROM meta WHERE key = ?').get(`embedding_endpoint:${model}`)?.value ?? null) !== endpointScope) {
      db.exec('COMMIT;'); return { snippetById: new Map(), partial: true };
    }
    const rows = scored.map((x) => x.row), cids = [...new Set(rows.map((r) => r.conversation_id))], validCids = new Set();
    let partial = false;
    if (cids.length > 0) {
      for (const s of db.prepare(`SELECT conversation_id, source_root, source_file, source_dev, source_ino, indexed_offset, prefix_sha256 FROM sessions WHERE conversation_id IN (${cids.map(() => '?').join(', ')})`).all(...cids)) {
        if (matchesSessionGen(s, sessionMetaById?.get(s.conversation_id), source)) validCids.add(s.conversation_id);
      }
      if (validCids.size !== cids.length) partial = true;
    }
    const eligible = rows.filter((r) => validCids.has(r.conversation_id)), rowById = new Map(eligible.map((r) => [r.id, r])), snippetById = new Map();
    let fetchedBytes = 0;
    for (const idChunk of buildIdChunks(eligible, (r) => r.scan_bytes)) {
      const conds = [`s.id IN (${idChunk.map(() => '?').join(', ')})`], params = [...idChunk];
      appendSourceCond(conds, params, source, 's');
      const sql = `SELECT s.id, s.conversation_id, s.step_index, e.vec, LENGTH(CAST(s.raw_text AS BLOB)) AS raw_bytes, LENGTH(CAST(COALESCE(NULLIF(s.fts_text, ''), s.raw_text) AS BLOB)) AS text_bytes, CASE WHEN LENGTH(CAST(s.raw_text AS BLOB)) <= ? THEN s.raw_text END AS raw_text, CASE WHEN LENGTH(CAST(COALESCE(NULLIF(s.fts_text, ''), s.raw_text) AS BLOB)) <= ? THEN COALESCE(NULLIF(s.fts_text, ''), s.raw_text) END AS fts_text FROM steps s LEFT JOIN step_embeddings e ON e.step_id = s.id AND e.model = ? AND e.dims = ? WHERE ${conds.join(' AND ')}`;
      for (const r of db.prepare(sql).all(MAX_SEMANTIC_SCAN_CHARS, MAX_SEMANTIC_SCAN_CHARS, model, dims, ...params)) {
        const metaRow = rowById.get(r.id), expVec = vectorByStepId.get(r.id);
        if (!metaRow || !expVec || r.conversation_id !== metaRow.conversation_id || Number(r.step_index) !== Number(metaRow.step_index) || !r.vec) { partial = true; continue; }
        const rawBlob = ArrayBuffer.isView(r.vec) ? Buffer.from(r.vec.buffer, r.vec.byteOffset, r.vec.byteLength) : (r.vec instanceof ArrayBuffer ? Buffer.from(r.vec) : null);
        if (!rawBlob || Buffer.compare(rawBlob, Buffer.from(expVec.buffer, expVec.byteOffset, expVec.byteLength)) !== 0) { partial = true; continue; }
        if (didAsyncEmbed && rawShaById.has(r.id) && (typeof r.raw_text !== 'string' || sha256Hex(r.raw_text) !== rawShaById.get(r.id))) { partial = true; continue; }
        const rawLen = typeof r.raw_text === 'string' ? r.raw_text.length : 0, text = typeof r.fts_text === 'string' ? r.fts_text : '';
        const cost = Math.max(Number(r.raw_bytes ?? 0), Number(r.text_bytes ?? 0), rawLen, text.length);
        if (r.raw_text === null || r.fts_text === null || fetchedBytes + cost > MAX_SEMANTIC_SCAN_CHARS) { partial = true; break; }
        fetchedBytes += cost; metaRow.chars = rawLen; snippetById.set(r.id, text);
      }
    }
    if (snippetById.size !== rows.length) partial = true;
    db.exec('COMMIT;'); return { snippetById, partial };
  } catch (err) { try { db.exec('ROLLBACK;'); } catch { /* ignore */ } throw err; }
}

/**
 * Search target conversations semantically, lazily computing and caching missing
 * Float32Array embeddings in `step_embeddings` within `deadlineAt`.
 */
export async function searchSemanticCandidates(db, targetConversationIds, queryText, opts = {}, envOpts = {}) {
  const config = resolveSemanticConfig(envOpts);
  if (!config.enabled) {
    throw makeCodedError('Semantic search is not configured (set AGY_CONTEXT_EMBEDDING_ENDPOINT)', 'SEMANTIC_NOT_CONFIGURED');
  }

  const ids = Array.isArray(targetConversationIds) ? targetConversationIds.filter(Boolean) : [];
  if (ids.length === 0) return { candidates: [], total_matches: 0, partial: false };

  const source = opts.source ?? envOpts?.source ?? 'all';
  if (typeof source !== 'string' || !VALID_SOURCES.has(source)) {
    throw makeCodedError(`Invalid source: ${source}`, 'INVALID_ARGUMENT');
  }

  const deadlineAt = Number.isFinite(opts.deadlineAt) ? opts.deadlineAt : Infinity;
  if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) return { candidates: [], total_matches: 0, partial: true, executed_ids: [] };

  const role = opts.role ?? 'all', includeSystem = Boolean(opts.includeSystem ?? opts.include_system);
  const afterStep = opts.afterStep ?? opts.after_step ?? null, beforeStep = opts.beforeStep ?? opts.before_step ?? null;
  const sessionMetaById = opts.sessionMetaById instanceof Map ? opts.sessionMetaById : null;
  const hybridMode = Boolean(opts.hybridMode);
  const maxInlineBatches = Number.isInteger(opts.maxInlineBatches) ? opts.maxInlineBatches : (hybridMode ? 2 : Infinity);
  const minScore = Number.isFinite(opts.minScore) ? opts.minScore : (config.min_score ?? 0);

  let queryVec, queryFromCache = false;
  try {
    const qRes = await embedQueryText(queryText, config, deadlineAt, { bypassCache: opts.bypassQueryCache });
    queryVec = qRes.vec; queryFromCache = qRes.fromCache;
  } catch (err) {
    if (err?.code === 'EMBEDDING_TIMEOUT' || (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt)) {
      return { candidates: [], total_matches: 0, partial: true, timed_out: true, executed_ids: [] };
    }
    throw err;
  }
  const queryDims = queryVec.length, endpointScope = ensureEndpointCacheScope(db, config.model, config.endpoint, config.dimensions, config);
  let { metaRows, vectorByStepId, partial, hasMissing, scopeChanged, missingLoaded, activeIds } = loadScopedCandidates(db, ids, { role, source, includeSystem, afterStep, beforeStep, hybridMode }, config.model, queryDims, endpointScope, sessionMetaById);
  if (scopeChanged || activeIds.length === 0) return { candidates: [], total_matches: 0, partial: true, executed_ids: [] };

  let rawShaById = new Map(), didAsyncEmbed = false, newlyEmbedded = 0, uncachedSkipped = 0;
  if (hasMissing && missingLoaded) {
    rawShaById = missingLoaded.rawShaById;
    if (missingLoaded.charCapHit) { partial = true; metaRows = metaRows.filter((r) => missingLoaded.keptIds.has(r.id)); }
    const missingRows = hybridMode && role === 'all' ? missingLoaded.missingRows.filter((m) => m.row?.type !== 'GENERIC') : missingLoaded.missingRows;
    if (missingRows.length < missingLoaded.missingRows.length) uncachedSkipped += missingLoaded.missingRows.length - missingRows.length;
    for (let i = 0, batchIdx = 0; i < missingRows.length; i += EMBED_BATCH_SIZE, batchIdx += 1) {
      const remMs = Number.isFinite(deadlineAt) ? deadlineAt - Date.now() : Infinity;
      if (batchIdx >= maxInlineBatches || remMs <= 0 || (hybridMode && remMs < HYBRID_INLINE_MIN_REMAINING_MS)) {
        uncachedSkipped += missingRows.length - i; partial = true; break;
      }
      const batch = missingRows.slice(i, i + EMBED_BATCH_SIZE);
      let vecs;
      try {
        didAsyncEmbed = true;
        vecs = await embedTexts(batch.map((b) => b.text), config, deadlineAt);
      } catch (err) {
        if (err?.code === 'EMBEDDING_TIMEOUT' || (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt)) { partial = true; break; }
        if (err?.statusCode === 422) { uncachedSkipped += batch.length; partial = true; continue; }
        throw err;
      }
      const validItems = [], validVecs = [];
      for (let j = 0; j < batch.length; j += 1) {
        const vec = vecs[j];
        if (!vec || vec.length !== queryDims) throw makeCodedError(`Embedding dimension mismatch: expected ${queryDims}, got ${vec?.length ?? 0}`, 'EMBEDDING_DIMENSION_MISMATCH');
        validItems.push(batch[j]); validVecs.push(new Float32Array(vec));
      }
      if (validItems.length > 0) {
        const up = upsertStepEmbeddings(db, validItems, validVecs, config.model, queryDims, source, endpointScope, sessionMetaById);
        if (up.scopeChanged) { partial = true; break; }
        newlyEmbedded += up.persistedIds.size;
        for (let j = 0; j < validItems.length; j += 1) if (up.persistedIds.has(validItems[j].row.id)) vectorByStepId.set(validItems[j].row.id, validVecs[j]);
      }
    }
  }

  let scored = [];
  for (const row of metaRows) {
    const vec = vectorByStepId.get(row.id);
    if (!vec) continue;
    const sim = cosineSimilarity(queryVec, vec);
    if (sim > 0 && sim >= minScore) scored.push({ row, sim });
  }
  scored.sort((a, b) => (b.sim !== a.sim ? b.sim - a.sim : Number(b.row.step_index) - Number(a.row.step_index)));
  if (hybridMode) scored = scored.slice(0, Math.max((opts.limit ?? 8) * 6, 48));

  let snippetById = new Map();
  if (scored.length > 0) {
    const fetched = fetchVerifiedSnippets(db, scored, { source, model: config.model, dims: queryDims, endpointScope, vectorByStepId, sessionMetaById, didAsyncEmbed, rawShaById });
    snippetById = fetched.snippetById;
    if (fetched.partial) partial = true;
  }
  const verified = scored.filter(({ row }) => snippetById.has(row.id));
  const maxSim = verified[0]?.sim ?? 0;
  const highlightTerms = extractHighlightTerms(queryText);
  const candidates = [];
  for (const { row, sim } of verified) {
    const meta = sessionMetaById?.get(row.conversation_id);
    candidates.push({
      conversation_id: row.conversation_id,
      step_index: Number(row.step_index),
      source: row.source,
      type: row.type,
      created_at: row.created_at,
      chars: Number(row.chars ?? 0),
      relNorm: maxSim > 0 ? Math.min(1, sim / maxSim) : 0,
      semantic_score: Number(sim.toFixed(6)),
      matchedBranches: 1,
      snippet: makeSnippet(snippetById.get(row.id), highlightTerms, 300),
      files: safeParseFilesJson(row.files_json),
      maxStepIndex: meta?.maxStepIndex ?? Number(row.step_index),
      updatedAtMs: meta?.updatedAtMs ?? 0,
      sessionRankIndex: meta?.sessionRankIndex ?? 0,
    });
  }

  if (!queryFromCache && !opts.bypassQueryCache) {
    setCachedQueryVector(makeQueryCacheKey(config, queryText), queryVec);
  }
  return { candidates, total_matches: candidates.length, partial, timed_out: false, executed_ids: activeIds, newly_embedded: newlyEmbedded, uncached_skipped: uncachedSkipped };
}

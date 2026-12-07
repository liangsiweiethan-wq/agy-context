import { statSync } from 'node:fs';
import { clampInt, makeCodedError, VALID_SOURCES } from '../core/config.mjs';
import { validateConversationId } from '../core/paths.mjs';
import { refreshSessionCatalog } from '../index/catalog.mjs';
import { closeDbQuietly, openIndexDb, openIndexDbReadOnly } from '../index/db.mjs';
import { syncConversationSteps } from '../index/sync.mjs';
import { safeSlice } from '../search/rank.mjs';
import { embedTexts, resolveSemanticConfig } from './provider.mjs';
import { ensureEndpointCacheScope, MAX_STEP_EMBED_CHARS, normalizeEndpointScope, sha256Hex, upsertStepEmbeddings } from './vector.mjs';

const CORE_TYPES_SQL = "s.type IN ('USER_INPUT', 'PLANNER_RESPONSE', 'ERROR_MESSAGE')";
const RETRYABLE_HTTP = (err) => err?.statusCode === 429 || (err?.statusCode >= 500 && err?.statusCode < 600) || err?.code === 'EMBEDDING_TIMEOUT';
const sleepMs = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

/** Read-only summary of indexed sessions, core turns, cached embeddings, and DB size. */
export function inspectEmbeddingStats(envOpts = {}) {
  const opened = openIndexDbReadOnly(envOpts);
  if (!opened) return { ok: false, exists: false, sessions: 0, main_sessions: 0, total_steps: 0, non_noise_steps: 0, core_turns: 0, cached_embeddings: 0, by_model_dims: [], db_size_mb: 0 };
  const { db, db_path } = opened;
  try {
    const sess = db.prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN is_subagent = 0 THEN 1 ELSE 0 END) AS main_cnt FROM sessions').get();
    const steps = db.prepare(`SELECT COUNT(*) AS total, SUM(CASE WHEN s.is_noise = 0 THEN 1 ELSE 0 END) AS non_noise, SUM(CASE WHEN s.is_noise = 0 AND ${CORE_TYPES_SQL} THEN 1 ELSE 0 END) AS core_turns FROM steps s`).get();
    const embTotal = db.prepare('SELECT COUNT(*) AS cnt FROM step_embeddings').get();
    const byModel = db.prepare('SELECT model, dims, COUNT(*) AS count FROM step_embeddings GROUP BY model, dims ORDER BY count DESC').all();
    let dbBytes = 0;
    try { dbBytes = statSync(db_path).size; } catch { /* best-effort */ }
    return {
      ok: true,
      exists: true,
      db_path,
      sessions: Number(sess?.total ?? 0),
      main_sessions: Number(sess?.main_cnt ?? 0),
      total_steps: Number(steps?.total ?? 0),
      non_noise_steps: Number(steps?.non_noise ?? 0),
      core_turns: Number(steps?.core_turns ?? 0),
      cached_embeddings: Number(embTotal?.cnt ?? 0),
      by_model_dims: byModel.map((r) => ({ model: r.model, dims: Number(r.dims), count: Number(r.count) })),
      db_size_mb: Number((dbBytes / (1024 * 1024)).toFixed(2)),
    };
  } finally {
    closeDbQuietly(db);
  }
}

function selectTargetSessions(db, { conversationId, source, recent, all }) {
  if (conversationId) {
    const cid = validateConversationId(conversationId);
    const row = db.prepare('SELECT conversation_id, source_root FROM sessions WHERE conversation_id = ?').get(cid);
    if (!row || (source !== 'all' && row.source_root !== source)) return [];
    return [cid];
  }
  const conds = ['is_subagent = 0', "(approx_steps > 0 OR first_prompt != '')"];
  const params = [];
  if (source !== 'all') { conds.push('source_root = ?'); params.push(source); }
  const limitSql = all ? '' : 'LIMIT ?';
  if (!all) params.push(recent);
  return db.prepare(`SELECT conversation_id FROM sessions WHERE ${conds.join(' AND ')} ORDER BY CAST(mtime_ns AS INTEGER) DESC, conversation_id ASC ${limitSql}`).all(...params).map((r) => r.conversation_id);
}

function selectMissingSteps(db, syncedIds, { model, dims, includeTools, maxSteps, scopeChanged = false }) {
  if (syncedIds.length === 0 || maxSteps <= 0) return { alreadyCached: 0, missing: [] };
  const ph = syncedIds.map(() => '?').join(', ');
  const typeClause = includeTools ? '' : ` AND ${CORE_TYPES_SQL}`;
  const nonEmptyClause = " AND trim(COALESCE(NULLIF(s.fts_text, ''), s.raw_text, '')) != ''";
  const dimsJoin = Number.isInteger(dims) ? ' AND se.dims = ?' : '';
  const dimsParams = Number.isInteger(dims) ? [dims] : [];
  const cachedRow = scopeChanged
    ? { cnt: 0 }
    : db.prepare(`SELECT COUNT(*) AS cnt FROM steps s JOIN step_embeddings se ON se.step_id = s.id AND se.model = ?${dimsJoin} WHERE s.conversation_id IN (${ph}) AND s.is_noise = 0${typeClause}${nonEmptyClause}`).get(model, ...dimsParams, ...syncedIds);
  const joinSql = scopeChanged ? '' : `LEFT JOIN step_embeddings se ON se.step_id = s.id AND se.model = ?${dimsJoin}`;
  const whereExtra = scopeChanged ? '' : ' AND se.step_id IS NULL';
  const rows = db.prepare(`
    SELECT s.id, s.conversation_id, s.step_index, s.raw_text, COALESCE(NULLIF(s.fts_text, ''), s.raw_text) AS text_val
    FROM steps s
    JOIN sessions sess ON sess.conversation_id = s.conversation_id
    ${joinSql}
    WHERE s.conversation_id IN (${ph}) AND s.is_noise = 0${typeClause}${nonEmptyClause}${whereExtra}
    ORDER BY CAST(sess.mtime_ns AS INTEGER) DESC, s.step_index DESC, s.id DESC
    LIMIT ?
  `).all(...(scopeChanged ? [] : [model, ...dimsParams]), ...syncedIds, maxSteps);
  const missing = [];
  for (const r of rows) {
    const raw = typeof r.raw_text === 'string' ? r.raw_text : '';
    const txt = typeof r.text_val === 'string' ? r.text_val.trim() : '';
    if (!txt) continue;
    missing.push({
      row: { id: Number(r.id), conversation_id: r.conversation_id, step_index: Number(r.step_index) },
      text: safeSlice(txt, 0, MAX_STEP_EMBED_CHARS),
      text_sha256: sha256Hex(raw),
    });
  }
  return { alreadyCached: Number(cachedRow?.cnt ?? 0), missing };
}

async function embedBatchWithRetry(texts, config, { maxRetries, delayMs }) {
  let attempt = 0;
  while (true) {
    try {
      return await embedTexts(texts, config);
    } catch (err) {
      if (!RETRYABLE_HTTP(err) || attempt >= maxRetries) throw err;
      const wait = Math.max(150, delayMs) * (2 ** attempt);
      attempt += 1;
      await sleepMs(wait);
    }
  }
}

/** Incrementally pre-embed recent or targeted session steps into `step_embeddings`. */
export async function warmupEmbeddings(opts = {}, envOpts = {}) {
  const t0 = Date.now();
  const config = resolveSemanticConfig(envOpts);
  if (!config.enabled) throw makeCodedError('Semantic embedding endpoint is not configured', 'SEMANTIC_NOT_CONFIGURED');

  const source = opts.source ?? envOpts?.source ?? 'all';
  if (typeof source !== 'string' || !VALID_SOURCES.has(source)) throw makeCodedError(`Invalid source: ${source}`, 'INVALID_ARGUMENT');

  const recent = clampInt(opts.recent, 1, 2000, 30);
  const all = Boolean(opts.all);
  const includeTools = Boolean(opts.includeTools ?? opts.include_tools);
  const batchSize = clampInt(opts.batchSize ?? opts.batch_size, 1, 32, 16);
  const maxSteps = clampInt(opts.maxSteps ?? opts.max_steps, 1, 50000, 4000);
  const delayMs = clampInt(opts.delayMs ?? opts.delay_ms, 0, 10000, 150);
  const maxRetries = clampInt(opts.maxRetries ?? opts.max_retries, 0, 6, 3);
  const dryRun = Boolean(opts.dryRun ?? opts.dry_run);
  const pruneStaleDims = Boolean(opts.pruneStaleDims ?? opts.prune_stale_dims);
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;

  const { db, db_path } = openIndexDb(envOpts);
  try {
    refreshSessionCatalog(db, { ...envOpts, source });
    const targetIds = selectTargetSessions(db, { conversationId: opts.conversationId ?? opts.conversation_id ?? null, source, recent, all });
    const syncedIds = [], sessionMetaById = new Map();
    for (const cid of targetIds) {
      const sync = syncConversationSteps(db, cid, { ...envOpts, source });
      if (!sync.found || sync.skipped_large) continue;
      syncedIds.push(cid);
      sessionMetaById.set(cid, {
        sourceRoot: sync.source_root ?? null,
        sourceFile: sync.source_file ?? null,
        sourceDev: sync.source_dev ?? null,
        sourceIno: sync.source_ino ?? null,
        indexedOffset: sync.byte_offset ?? 0,
        prefixSha256: sync.prefix_sha256 ?? '',
      });
    }

    if (dryRun) {
      const nextScope = normalizeEndpointScope(config.endpoint, config.dimensions);
      const curScope = db.prepare('SELECT value FROM meta WHERE key = ?').get(`embedding_endpoint:${config.model}`)?.value ?? null;
      const scopeChanged = Boolean(curScope && nextScope && curScope !== nextScope);
      const staleCnt = Number.isInteger(config.dimensions)
        ? Number(db.prepare('SELECT COUNT(*) AS cnt FROM step_embeddings WHERE model = ? AND dims != ?').get(config.model, config.dimensions)?.cnt ?? 0)
        : 0;
      const { alreadyCached, missing } = selectMissingSteps(db, syncedIds, { model: config.model, dims: config.dimensions, includeTools, maxSteps, scopeChanged });
      const estBytesPerVec = Number.isInteger(config.dimensions) ? config.dimensions * 4 : 4096 * 4;
      return {
        ok: true,
        dry_run: true,
        model: config.model,
        dims: config.dimensions ?? null,
        sessions_targeted: syncedIds.length,
        steps_already_cached: alreadyCached,
        steps_to_embed: missing.length,
        stale_dim_rows: staleCnt,
        estimated_mb: Number(((missing.length * estBytesPerVec) / (1024 * 1024)).toFixed(2)),
      };
    }

    const endpointScope = ensureEndpointCacheScope(db, config.model, config.endpoint, config.dimensions);
    let prunedStaleDims = 0;
    if (pruneStaleDims && Number.isInteger(config.dimensions)) {
      prunedStaleDims = Number(db.prepare('DELETE FROM step_embeddings WHERE model = ? AND dims != ?').run(config.model, config.dimensions)?.changes ?? 0);
    }

    const { alreadyCached, missing } = selectMissingSteps(db, syncedIds, { model: config.model, dims: config.dimensions, includeTools, maxSteps });

    let stepsEmbedded = 0, stepsFailed = 0, resolvedDims = config.dimensions ?? null, lastError = null;
    for (let i = 0; i < missing.length; i += batchSize) {
      const batch = missing.slice(i, i + batchSize);
      try {
        const vecs = await embedBatchWithRetry(batch.map((b) => b.text), config, { maxRetries, delayMs });
        const dims = vecs[0]?.length ?? 0;
        if (!resolvedDims && dims > 0) resolvedDims = dims;
        const validItems = [], validVecs = [];
        for (let j = 0; j < batch.length; j += 1) {
          const v = vecs[j];
          if (v && v.length === resolvedDims) { validItems.push(batch[j]); validVecs.push(new Float32Array(v)); }
        }
        if (validItems.length > 0) {
          const up = upsertStepEmbeddings(db, validItems, validVecs, config.model, resolvedDims, source, endpointScope, sessionMetaById);
          if (up.scopeChanged) {
            stepsFailed += batch.length;
            lastError = 'ENDPOINT_SCOPE_CHANGED';
            break;
          }
          stepsEmbedded += up.persistedIds.size;
        }
      } catch (err) {
        stepsFailed += batch.length;
        lastError = err?.code || String(err?.message || err);
        if (err?.code === 'EMBEDDING_DIMENSION_MISMATCH' || err?.statusCode === 401 || err?.statusCode === 403) break;
      }
      if (onProgress) onProgress({ done: Math.min(i + batch.length, missing.length), total: missing.length, embedded: stepsEmbedded, failed: stepsFailed });
      if (i + batchSize < missing.length && delayMs > 0) await sleepMs(delayMs);
    }

    let dbBytes = 0;
    try { dbBytes = statSync(db_path).size; } catch { /* best-effort */ }
    return {
      ok: stepsFailed === 0,
      dry_run: false,
      model: config.model,
      dims: resolvedDims,
      sessions_targeted: syncedIds.length,
      steps_already_cached: alreadyCached,
      steps_embedded: stepsEmbedded,
      steps_failed: stepsFailed,
      pruned_stale_dims: prunedStaleDims,
      elapsed_ms: Date.now() - t0,
      db_size_mb: Number((dbBytes / (1024 * 1024)).toFixed(2)),
      ...(lastError ? { error: lastError } : {}),
    };
  } finally {
    closeDbQuietly(db);
  }
}

import { chmodSync, lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { PLUGIN_ID, SCHEMA_VERSION, isPlainObject, makeCodedError, resolveRuntimeConfig } from '../core/config.mjs';
import { assertDataOutsideBrainDirs, collectCandidateBrainRoots, enforcePrivateDbModes, ensurePrivateDataDir, resolveDataDir, resolveIndexDbPath } from '../core/paths.mjs';
import { applyBasePragmas, assertDbFilesSafe, findNonDirAncestor, isGenuineCorruptionError, isSqliteBusyOrLocked, prepareWrite, recoverCorruptDbSafely, stripSqlComments } from '../core/sqlite.mjs';

export { SCHEMA_VERSION };
export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const REQUIRED_TABLES = ['meta', 'sessions', 'steps', 'steps_fts', 'step_embeddings'];
const REQUIRED_META_COLS = ['key', 'value'];
const READABLE_SESSIONS_COLS = [
  'conversation_id', 'source_root', 'source_file', 'source_dev', 'source_ino', 'mtime_ns',
  'size_bytes', 'started_at', 'updated_at', 'first_step', 'first_epoch_ms', 'approx_steps',
  'indexed_steps', 'max_step', 'indexed_offset', 'first_prompt', 'workspaces_json',
  'is_subagent', 'last_accessed_ms',
];
const REQUIRED_SESSIONS_COLS = [...READABLE_SESSIONS_COLS, 'prefix_sha256'];
const REQUIRED_STEPS_COLS = [
  'id', 'conversation_id', 'step_index', 'source', 'type', 'created_at',
  'raw_text', 'fts_text', 'preview_text', 'files_json', 'is_noise',
];
const REQUIRED_EMB_COLS = ['step_id', 'model', 'dims', 'vec'];
const REQUIRED_STEPS_UNIQUE_COLS = ['conversation_id', 'step_index'];

function matchesIndexCols(db, idxName, expectedCols) {
  const safe = idxName.replace(/"/g, '""');
  const cols = db.prepare(`PRAGMA index_info("${safe}")`).all().sort((a, b) => a.seqno - b.seqno).map((c) => c.name);
  return cols.length === expectedCols.length && expectedCols.every((name, i) => cols[i] === name);
}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions (
    conversation_id TEXT PRIMARY KEY, source_root TEXT NOT NULL, source_file TEXT NOT NULL,
    source_dev TEXT NOT NULL, source_ino TEXT NOT NULL, mtime_ns TEXT NOT NULL,
    size_bytes INTEGER NOT NULL, started_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    first_step INTEGER NOT NULL DEFAULT 0, first_epoch_ms INTEGER, approx_steps INTEGER NOT NULL DEFAULT 0,
    indexed_steps INTEGER NOT NULL DEFAULT 0, max_step INTEGER NOT NULL DEFAULT -1,
    indexed_offset INTEGER NOT NULL DEFAULT 0, prefix_sha256 TEXT NOT NULL DEFAULT '',
    first_prompt TEXT NOT NULL DEFAULT '', workspaces_json TEXT NOT NULL DEFAULT '[]',
    is_subagent INTEGER NOT NULL DEFAULT 0, last_accessed_ms INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS steps (
    id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, step_index INTEGER NOT NULL,
    source TEXT NOT NULL, type TEXT NOT NULL, created_at TEXT NOT NULL, raw_text TEXT NOT NULL,
    fts_text TEXT, preview_text TEXT NOT NULL, files_json TEXT NOT NULL,
    is_noise INTEGER NOT NULL DEFAULT 0, UNIQUE(conversation_id, step_index)
  );
  CREATE VIRTUAL TABLE IF NOT EXISTS steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);
  CREATE TABLE IF NOT EXISTS step_embeddings (
    step_id INTEGER PRIMARY KEY, model TEXT NOT NULL, dims INTEGER NOT NULL, vec BLOB NOT NULL,
    FOREIGN KEY(step_id) REFERENCES steps(id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS idx_steps_conv_noise_step ON steps(conversation_id, is_noise, step_index);
  CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(mtime_ns);
`;

function lstatOrNull(filePath) {
  try { return lstatSync(filePath); } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
}

/** Verify existing dataDir and DB/sidecar paths before opening SQLite (returns false if absent). */
export function assertExistingDbPathsSafe(dataDir, dbPath) {
  let dirSt;
  try { dirSt = lstatSync(dataDir); } catch (err) {
    if (err && err.code === 'ENOENT') {
      if (findNonDirAncestor(dataDir)) throw makeCodedError(`Invalid path component (not a directory): ${dataDir}`, 'INVALID_DATA_DIR');
      return false;
    }
    if (err && err.code === 'ENOTDIR') throw makeCodedError(`Invalid path component (not a directory): ${dataDir}`, 'INVALID_DATA_DIR');
    throw err;
  }
  if (dirSt.isSymbolicLink()) throw makeCodedError(`Data directory cannot be a symlink: ${dataDir}`, 'SYMLINK_NOT_ALLOWED');
  if (!dirSt.isDirectory()) throw makeCodedError(`Data directory is not a directory: ${dataDir}`, 'INVALID_DATA_DIR');
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && dirSt.uid !== process.getuid()) {
    throw makeCodedError('Data directory is not owned by current user', 'CACHE_OWNER_MISMATCH');
  }
  return assertDbFilesSafe(dbPath);
}

function verifyAndLockDbModes(dbPath) {
  assertDbFilesSafe(dbPath);
  enforcePrivateDbModes(dbPath);
  if (process.platform === 'win32') return;
  assertDbFilesSafe(dbPath);
  for (const cand of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]) {
    const st = lstatOrNull(cand);
    if (st && Number(st.nlink) === 1 && (st.mode & 0o777) !== 0o600) chmodSync(cand, 0o600);
  }
}

/** Inspect unified index.sqlite table, column, index, FTS5, and foreign-key integrity. */
export function inspectSchemaState(db) {
  const rows = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all();
  const byName = new Map(rows.map((r) => [r.name, typeof r.sql === 'string' ? r.sql : '']));
  const hasAll = REQUIRED_TABLES.every((t) => byName.has(t));
  const tableInfo = (name) => (byName.has(name) ? db.prepare(`PRAGMA table_info(${name})`).all() : []);
  const colSet = (info) => new Set(info.map((c) => c.name));
  const hasExactPk = (info, expectedCols) => {
    const pkCols = info.filter((c) => Number(c.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map((c) => c.name);
    return pkCols.length === expectedCols.length && expectedCols.every((c, i) => pkCols[i] === c);
  };

  const metaInfo = tableInfo('meta');
  const metaCols = colSet(metaInfo);
  const hasMetaCols = REQUIRED_META_COLS.every((c) => metaCols.has(c));
  const meta = hasMetaCols ? Object.fromEntries(db.prepare('SELECT key, value FROM meta').all().map((r) => [r.key, r.value])) : {};

  const rawFtsSql = byName.get('steps_fts') ?? '';
  const ftsSql = stripSqlComments(rawFtsSql), ftsUnquoted = stripSqlComments(rawFtsSql, true);
  const stepsSql = stripSqlComments(byName.get('steps') ?? '', true);
  const embSql = stripSqlComments(byName.get('step_embeddings') ?? '', true);
  const sessInfo = tableInfo('sessions');
  const stepInfo = tableInfo('steps');
  const embInfo = tableInfo('step_embeddings');
  const sessCols = colSet(sessInfo);
  const stepCols = colSet(stepInfo);
  const embCols = colSet(embInfo);
  const ftsCols = colSet(tableInfo('steps_fts'));
  const idxTbl = new Map(db.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index'").all().map((r) => [r.name, r.tbl_name]));
  const stepsIdxList = byName.has('steps') ? db.prepare('PRAGMA index_list(steps)').all() : [];
  const sessIdxList = byName.has('sessions') ? db.prepare('PRAGMA index_list(sessions)').all() : [];
  const embIdxList = byName.has('step_embeddings') ? db.prepare('PRAGMA index_list(step_embeddings)').all() : [];
  const stepsIdxMap = new Map(stepsIdxList.map((idx) => [idx.name, idx]));
  const sessIdxMap = new Map(sessIdxList.map((idx) => [idx.name, idx]));

  let ftsVirtualOk = /^\s*CREATE\s+VIRTUAL\s+TABLE\b[\s\S]*\bUSING\s+fts5\s*\(/i.test(ftsSql)
    && ['steps_fts_data', 'steps_fts_idx', 'steps_fts_docsize', 'steps_fts_config'].every((t) => byName.has(t));
  if (ftsVirtualOk && byName.has('steps_fts')) {
    try { db.prepare('SELECT rowid FROM steps_fts WHERE steps_fts MATCH \'raw_text : "probe term"\' LIMIT 1').all(); }
    catch (err) { if (isSqliteBusyOrLocked(err)) throw err; ftsVirtualOk = false; }
  }
  const ftsOk = ftsVirtualOk && ftsCols.size === 2 && ftsCols.has('raw_text') && ftsCols.has('cjk_bigrams')
    && /\bcontentless_delete\s*=\s*1\b/i.test(ftsUnquoted)
    && /\btokenize\s*=/i.test(ftsUnquoted) && /\btokenize\s*=\s*['"]?unicode61\b/i.test(ftsSql)
    && /\bcontent\s*=/i.test(ftsUnquoted) && /\bcontent\s*=\s*(?:''|"")/i.test(ftsSql)
    && !/\bUNINDEXED\b/i.test(ftsUnquoted)
    && !/\bdetail\s*=\s*['"]?(?:none|column)['"]?\b/i.test(ftsSql)
    && !/\bcolumnsize\s*=\s*['"]?0['"]?\b/i.test(ftsSql);
  const readableColsOk = hasAll && hasMetaCols
    && READABLE_SESSIONS_COLS.every((c) => sessCols.has(c))
    && REQUIRED_STEPS_COLS.every((c) => stepCols.has(c))
    && REQUIRED_EMB_COLS.every((c) => embCols.has(c));
  const colsOk = readableColsOk && REQUIRED_SESSIONS_COLS.every((c) => sessCols.has(c));
  const noiseIdx = stepsIdxMap.get('idx_steps_conv_noise_step');
  const updIdx = sessIdxMap.get('idx_sessions_updated');
  const indexesOk = Boolean(noiseIdx) && Number(noiseIdx.partial ?? 0) === 0
    && matchesIndexCols(db, 'idx_steps_conv_noise_step', ['conversation_id', 'is_noise', 'step_index'])
    && Boolean(updIdx) && Number(updIdx.partial ?? 0) === 0
    && matchesIndexCols(db, 'idx_sessions_updated', ['mtime_ns'])
    && stepsIdxList.some((idx) => Number(idx.unique) === 1 && Number(idx.partial ?? 0) === 0 && typeof idx.name === 'string' && matchesIndexCols(db, idx.name, REQUIRED_STEPS_UNIQUE_COLS))
    && !idxTbl.has('idx_steps_conv_step');
  const fkGroups = new Map();
  if (byName.has('step_embeddings')) {
    for (const fk of db.prepare('PRAGMA foreign_key_list(step_embeddings)').all()) {
      const grp = fkGroups.get(fk.id) ?? [];
      grp.push(fk); fkGroups.set(fk.id, grp);
    }
  }
  const fkOk = fkGroups.size === 1 && [...fkGroups.values()].every((grp) => grp.length === 1
    && grp[0].table === 'steps' && grp[0].from === 'step_id' && grp[0].to === 'id'
    && String(grp[0].on_delete ?? '').toUpperCase() === 'CASCADE');
  const stepsIdCol = stepInfo.find((c) => c.name === 'id');
  const embIdCol = embInfo.find((c) => c.name === 'step_id');
  const pkOk = hasExactPk(metaInfo, ['key'])
    && hasExactPk(sessInfo, ['conversation_id'])
    && hasExactPk(stepInfo, ['id'])
    && String(stepsIdCol?.type ?? '').trim().toUpperCase() === 'INTEGER'
    && !/\bWITHOUT\s+ROWID\b/i.test(stepsSql)
    && !stepsIdxList.some((idx) => idx.origin === 'pk')
    && hasExactPk(embInfo, ['step_id'])
    && String(embIdCol?.type ?? '').trim().toUpperCase() === 'INTEGER'
    && !/\bWITHOUT\s+ROWID\b/i.test(embSql)
    && !embIdxList.some((idx) => idx.origin === 'pk');

  return {
    isEmpty: rows.length === 0,
    schemaComplete: colsOk && pkOk && ftsOk && fkOk && indexesOk,
    readableStructure: readableColsOk && ftsOk,
    schemaVersion: meta.schema_version ?? null,
    hasAllTables: hasAll,
    colsOk,
    pkOk,
    ftsOk,
    fkOk,
    indexesOk,
  };
}

function assertSupportedSchemaVersion(st) {
  if (!st.isEmpty && st.schemaVersion !== null && st.schemaVersion !== undefined
    && st.schemaVersion !== '1' && st.schemaVersion !== SCHEMA_VERSION) {
    throw makeCodedError(`Unsupported index schema version: ${st.schemaVersion}`, 'UNSUPPORTED_SCHEMA_VERSION');
  }
}

function validateAndInitSchema(db) {
  const fast = inspectSchemaState(db);
  assertSupportedSchemaVersion(fast);
  if (!fast.isEmpty && fast.schemaComplete && fast.schemaVersion === SCHEMA_VERSION) return;

  db.exec('BEGIN IMMEDIATE');
  try {
    const st = inspectSchemaState(db);
    assertSupportedSchemaVersion(st);
    if (st.isEmpty) {
      db.exec(SCHEMA_SQL);
    } else if (!(st.schemaComplete && st.schemaVersion === SCHEMA_VERSION)) {
      db.exec(`
        DROP INDEX IF EXISTS idx_sessions_updated; DROP INDEX IF EXISTS idx_steps_conv_noise_step; DROP INDEX IF EXISTS idx_steps_conv_step;
        DROP TABLE IF EXISTS step_embeddings; DROP TABLE IF EXISTS steps_fts; DROP TABLE IF EXISTS steps; DROP TABLE IF EXISTS sessions; DROP TABLE IF EXISTS meta;
      `);
      db.exec(SCHEMA_SQL);
    }
    const ins = prepareWrite(db, 'INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)');
    ins.run('plugin_id', PLUGIN_ID);
    ins.run('schema_version', SCHEMA_VERSION);
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  }
}

/** Safely close a SQLite database handle, rolling back any dangling transaction. */
export function closeDbQuietly(db) {
  if (!db) return;
  try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
  try { if (db.isOpen !== false) db.close(); } catch { /* ignore */ }
}

/** Open (or serialize-quarantine & recreate if genuinely corrupt) the unified index.sqlite database. */
export function openIndexDb(opts = {}) {
  const options = isPlainObject(opts) ? opts : {};
  assertDataOutsideBrainDirs(resolveDataDir(options), collectCandidateBrainRoots(options));
  ensurePrivateDataDir(options);
  const dbPath = resolveIndexDbPath(options);
  const busyMs = Number.isFinite(options.deadlineAt) ? Math.max(0, Math.min(3000, Math.floor(options.deadlineAt - Date.now()))) : 3000;

  const openAndInit = (targetPath) => {
    assertDbFilesSafe(targetPath);
    const conn = new DatabaseSync(targetPath);
    try {
      applyBasePragmas(conn, busyMs, { autoVacuumIncremental: true });
      validateAndInitSchema(conn);
      verifyAndLockDbModes(targetPath);
      return conn;
    } catch (err) {
      closeDbQuietly(conn);
      throw err;
    }
  };

  try {
    return { db: openAndInit(dbPath), db_path: dbPath };
  } catch (err) {
    if (!isGenuineCorruptionError(err)) throw err;
    const db = recoverCorruptDbSafely(dbPath, openAndInit, { deadlineAt: options.deadlineAt });
    return { db, db_path: dbPath };
  }
}

/** Open existing index.sqlite read-only without creating files; returns null if missing/incompatible and throws on unsafe/overlapping paths. */
export function openIndexDbReadOnly(opts = {}) {
  const options = isPlainObject(opts) ? opts : {};
  const dataDir = resolveDataDir(options);
  assertDataOutsideBrainDirs(dataDir, collectCandidateBrainRoots(options));
  const dbPath = resolveIndexDbPath(options);
  if (!assertExistingDbPathsSafe(dataDir, dbPath)) return null;

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 500;');
    const state = inspectSchemaState(db);
    const valid = !state.isEmpty && state.readableStructure
      && (state.schemaVersion === SCHEMA_VERSION ? state.schemaComplete : state.schemaVersion === '1');
    if (!valid) {
      closeDbQuietly(db);
      return null;
    }
    return { db, db_path: dbPath };
  } catch {
    closeDbQuietly(db);
    return null;
  }
}

/** Update LRU access timestamp (`last_accessed_ms`) on `sessions` rows for the given conversation IDs. */
export function touchSessionAccess(db, conversationIds) {
  if (!db || db.isOpen === false) return;
  const list = Array.isArray(conversationIds) ? conversationIds : [conversationIds];
  const unique = [...new Set(list.filter((id) => typeof id === 'string' && id.length > 0))];
  if (unique.length === 0) return;
  const nowMs = Date.now();
  try {
    const stmt = prepareWrite(db, 'UPDATE sessions SET last_accessed_ms = ? WHERE conversation_id = ?');
    for (const cid of unique) stmt.run(nowMs, cid);
  } catch { /* non-fatal on read-only or transient busy */ }
}

function measureAllocatedBytes(db, dbPath) {
  const pageSize = Number(db.prepare('PRAGMA page_size').get()?.page_size ?? 4096);
  const pageCount = Number(db.prepare('PRAGMA page_count').get()?.page_count ?? 0);
  const freelistCount = Number(db.prepare('PRAGMA freelist_count').get()?.freelist_count ?? 0);
  const walStat = lstatOrNull(`${dbPath}-wal`);
  const walBytes = walStat && !walStat.isSymbolicLink() && walStat.isFile() ? walStat.size : 0;
  return Math.max(0, pageCount - freelistCount) * pageSize + walBytes;
}

/** If index.sqlite + WAL exceed maxCacheBytes, evict oldest non-protected steps down to 85% target keeping `sessions` intact. */
export function pruneIndexedStepsIfNeeded(db, dbPathOrOpts, maybeOpts = {}) {
  let dbPath = dbPathOrOpts, opts = maybeOpts;
  if (isPlainObject(dbPathOrOpts)) {
    opts = dbPathOrOpts;
    dbPath = opts.dbPath ?? opts.db_path ?? resolveIndexDbPath(opts);
  }
  if (!db || db.isOpen === false || typeof dbPath !== 'string' || !dbPath) {
    return { pruned_sessions: 0, freed_bytes: 0, remaining_bytes: 0, skipped: true };
  }
  const maxCacheBytes = resolveRuntimeConfig(opts).max_cache_bytes;
  if (!Number.isFinite(maxCacheBytes) || maxCacheBytes <= 0) {
    return { pruned_sessions: 0, freed_bytes: 0, remaining_bytes: measureAllocatedBytes(db, dbPath), skipped: true };
  }
  const preCp = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  const initialBytes = measureAllocatedBytes(db, dbPath);
  if (Number(preCp?.busy ?? 0) !== 0 || initialBytes <= maxCacheBytes) {
    return { pruned_sessions: 0, freed_bytes: 0, remaining_bytes: initialBytes, skipped: Number(preCp?.busy ?? 0) !== 0 };
  }

  const reqTarget = opts?.targetBytes ?? opts?.target_bytes;
  const targetBytes = typeof reqTarget === 'number' && Number.isFinite(reqTarget) && reqTarget > 0
    ? Math.floor(reqTarget) : Math.floor(maxCacheBytes * 0.85);
  const rawProtected = opts?.protectedIds ?? opts?.protected_ids ?? (opts?.protectedId ? [opts.protectedId] : []);
  const protectedSet = new Set(Array.isArray(rawProtected) ? rawProtected : []);
  const deadlineAt = Number.isFinite(opts?.deadlineAt) ? opts.deadlineAt : Infinity;
  const candidates = db.prepare(`
    SELECT conversation_id FROM sessions
    WHERE indexed_steps > 0 OR EXISTS (SELECT 1 FROM steps WHERE steps.conversation_id = sessions.conversation_id)
    ORDER BY last_accessed_ms ASC, CAST(mtime_ns AS INTEGER) ASC, conversation_id ASC
  `).all();

  const delFts = prepareWrite(db, 'DELETE FROM steps_fts WHERE rowid IN (SELECT id FROM steps WHERE conversation_id = ?)');
  const delSteps = prepareWrite(db, 'DELETE FROM steps WHERE conversation_id = ?');
  const resetSess = prepareWrite(db, "UPDATE sessions SET indexed_steps = 0, max_step = -1, indexed_offset = 0, prefix_sha256 = '' WHERE conversation_id = ?");

  let currentBytes = initialBytes, prunedSessions = 0;
  for (const row of candidates) {
    if (currentBytes <= targetBytes || Date.now() >= deadlineAt) break;
    if (protectedSet.has(row.conversation_id)) continue;
    const prevBytes = currentBytes;

    db.exec('BEGIN IMMEDIATE');
    try {
      delFts.run(row.conversation_id); delSteps.run(row.conversation_id); resetSess.run(row.conversation_id);
      db.exec('COMMIT');
    } catch (err) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } throw err; }

    for (let pass = 0; pass < 8; pass += 1) {
      db.exec('PRAGMA incremental_vacuum(2000);');
      if (Number(db.prepare('PRAGMA freelist_count;').get()?.freelist_count ?? 0) === 0) break;
    }
    const cp = db.prepare('PRAGMA wal_checkpoint(TRUNCATE);').get();
    currentBytes = measureAllocatedBytes(db, dbPath);
    prunedSessions += 1;
    if (Number(cp?.busy ?? 0) !== 0 || currentBytes >= prevBytes) break;
  }

  enforcePrivateDbModes(dbPath);
  return { pruned_sessions: prunedSessions, freed_bytes: Math.max(0, initialBytes - currentBytes), remaining_bytes: currentBytes, skipped: false };
}

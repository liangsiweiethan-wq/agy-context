import { createHash } from 'node:crypto';
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { clampInt, makeCodedError } from '../core/config.mjs';
import {
  assertDataOutsideBrainDirs, collectCandidateBrainRoots, enforcePrivateDbModes, ensurePrivateDataDir,
  resolveDataDir, resolveGuardDbPath, validateConversationId,
} from '../core/paths.mjs';
import { applyBasePragmas, assertDbFilesSafe, isGenuineCorruptionError, isSqliteBusyOrLocked, recoverCorruptDbSafely, retryOnSqliteBusy } from '../core/sqlite.mjs';

export const MARKER_PREFIX = '[AGY-CONTEXT REHYDRATE v2';
export const LEGACY_MARKER_PREFIX = '[AGY-CONTEXT-GUARD REHYDRATE';
export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const MAX_LEGACY_STATE_BYTES = 1024 * 1024;
const STREAM_CHUNK_BYTES = 65_536;
const WRITE_GRACE_MS = 150;
const dbMeta = new WeakMap();

const GUARD_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS guard_state (
    conversation_id TEXT PRIMARY KEY,
    last_checkpoint INTEGER,
    checked_offset INTEGER NOT NULL DEFAULT 0,
    active_tokens INTEGER NOT NULL DEFAULT 0,
    warned_tier INTEGER NOT NULL DEFAULT 0,
    compaction_count INTEGER NOT NULL DEFAULT 0,
    source_file TEXT NOT NULL DEFAULT '',
    source_dev TEXT NOT NULL DEFAULT '',
    source_ino TEXT NOT NULL DEFAULT '',
    prefix_sha256 TEXT NOT NULL DEFAULT '',
    fork_ancestors_json TEXT,
    last_notice_json TEXT,
    updated_at TEXT NOT NULL
  );
`;
const CORE_GUARD_COLS = [
  'conversation_id', 'last_checkpoint', 'checked_offset', 'active_tokens',
  'warned_tier', 'compaction_count', 'fork_ancestors_json', 'last_notice_json', 'updated_at',
];
const NULLABLE_GUARD_COLS = ['last_checkpoint', 'fork_ancestors_json', 'last_notice_json'];
const EXTRA_COLUMNS = [
  ['source_file', "TEXT NOT NULL DEFAULT ''"], ['source_dev', "TEXT NOT NULL DEFAULT ''"],
  ['source_ino', "TEXT NOT NULL DEFAULT ''"], ['prefix_sha256', "TEXT NOT NULL DEFAULT ''"],
];
const ALL_KNOWN_GUARD_COLS = new Set([...CORE_GUARD_COLS, ...EXTRA_COLUMNS.map(([col]) => col)]);
const INT_REBUILD_COLS = new Set(['checked_offset', 'active_tokens', 'warned_tier', 'compaction_count']);
const TEXT_REBUILD_COLS = new Set(['source_file', 'source_dev', 'source_ino', 'prefix_sha256']);
const SELECT_STATE_SQL = `
  SELECT conversation_id, last_checkpoint, checked_offset, active_tokens, warned_tier, compaction_count,
         source_file, source_dev, source_ino, prefix_sha256, fork_ancestors_json, last_notice_json, updated_at
  FROM guard_state WHERE conversation_id = ?
`;

const safeJsonParse = (raw, fb = null) => {
  if (typeof raw !== 'string' || !raw) return fb;
  try { return JSON.parse(raw); } catch { return fb; }
};

function lstatOrNull(targetPath) {
  try { return lstatSync(targetPath); } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
}

/** Inspect guard_state table contract (shared by runtime self-heal and --doctor). */
export function inspectGuardSchema(db) {
  const row = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type='table' AND name='guard_state'").get();
  if (!row) return { hasTable: false, coreOk: true, canPreserveRows: false, cols: new Set(), missingCols: [] };
  const info = db.prepare('PRAGMA table_info(guard_state)').all();
  const cols = new Set(info.map((c) => c.name));
  const colByName = new Map(info.map((c) => [c.name, c]));
  const pkCols = info.filter((c) => Number(c.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)).map((c) => c.name);
  const nullableOk = NULLABLE_GUARD_COLS.every((name) => colByName.has(name) && Number(colByName.get(name).notnull) === 0);
  const hasBlockingExtraCol = info.some(
    (c) => !ALL_KNOWN_GUARD_COLS.has(c.name) && Number(c.notnull) !== 0 && (c.dflt_value === null || String(c.dflt_value).trim().toUpperCase() === 'NULL'),
  );
  const coreOk = CORE_GUARD_COLS.every((c) => cols.has(c))
    && String(colByName.get('conversation_id')?.type ?? '').trim().toUpperCase() === 'TEXT'
    && pkCols.length === 1 && pkCols[0] === 'conversation_id' && nullableOk && !hasBlockingExtraCol;
  return { hasTable: true, coreOk, canPreserveRows: cols.has('conversation_id'), cols, missingCols: EXTRA_COLUMNS.filter(([col]) => !cols.has(col)) };
}

function rebuildGuardTablePreservingRows(db, st) {
  db.exec('DROP TABLE IF EXISTS guard_state__rebuild;');
  db.exec(GUARD_SCHEMA_SQL.replace(/\bCREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+guard_state\b/, 'CREATE TABLE guard_state__rebuild'));
  if (st.canPreserveRows) {
    const destCols = [...CORE_GUARD_COLS, ...EXTRA_COLUMNS.map(([col]) => col)];
    const nowIso = new Date().toISOString();
    const exprs = destCols.map((c) => {
      if (c === 'conversation_id') return 'CAST(conversation_id AS TEXT)';
      if (c === 'updated_at') return st.cols.has(c) ? `COALESCE(NULLIF(CAST(updated_at AS TEXT), ''), '${nowIso}')` : `'${nowIso}'`;
      if (INT_REBUILD_COLS.has(c)) return st.cols.has(c) ? `COALESCE(CAST(${c} AS INTEGER), 0)` : '0';
      if (TEXT_REBUILD_COLS.has(c)) return st.cols.has(c) ? `COALESCE(CAST(${c} AS TEXT), '')` : "''";
      return st.cols.has(c) ? c : 'NULL';
    });
    db.exec(`INSERT OR REPLACE INTO guard_state__rebuild (${destCols.join(', ')}) SELECT ${exprs.join(', ')} FROM guard_state WHERE conversation_id IS NOT NULL AND length(trim(CAST(conversation_id AS TEXT))) > 0;`);
  }
  db.exec('DROP TABLE IF EXISTS guard_state; ALTER TABLE guard_state__rebuild RENAME TO guard_state;');
}

function configureAndInitGuardDb(dbPath, busyTimeoutMs) {
  const db = new DatabaseSync(dbPath);
  try {
    applyBasePragmas(db, busyTimeoutMs);
    const fast = inspectGuardSchema(db);
    if (fast.hasTable && fast.coreOk && fast.missingCols.length === 0) return db;
    db.exec('BEGIN IMMEDIATE;');
    try {
      const st = inspectGuardSchema(db);
      if (!st.hasTable) db.exec(GUARD_SCHEMA_SQL);
      else if (!st.coreOk) rebuildGuardTablePreservingRows(db, st);
      else for (const [col, def] of st.missingCols) db.exec(`ALTER TABLE guard_state ADD COLUMN ${col} ${def};`);
      db.exec('COMMIT;');
    } catch (err) { try { db.exec('ROLLBACK;'); } catch { /* ignore */ } throw err; }
    return db;
  } catch (err) { closeGuardDbQuietly(db); throw err; }
}

/** Open the isolated PreInvocation guard SQLite database (`<dataDir>/guard.sqlite`). */
export function openGuardDb(opts = {}) {
  assertDataOutsideBrainDirs(resolveDataDir(opts), collectCandidateBrainRoots(opts));
  ensurePrivateDataDir(opts);
  const dbPath = resolveGuardDbPath(opts);
  assertDbFilesSafe(dbPath);
  const rem = Number.isFinite(opts?.deadlineAt) ? Math.max(0, Math.floor(opts.deadlineAt - Date.now())) : 1000;
  const busyMs = clampInt(opts?.busyTimeoutMs ?? opts?.busy_timeout_ms ?? rem, 0, 5000, 1000);
  const verifyOpen = (p) => retryOnSqliteBusy(() => { assertDbFilesSafe(p); return configureAndInitGuardDb(p, busyMs); }, opts?.deadlineAt, Math.min(busyMs, 500));
  let db;
  try { db = verifyOpen(dbPath); } catch (err) {
    if (!isGenuineCorruptionError(err)) throw err;
    db = recoverCorruptDbSafely(dbPath, verifyOpen, { deadlineAt: opts?.deadlineAt, lockTimeoutMs: busyMs });
  }
  assertDbFilesSafe(dbPath);
  enforcePrivateDbModes(dbPath);
  dbMeta.set(db, { path: dbPath, busyMs });
  return db;
}

function normalizeStateRecord(safeCid, raw, fromLegacy = false) {
  const rawCp = raw.last_checkpoint ?? raw.last_rehydrated_checkpoint ?? null;
  const lastCheckpoint = rawCp === null || rawCp === undefined ? null : (Number.isInteger(Number(rawCp)) ? Number(rawCp) : null);
  const compactionCount = Number.isInteger(raw.compaction_count) && raw.compaction_count >= 0
    ? raw.compaction_count : (lastCheckpoint !== null ? 1 : 0);
  const forkAncestors = Array.isArray(raw.fork_ancestors) ? raw.fork_ancestors : safeJsonParse(raw.fork_ancestors_json, null);
  const lastNotice = raw.last_notice && typeof raw.last_notice === 'object' ? raw.last_notice : safeJsonParse(raw.last_notice_json, null);
  return {
    conversation_id: safeCid, last_checkpoint: lastCheckpoint, checked_offset: Number(raw.checked_offset) || 0,
    active_tokens: Number(raw.active_tokens) || 0, warned_tier: Number(raw.warned_tier) || 0, compaction_count: compactionCount,
    source_file: raw.source_file || '', source_dev: raw.source_dev || '', source_ino: raw.source_ino || '',
    prefix_sha256: raw.prefix_sha256 || '', fork_ancestors: forkAncestors, last_notice: lastNotice,
    updated_at: typeof raw.updated_at === 'string' && raw.updated_at ? raw.updated_at : new Date().toISOString(),
    ...(fromLegacy ? { from_legacy: true } : {}),
  };
}

function readLegacyJsonState(safeCid, opts = {}) {
  if (opts?.legacyFallback === false) return null;
  try {
    const stateDir = join(resolveDataDir(opts), 'state');
    const dirSt = lstatOrNull(stateDir);
    if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory()) return null;
    const legacyPath = join(stateDir, `${safeCid}.json`);
    const fileSt = lstatOrNull(legacyPath);
    if (!fileSt || fileSt.isSymbolicLink() || !fileSt.isFile() || fileSt.size <= 0 || fileSt.size > MAX_LEGACY_STATE_BYTES) return null;
    const p = JSON.parse(readFileSync(legacyPath, 'utf8'));
    return p && typeof p === 'object' && !Array.isArray(p) ? normalizeStateRecord(safeCid, p, true) : null;
  } catch { return null; }
}

/** Load guard state for `cid` from SQLite, with one-time legacy JSON fallback if absent. */
export function getGuardState(db, cid, opts = {}) {
  const safeCid = validateConversationId(cid);
  const row = retryOnSqliteBusy(() => db.prepare(SELECT_STATE_SQL).get(safeCid), opts?.deadlineAt, 500);
  return row ? normalizeStateRecord(safeCid, row, false) : readLegacyJsonState(safeCid, opts);
}

function upsertGuardRow(db, safeCid, state) {
  const rawCp = state?.last_checkpoint ?? state?.last_rehydrated_checkpoint ?? null;
  const forkJson = Array.isArray(state?.fork_ancestors) ? JSON.stringify(state.fork_ancestors) : (typeof state?.fork_ancestors_json === 'string' ? state.fork_ancestors_json : null);
  const noticeJson = state?.last_notice && typeof state.last_notice === 'object' ? JSON.stringify(state.last_notice) : (typeof state?.last_notice_json === 'string' ? state.last_notice_json : null);
  db.prepare(`
    INSERT INTO guard_state (
      conversation_id, last_checkpoint, checked_offset, active_tokens, warned_tier, compaction_count,
      source_file, source_dev, source_ino, prefix_sha256, fork_ancestors_json, last_notice_json, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(conversation_id) DO UPDATE SET
      last_checkpoint = excluded.last_checkpoint, checked_offset = excluded.checked_offset,
      active_tokens = excluded.active_tokens, warned_tier = excluded.warned_tier,
      compaction_count = excluded.compaction_count, source_file = excluded.source_file,
      source_dev = excluded.source_dev, source_ino = excluded.source_ino,
      prefix_sha256 = excluded.prefix_sha256, fork_ancestors_json = excluded.fork_ancestors_json,
      last_notice_json = excluded.last_notice_json, updated_at = excluded.updated_at
  `).run(
    safeCid, Number.isInteger(rawCp) ? rawCp : null,
    Math.max(0, Math.floor(Number(state?.checked_offset) || 0)), Math.max(0, Math.floor(Number(state?.active_tokens) || 0)),
    Math.max(0, Math.floor(Number(state?.warned_tier) || 0)), Math.max(0, Math.floor(Number(state?.compaction_count) || 0)),
    String(state?.source_file || ''), String(state?.source_dev || ''), String(state?.source_ino || ''), String(state?.prefix_sha256 || ''),
    forkJson, noticeJson, typeof state?.updated_at === 'string' && state.updated_at ? state.updated_at : new Date().toISOString(),
  );
}

function withTimedGuardWriteTx(db, deadlineAt, timeoutResult, fn, nowFn = Date.now) {
  const meta = dbMeta.get(db);
  const hasDeadline = Number.isFinite(deadlineAt);
  if (hasDeadline && nowFn() + WRITE_GRACE_MS >= deadlineAt) return timeoutResult;
  if (hasDeadline) db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.min(1000, Math.floor(deadlineAt - nowFn() - WRITE_GRACE_MS)))};`);
  try {
    try { retryOnSqliteBusy(() => db.exec('BEGIN IMMEDIATE;'), hasDeadline ? deadlineAt - WRITE_GRACE_MS : undefined, 500); } catch (err) {
      if (hasDeadline && isSqliteBusyOrLocked(err)) return timeoutResult;
      throw err;
    }
    try {
      if (hasDeadline && nowFn() + WRITE_GRACE_MS >= deadlineAt) { try { db.exec('ROLLBACK;'); } catch { /* ignore */ } return timeoutResult; }
      const res = fn();
      if (res && (res.claimed === false || res.saved === false)) { try { db.exec('ROLLBACK;'); } catch { /* ignore */ } return res; }
      if (hasDeadline && nowFn() + WRITE_GRACE_MS >= deadlineAt) { try { db.exec('ROLLBACK;'); } catch { /* ignore */ } return timeoutResult; }
      db.exec('COMMIT;');
      if (meta?.path) enforcePrivateDbModes(meta.path);
      return res;
    } catch (err) { try { db.exec('ROLLBACK;'); } catch { /* ignore */ } throw err; }
  } finally {
    if (hasDeadline) try { db.exec(`PRAGMA busy_timeout = ${meta?.busyMs ?? 1000};`); } catch { /* ignore */ }
  }
}

function matchesCasSnapshot(live, opts) {
  if (opts?.expectNoRow === true) return !live;
  const e = opts?.expectedPrev && typeof opts.expectedPrev === 'object' ? opts.expectedPrev : null;
  const get = (flat, snake) => (opts?.[flat] !== undefined ? opts[flat] : e?.[snake]);
  const [cp, off, sha, sf, sdev, sino] = [
    get('expectedPrevCheckpoint', 'last_checkpoint'), get('expectedPrevOffset', 'checked_offset'),
    get('expectedPrevPrefixSha256', 'prefix_sha256'), get('expectedPrevSourceFile', 'source_file'),
    get('expectedPrevSourceDev', 'source_dev'), get('expectedPrevSourceIno', 'source_ino'),
  ];
  const liveCp = !live || live.last_checkpoint === null || live.last_checkpoint === undefined ? null : Number(live.last_checkpoint);
  return (cp === undefined || liveCp === cp)
    && (off === undefined || Number(live?.checked_offset || 0) === Number(off))
    && (sha === undefined || String(live?.prefix_sha256 || '') === String(sha || ''))
    && (sf === undefined || String(live?.source_file || '') === String(sf || ''))
    && (sdev === undefined || String(live?.source_dev || '') === String(sdev || ''))
    && (sino === undefined || String(live?.source_ino || '') === String(sino || ''));
}

/** Persist guard state for `cid` via CAS/non-regressing `BEGIN IMMEDIATE` under `deadlineAt`. */
export function saveGuardState(db, cid, state = {}, opts = {}) {
  const safeCid = validateConversationId(cid);
  const nowFn = typeof opts?.now === 'function' ? opts.now : Date.now;
  return withTimedGuardWriteTx(db, opts?.deadlineAt, { saved: false, timed_out: true }, () => {
    const live = db.prepare(SELECT_STATE_SQL).get(safeCid);
    if (!matchesCasSnapshot(live, opts)) return { saved: false, reason: 'CONFLICT' };
    if (live && !opts?.allowReset) {
      const liveCp = live.last_checkpoint === null || live.last_checkpoint === undefined ? null : Number(live.last_checkpoint);
      const rawNextCp = state?.last_checkpoint ?? state?.last_rehydrated_checkpoint ?? null;
      const nextCp = Number.isInteger(rawNextCp) ? rawNextCp : null;
      const nextOff = Math.max(0, Math.floor(Number(state?.checked_offset) || 0)), nextTier = Math.max(0, Math.floor(Number(state?.warned_tier) || 0));
      if ((liveCp !== null && (nextCp === null || nextCp < liveCp)) || (nextCp === liveCp && (nextOff < Number(live.checked_offset) || nextTier < Number(live.warned_tier)))) {
        return { saved: false, reason: 'CONFLICT' };
      }
    }
    upsertGuardRow(db, safeCid, state);
    return { saved: true };
  }, nowFn);
}

/** Atomically claim `checkpointStep` inside `BEGIN IMMEDIATE` using caller CAS snapshot under `deadlineAt`. */
export function claimGuardCheckpoint(db, cid, checkpointStep, nextState = {}, opts = {}) {
  const safeCid = validateConversationId(cid);
  const nowFn = typeof opts?.now === 'function' ? opts.now : Date.now;
  return withTimedGuardWriteTx(db, opts?.deadlineAt, { claimed: false, timed_out: true }, () => {
    const live = db.prepare(SELECT_STATE_SQL).get(safeCid);
    const liveCp = live?.last_checkpoint === null || live?.last_checkpoint === undefined ? null : Number(live.last_checkpoint);
    if (!matchesCasSnapshot(live, opts)) return { claimed: false, reason: 'ALREADY_CLAIMED', existing_checkpoint: liveCp };
    if (live && !opts?.allowReset && liveCp !== null && liveCp >= checkpointStep) return { claimed: false, reason: 'ALREADY_CLAIMED', existing_checkpoint: liveCp };
    upsertGuardRow(db, safeCid, { ...nextState, last_checkpoint: checkpointStep });
    return { claimed: true, checkpoint: checkpointStep };
  }, nowFn);
}

/** Close a guard SQLite database quietly without throwing. */
export function closeGuardDbQuietly(db) {
  if (!db) return;
  try { if (db.isOpen !== false) db.close(); } catch { /* ignore */ }
  const dbPath = dbMeta.get(db)?.path;
  if (dbPath) enforcePrivateDbModes(dbPath);
}

/** Stream JSONL lines from an open fd in bounded 64KiB chunks honoring `deadlineAt`. */
export function streamJsonlFdLines(fd, startOffset, fileSize, opts = {}) {
  const deadlineAt = Number.isFinite(opts?.deadlineAt) ? opts.deadlineAt : Infinity, hash = opts?.hash || null, onLine = opts?.onLine;
  const isTimedOut = () => Date.now() >= deadlineAt;
  if (startOffset >= fileSize || isTimedOut()) return { next_byte_offset: startOffset, timed_out: isTimedOut(), last_byte: -1 };

  const buf = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, fileSize - startOffset));
  let [readPos, lineStart, tailParts, tailLen, lineNo, lastByte, stopped] = [startOffset, startOffset, [], 0, 0, -1, false];
  while (!stopped && readPos < fileSize) {
    if (isTimedOut()) return { next_byte_offset: lineStart, timed_out: true, last_byte: lastByte };
    const want = Math.min(buf.length, fileSize - readPos);
    let chunkLen = 0;
    while (chunkLen < want) { const n = readSync(fd, buf, chunkLen, want - chunkLen, readPos + chunkLen); if (n <= 0) break; chunkLen += n; }
    if (chunkLen === 0) break;
    readPos += chunkLen;
    const chunk = buf.subarray(0, chunkLen);
    for (let cursor = 0; cursor < chunk.length;) {
      if (isTimedOut()) return { next_byte_offset: lineStart, timed_out: true, last_byte: lastByte };
      const nlIdx = chunk.indexOf(0x0a, cursor);
      if (nlIdx === -1) { const rem = Buffer.from(chunk.subarray(cursor)); tailParts.push(rem); tailLen += rem.length; break; }
      const lineWithNl = tailParts.length > 0 ? Buffer.concat([...tailParts, chunk.subarray(cursor, nlIdx + 1)]) : chunk.subarray(cursor, nlIdx + 1);
      tailParts = []; tailLen = 0; cursor = nlIdx + 1; hash?.update(lineWithNl); lastByte = 0x0a;
      const bodyEnd = lineWithNl.length >= 2 && lineWithNl[lineWithNl.length - 2] === 0x0d ? lineWithNl.length - 2 : lineWithNl.length - 1;
      const rawStr = lineWithNl.subarray(0, bodyEnd).toString('utf8');
      const trimmed = (lineStart === 0 && rawStr.charCodeAt(0) === 0xfeff ? rawStr.slice(1) : rawStr).trim();
      lineStart += lineWithNl.length; lineNo += 1;
      if (trimmed) {
        let obj = null;
        try { obj = JSON.parse(trimmed); } catch { /* skip malformed JSON line */ }
        if (obj !== null && onLine?.(obj, lineNo, lineStart) === false) { stopped = true; break; }
      }
    }
  }
  if (!stopped && tailLen > 0 && !isTimedOut()) {
    const tailBuf = tailParts.length === 1 ? tailParts[0] : Buffer.concat(tailParts), trimmed = tailBuf.toString('utf8').trim();
    if (trimmed) {
      let obj = null, valid = false;
      try { obj = JSON.parse(trimmed); valid = true; } catch { /* hold back incomplete tail */ }
      if (valid) { hash?.update(tailBuf); lastByte = tailBuf[tailBuf.length - 1]; lineStart += tailBuf.length; onLine?.(obj, lineNo + 1, lineStart); }
    }
  }
  return { next_byte_offset: lineStart, timed_out: isTimedOut(), last_byte: lastByte };
}

function hashPrefixRange(fd, byteLength, deadlineAt) {
  const hash = createHash('sha256'), buf = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, Math.max(1, byteLength)));
  let [pos, lastByte] = [0, -1];
  while (pos < byteLength) {
    if (Date.now() >= deadlineAt) return { timed_out: true, hash: null, last_byte: -1 };
    const n = readSync(fd, buf, 0, Math.min(buf.length, byteLength - pos), pos);
    if (n <= 0) break;
    hash.update(buf.subarray(0, n)); lastByte = buf[n - 1]; pos += n;
  }
  return { timed_out: Date.now() >= deadlineAt, hash: pos === byteLength ? hash : null, last_byte: lastByte };
}

const peekSingleByte = (fd, offset) => { const b = Buffer.allocUnsafe(1); return readSync(fd, b, 0, 1, offset) === 1 ? b[0] : -1; };

/** Incrementally scan transcript via verified fd + SHA-256 prefix verification under `deadlineAt`. */
export function scanTranscript(fdOrPath, prevState = {}, opts = {}) {
  const prev = prevState && typeof prevState === 'object' ? prevState : {};
  const deadlineAt = Number.isFinite(opts?.deadlineAt) ? opts.deadlineAt : Infinity;
  let ownFd = null;
  const fd = typeof fdOrPath === 'string'
    ? (ownFd = openSync(fdOrPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0))) : fdOrPath.fd;
  try {
    const stat = typeof fdOrPath === 'string' ? fstatSync(fd, { bigint: true }) : (fdOrPath.stat ?? fstatSync(fd, { bigint: true }));
    const sourceFile = typeof fdOrPath === 'string' ? basename(fdOrPath) : (fdOrPath.filename ?? basename(fdOrPath.path || ''));
    const [fileSize, sourceDev, sourceIno] = [Number(stat.size), String(stat.dev), String(stat.ino)];
    const prevOffset = Number(prev.checked_offset) || 0, prevCp = prev.last_checkpoint ?? prev.last_rehydrated_checkpoint ?? null;
    const prevCount = Number.isInteger(prev.compaction_count) && prev.compaction_count >= 0 ? prev.compaction_count : (prevCp !== null ? 1 : 0);
    const idOk = (!prev.source_file || prev.source_file === sourceFile) && (!prev.source_dev || prev.source_dev === sourceDev) && (!prev.source_ino || prev.source_ino === sourceIno);
    const baseState = (over) => ({
      new_offset: prevOffset, latest_cp: prevCp, max_step: -1, active_tokens: Number(prev.active_tokens) || 0,
      warned_tier: Number(prev.warned_tier) || 0, compaction_count: prevCount, already_marked_cp: null,
      unchanged: false, timed_out: false, rebuilt: false, source_file: sourceFile, source_dev: sourceDev,
      source_ino: sourceIno, prefix_sha256: prev.prefix_sha256 || '', ...over,
    });

    let [incremental, activeHash] = [false, createHash('sha256')];
    if (idOk && prev.prefix_sha256 && prevOffset > 0 && prevOffset <= fileSize) {
      const pre = hashPrefixRange(fd, prevOffset, deadlineAt);
      if (pre.timed_out) return baseState({ timed_out: true });
      if (pre.hash && pre.hash.copy().digest('hex') === prev.prefix_sha256) {
        if (prevOffset === fileSize) return baseState({ new_offset: fileSize, already_marked_cp: prevCp, unchanged: true });
        const nextB = pre.last_byte === 0x0a ? 0x0a : peekSingleByte(fd, prevOffset);
        if (pre.last_byte === 0x0a || nextB === 0x0a || nextB === 0x0d) { incremental = true; activeHash = pre.hash; }
      }
    }

    let [latestCp, activeTokens, warnedTier, compactionCount, maxStep, alreadyMarkedCp] = [
      incremental ? prevCp : null, incremental ? (Number(prev.active_tokens) || 0) : 0,
      incremental ? (Number(prev.warned_tier) || 0) : 0, incremental ? prevCount : 0, -1, null,
    ];
    const res = streamJsonlFdLines(fd, incremental ? prevOffset : 0, fileSize, { deadlineAt, hash: activeHash, onLine(obj) {
      const stepIdx = Number(obj.step_index ?? -1);
      if (stepIdx > maxStep) maxStep = stepIdx;
      if (obj.type === 'CHECKPOINT') { if (latestCp === null || stepIdx < 0 || stepIdx !== latestCp) compactionCount += 1; latestCp = stepIdx; activeTokens = 0; warnedTier = 0; }
      else if (obj.type === 'PLANNER_RESPONSE') { const tok = (Number(obj.input_tokens) || 0) + (Number(obj.cache_read_tokens) || 0); if (tok > 0) activeTokens = tok; }
      else if (obj.type === 'SYSTEM_MESSAGE' && latestCp !== null) { const c = String(obj.content || ''); if (c.includes(MARKER_PREFIX) || c.includes(LEGACY_MARKER_PREFIX) || c.includes('[AGY-AUTO-COMPACT REHYDRATE')) alreadyMarkedCp = latestCp; }
    } });
    const prefixSha = res.timed_out ? (prev.prefix_sha256 || '') : (res.next_byte_offset > 0 ? activeHash.digest('hex') : EMPTY_SHA256);
    return baseState({
      new_offset: res.next_byte_offset, latest_cp: latestCp, max_step: maxStep, active_tokens: activeTokens,
      warned_tier: warnedTier, compaction_count: compactionCount, already_marked_cp: alreadyMarkedCp,
      timed_out: res.timed_out, rebuilt: prevOffset > 0 && !incremental, prefix_sha256: prefixSha,
    });
  } finally { if (ownFd !== null) try { closeSync(ownFd); } catch { /* ignore */ } }
}

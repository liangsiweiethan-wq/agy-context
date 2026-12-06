import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  lstatSync,
  readSync,
  unlinkSync,
} from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import {
  MessageChannel,
  Worker,
  receiveMessageOnPort,
} from 'node:worker_threads';
import {
  assertCacheOutsideBrainDir,
  enforcePrivateFileModes,
  ensurePrivateCacheDir,
  openTranscriptReadOnly,
  resolveBrainDir,
  resolveCacheDbPath,
  resolveCacheDir,
  validateConversationId,
} from './paths.mjs';
import { parseJsonlFd } from './extractor.mjs';
import {
  buildExpandedQueryPlan,
  buildRelaxedQueryPlan,
  compileSafeRegex,
  extractHighlightTerms,
  parseSearchQueryPlan,
  segmentCjkForFts,
} from './tokenizer.mjs';
import { listRecentSessions } from './sessions.mjs';
import { maybePruneCacheDir, touchCacheDbLru } from './cache-gc.mjs';

const SCHEMA_VERSION = '5';
const FINGERPRINT_WINDOW_BYTES = 4096;
const MAX_READ_STEPS_RETURN = 50;
const REGEX_BATCH_SIZE = 100;
const WORKER_REGEX_CHUNK_SIZE = 25;
const WORKER_BOOT_TIMEOUT_MS = 2000;
const JS_VERIFY_SCAN_LIMIT = 5000;
const MULTI_BRANCH_STEP_LIMIT = 20000;
const DEFAULT_REGEX_DEADLINE_MS = 250;
const COLD_REGEX_SINGLE_DEADLINE_MS = 1500;
const CROSS_SESSION_FTS_DEADLINE_MS = 5000;
const CROSS_SESSION_REGEX_DEADLINE_MS = 600;
const COLD_REGEX_CROSS_DEADLINE_MS = 2000;
const LARGE_COLD_SESSION_BYTES = 25 * 1024 * 1024;
const WARM_LARGE_DELTA_BYTES = 2 * 1024 * 1024;
const DEFAULT_AROUND_WINDOW = 2;
const MAX_AROUND_WINDOW = 10;
const HAS_CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC\uFF70]/u;

const VALID_ROLES = new Set(['all', 'user', 'assistant', 'error', 'tool', 'system']);
const VALID_SORTS = new Set(['hybrid', 'recent', 'relevance']);
const VALID_MODES = new Set(['fts', 'regex']);
const VALID_TIMELINE_KINDS = new Set(['user', 'files', 'all']);

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS steps (
    step_index INTEGER PRIMARY KEY,
    source TEXT NOT NULL,
    type TEXT NOT NULL,
    created_at TEXT NOT NULL,
    raw_text TEXT NOT NULL,
    fts_text TEXT,
    preview_text TEXT NOT NULL,
    files_json TEXT NOT NULL,
    is_noise INTEGER NOT NULL DEFAULT 0
  );

  CREATE INDEX IF NOT EXISTS idx_steps_noise_step ON steps(is_noise, step_index);

  CREATE VIRTUAL TABLE IF NOT EXISTS steps_fts USING fts5(
    raw_text,
    cjk_bigrams,
    tokenize='unicode61',
    content='',
    contentless_delete=1
  );
`;

let cachedRegexWorker = null;
let regexWorkerReady = false;
let pendingWorkerState = null;

function makeCodedError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function closeDbQuietly(db) {
  if (!db) return;
  try {
    if (db.isOpen !== false) {
      db.close();
    }
  } catch {
    // Ignore close errors during cleanup
  }
}

function assertNotSymlinkIfExists(filePath) {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw makeCodedError(`Refusing symlink in cache path: ${filePath}`, 'SYMLINK_FORBIDDEN');
    }
    return st;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

function verifyAndEnforcePrivateDbFiles(dbPath) {
  if (typeof dbPath !== 'string' || !dbPath) return;
  enforcePrivateFileModes(dbPath);
  if (process.platform === 'win32') return;

  for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    let st;
    try {
      st = lstatSync(candidate);
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }

    if (st.isSymbolicLink()) {
      throw makeCodedError(`Refusing symlink in cache path: ${candidate}`, 'SYMLINK_FORBIDDEN');
    }
    if (!st.isFile()) {
      throw makeCodedError(`Cache path is not a regular file: ${candidate}`, 'INVALID_CACHE_FILE');
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw makeCodedError(`Cache file is not owned by current user: ${candidate}`, 'CACHE_OWNER_MISMATCH');
    }
    if ((st.mode & 0o777) !== 0o600) {
      try {
        chmodSync(candidate, 0o600);
      } catch (err) {
        throw makeCodedError(
          `Failed to enforce 0o600 on cache file ${candidate}: ${err?.message || err}`,
          'CACHE_PERMISSION_ERROR'
        );
      }
      const verified = lstatSync(candidate);
      if ((verified.mode & 0o777) !== 0o600) {
        throw makeCodedError(
          `Cache file mode could not be locked to 0o600: ${candidate}`,
          'CACHE_PERMISSION_ERROR'
        );
      }
    }
  }
}

function removeDbFilesQuietly(dbPath) {
  for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      const st = assertNotSymlinkIfExists(candidate);
      if (st && st.isFile()) {
        unlinkSync(candidate);
      }
    } catch (err) {
      if (err && err.code === 'SYMLINK_FORBIDDEN') {
        throw err;
      }
    }
  }
}

function clampBusyTimeoutMs(deadlineAt, defaultMs = 5000) {
  if (!Number.isFinite(deadlineAt)) return defaultMs;
  return Math.min(defaultMs, Math.max(0, Math.floor(deadlineAt - Date.now())));
}

function configureDbPragmas(db, busyTimeoutMs = 5000) {
  const safeTimeout = Number.isFinite(busyTimeoutMs)
    ? Math.max(0, Math.min(5000, Math.floor(busyTimeoutMs)))
    : 5000;
  db.exec(`PRAGMA busy_timeout = ${safeTimeout};`);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
}

function readSchemaAndMeta(db) {
  const existing = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('meta', 'steps', 'steps_fts')")
    .all();
  const names = new Set(existing.map((row) => row.name));
  const hasAnyTables = existing.length > 0;
  const hasTables = names.has('meta') && names.has('steps') && names.has('steps_fts');

  if (!hasTables) {
    return { hasCompleteSchema: false, hasAnyTables, meta: Object.create(null) };
  }

  const stepCols = new Set(
    db.prepare('PRAGMA table_info(steps)').all().map((col) => col.name)
  );
  const ftsDefRow = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'steps_fts'")
    .get();
  const isContentlessFts =
    typeof ftsDefRow?.sql === 'string' && ftsDefRow.sql.includes('contentless_delete');
  const hasV5Schema = stepCols.has('is_noise') && stepCols.has('fts_text') && isContentlessFts;

  const metaRows = db.prepare('SELECT key, value FROM meta').all();
  const meta = Object.create(null);
  for (const row of metaRows) {
    meta[row.key] = row.value;
  }

  return { hasCompleteSchema: hasV5Schema, hasAnyTables: true, meta };
}

function isGenuineCorruptionError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.errcode === 11 || err.errcode === 26) {
    return true;
  }
  const detail = `${err.errstr ?? ''} ${err.message ?? ''}`;
  return err.code === 'ERR_SQLITE_ERROR' && /malformed|not a database|corrupt|file is encrypted/i.test(detail);
}

function openCacheDatabase(dbPath, opts = {}) {
  assertNotSymlinkIfExists(dbPath);
  assertNotSymlinkIfExists(`${dbPath}-wal`);
  assertNotSymlinkIfExists(`${dbPath}-shm`);

  const busyTimeoutMs = clampBusyTimeoutMs(opts?.deadlineAt);
  let db = null;
  try {
    db = new DatabaseSync(dbPath);
    configureDbPragmas(db, busyTimeoutMs);
    const { hasCompleteSchema, hasAnyTables, meta } = readSchemaAndMeta(db);
    // Only apply SCHEMA_SQL directly on a truly empty DB; incomplete legacy v3 DBs
    // must be dropped and rebuilt atomically inside syncConversationIndex.
    if (!hasAnyTables) {
      db.exec(SCHEMA_SQL);
    }
    verifyAndEnforcePrivateDbFiles(dbPath);
    return { db, hasCompleteSchema, hadAnyTables: hasAnyTables, meta, corruptRecovered: false };
  } catch (err) {
    closeDbQuietly(db);
    if (!isGenuineCorruptionError(err)) {
      throw err;
    }
    // Recover only on genuine SQLite file corruption, never on BUSY/EACCES
    removeDbFilesQuietly(dbPath);
    const freshDb = new DatabaseSync(dbPath);
    try {
      configureDbPragmas(freshDb, clampBusyTimeoutMs(opts?.deadlineAt));
      freshDb.exec(SCHEMA_SQL);
      verifyAndEnforcePrivateDbFiles(dbPath);
      return {
        db: freshDb,
        hasCompleteSchema: false,
        hadAnyTables: false,
        meta: Object.create(null),
        corruptRecovered: true,
      };
    } catch (freshErr) {
      closeDbQuietly(freshDb);
      throw freshErr;
    }
  }
}

function readFdSlice(fd, startOffset, length) {
  if (length <= 0) {
    return Buffer.alloc(0);
  }
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const n = readSync(fd, buf, totalRead, length - totalRead, startOffset + totalRead);
    if (n === 0) break;
    totalRead += n;
  }
  return totalRead === length ? buf : buf.subarray(0, totalRead);
}

function computeOffsetFingerprint(fd, byteOffset) {
  const safeOffset = Number.isInteger(byteOffset) && byteOffset > 0 ? byteOffset : 0;
  const headLen = Math.min(FINGERPRINT_WINDOW_BYTES, safeOffset);
  const headBuf = readFdSlice(fd, 0, headLen);
  const headHash = createHash('sha256').update(headBuf).digest('hex');

  const tailStart = Math.max(0, safeOffset - FINGERPRINT_WINDOW_BYTES);
  const tailLen = safeOffset - tailStart;
  const tailBuf = tailStart === 0 && tailLen === headLen ? headBuf : readFdSlice(fd, tailStart, tailLen);
  const tailHash = createHash('sha256').update(tailBuf).digest('hex');

  return `${headHash}:${tailHash}`;
}

function safeParseFilesJson(filesJson) {
  if (typeof filesJson !== 'string' || filesJson.length === 0) {
    return [];
  }
  try {
    const parsed = JSON.parse(filesJson);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function getStatsSummary(db) {
  const row = db
    .prepare('SELECT COUNT(*) AS total_steps, COALESCE(MAX(step_index), -1) AS max_step_index FROM steps')
    .get();
  return {
    totalSteps: Number(row?.total_steps ?? 0),
    maxStepIndex: Number(row?.max_step_index ?? -1),
  };
}

function isMetaMatchedUpToDate(meta, hasCompleteSchema, corruptRecovered, sourceInfo) {
  if (corruptRecovered || !hasCompleteSchema) return false;
  if (meta.vacuum_pending === '1') return false;
  if (meta.schema_version !== SCHEMA_VERSION) return false;
  if (meta.source_file !== sourceInfo.filename) return false;
  if (meta.source_path !== sourceInfo.path) return false;
  if (meta.source_dev !== sourceInfo.sourceDev) return false;
  if (meta.source_ino !== sourceInfo.sourceIno) return false;
  if (meta.source_mtime_ns !== sourceInfo.mtimeNs) return false;
  const savedByteOffset = Number.parseInt(meta.byte_offset ?? '', 10);
  return Number.isInteger(savedByteOffset) && savedByteOffset === sourceInfo.fileSize;
}

/**
 * Synchronize the local SQLite FTS5 cache for one conversation transcript.
 * Strictly read-only access to the source transcript*.jsonl file.
 */
export function syncConversationIndex(conversationId, opts = {}) {
  const validId = validateConversationId(conversationId);
  assertCacheOutsideBrainDir(resolveCacheDir(opts), resolveBrainDir(opts));

  const keepOpen = opts?.keepOpen === true;
  const syncStartedAt = Date.now();
  const maxColdBytes = Number.isFinite(opts?.maxColdBytes) && opts.maxColdBytes > 0
    ? opts.maxColdBytes
    : Infinity;
  const deadlineAt = Number.isFinite(opts?.deadlineAt) ? opts.deadlineAt : Infinity;

  const openedSource = openTranscriptReadOnly(validId, opts);
  if (!openedSource.found) {
    return {
      ok: false,
      found: false,
      reason: openedSource.reason,
      conversationId: validId,
    };
  }

  const fd = openedSource.fd;
  let db = null;
  let transferredDb = null;
  let dbPath = null;
  let didWrite = false;

  const transferDbForCaller = () => {
    if (!keepOpen || !db) return null;
    transferredDb = db;
    db = null;
    return transferredDb;
  };

  try {
    const stat = openedSource.stat;
    const fileSize = Number(stat.size);
    const sourceDev = String(stat.dev);
    const sourceIno = String(stat.ino);
    const mtimeNs = String(stat.mtimeNs);
    const mtimeMs = Math.trunc(Number(stat.mtimeNs / 1000000n));

    const sourceInfo = {
      filename: openedSource.filename,
      path: openedSource.path,
      fileSize,
      sourceDev,
      sourceIno,
      mtimeNs,
      mtimeMs,
    };

    const candidateDbPath = resolveCacheDbPath(validId, opts);
    if (fileSize > maxColdBytes) {
      const existingStat = assertNotSymlinkIfExists(candidateDbPath);
      assertNotSymlinkIfExists(`${candidateDbPath}-wal`);
      assertNotSymlinkIfExists(`${candidateDbPath}-shm`);
      if (!existingStat || !existingStat.isFile() || existingStat.size === 0) {
        return {
          ok: false,
          found: true,
          skippedLarge: true,
          conversationId: validId,
        };
      }
    }

    if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
      return {
        ok: false,
        found: true,
        timedOut: true,
        partial: true,
        conversationId: validId,
      };
    }

    ensurePrivateCacheDir(opts);
    dbPath = candidateDbPath;

    const opened = openCacheDatabase(dbPath, { deadlineAt });
    db = opened.db;

    if (isMetaMatchedUpToDate(opened.meta, opened.hasCompleteSchema, opened.corruptRecovered, sourceInfo)) {
      const { totalSteps, maxStepIndex } = getStatsSummary(db);
      if (!opts?.skipTouchLru) {
        touchCacheDbLru(dbPath);
      }
      const callerDb = transferDbForCaller();
      if (!callerDb) {
        closeDbQuietly(db);
        db = null;
      }
      return {
        ok: true,
        found: true,
        conversationId: validId,
        sourceFile: openedSource.filename,
        sourcePath: openedSource.path,
        dbPath,
        byteOffset: fileSize,
        fileSize,
        mtimeMs,
        totalSteps,
        maxStepIndex,
        addedSteps: 0,
        skippedLines: 0,
        rebuilt: false,
        didWrite: false,
        ...(callerDb ? { db: callerDb } : {}),
      };
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      const { hasCompleteSchema, meta } = readSchemaAndMeta(db);
      if (isMetaMatchedUpToDate(meta, hasCompleteSchema, opened.corruptRecovered, sourceInfo)) {
        const { totalSteps, maxStepIndex } = getStatsSummary(db);
        db.exec('COMMIT');
        const callerDb = transferDbForCaller();
        return {
          ok: true,
          found: true,
          conversationId: validId,
          sourceFile: openedSource.filename,
          sourcePath: openedSource.path,
          dbPath,
          byteOffset: fileSize,
          fileSize,
          mtimeMs,
          totalSteps,
          maxStepIndex,
          addedSteps: 0,
          skippedLines: 0,
          rebuilt: false,
          didWrite: false,
          ...(callerDb ? { db: callerDb } : {}),
        };
      }

      const savedSchemaVersion = meta.schema_version;
      const savedSourceFile = meta.source_file;
      const savedSourcePath = meta.source_path;
      const savedDev = meta.source_dev;
      const savedIno = meta.source_ino;
      const savedMtimeNs = meta.source_mtime_ns;
      const savedPrefixSha256 = meta.prefix_sha256;
      const savedByteOffset = Number.parseInt(meta.byte_offset ?? '', 10);

      let needsRebuild =
        opened.corruptRecovered ||
        !hasCompleteSchema ||
        savedSchemaVersion !== SCHEMA_VERSION ||
        savedSourceFile !== openedSource.filename ||
        savedSourcePath !== openedSource.path ||
        savedDev !== sourceDev ||
        savedIno !== sourceIno ||
        !Number.isInteger(savedByteOffset) ||
        savedByteOffset < 0 ||
        fileSize < savedByteOffset ||
        (fileSize === savedByteOffset && savedMtimeNs !== mtimeNs);

      if (!needsRebuild && savedByteOffset > 0) {
        const currentSig = computeOffsetFingerprint(fd, savedByteOffset);
        if (currentSig !== savedPrefixSha256) {
          needsRebuild = true;
        }
      }

      const deltaBytes = needsRebuild ? fileSize : (fileSize - savedByteOffset);
      if (fileSize > maxColdBytes && (needsRebuild || deltaBytes > WARM_LARGE_DELTA_BYTES)) {
        db.exec('ROLLBACK');
        return {
          ok: false,
          found: true,
          skippedLarge: true,
          conversationId: validId,
        };
      }

      if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
        const partialStats = !needsRebuild && hasCompleteSchema ? getStatsSummary(db) : null;
        db.exec('ROLLBACK');
        return {
          ok: false,
          found: true,
          timedOut: true,
          partial: true,
          conversationId: validId,
          ...(partialStats && partialStats.totalSteps > 0 ? {
            dbPath,
            byteOffset: savedByteOffset,
            fileSize,
            mtimeMs,
            totalSteps: partialStats.totalSteps,
            maxStepIndex: partialStats.maxStepIndex,
            addedSteps: 0,
          } : {}),
        };
      }

      const hasPreexistingState = Boolean(opened.hadAnyTables) || Object.keys(meta).length > 0;
      if (needsRebuild && hasPreexistingState) {
        db.exec(
          'DROP INDEX IF EXISTS idx_steps_noise_step; DROP TABLE IF EXISTS steps_fts; DROP TABLE IF EXISTS steps; DROP TABLE IF EXISTS meta;'
        );
        db.exec(SCHEMA_SQL);
      }

      const shouldVacuum = (needsRebuild && hasPreexistingState) || meta.vacuum_pending === '1';

      const readFromOffset = needsRebuild ? 0 : savedByteOffset;
      const deleteFtsStmt = db.prepare('DELETE FROM steps_fts WHERE rowid = ?');
      const insertFtsStmt = db.prepare(
        'INSERT INTO steps_fts(rowid, raw_text, cjk_bigrams) VALUES (?, ?, ?)'
      );
      const upsertStepStmt = db.prepare(`
        INSERT OR REPLACE INTO steps (
          step_index, source, type, created_at, raw_text, fts_text, preview_text, files_json, is_noise
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      let addedSteps = 0;
      const parseDeadlineAt = Number.isFinite(deadlineAt)
        ? ((deadlineAt - syncStartedAt > 60) ? (deadlineAt - 50) : deadlineAt)
        : Infinity;
      const parseOpts = Number.isFinite(parseDeadlineAt) ? { deadlineAt: parseDeadlineAt } : {};
      const parsed = parseJsonlFd(fd, readFromOffset, fileSize, (rec) => {
        const filesJson = JSON.stringify(Array.isArray(rec.files) ? rec.files : []);
        const ftsText = rec.fts_text ?? rec.raw_text;
        const storedFtsText = ftsText === rec.raw_text ? null : ftsText;
        const segmentedRaw = segmentCjkForFts(ftsText);
        deleteFtsStmt.run(rec.step_index);
        insertFtsStmt.run(rec.step_index, segmentedRaw, rec.cjk_bigrams ?? '');
        upsertStepStmt.run(
          rec.step_index,
          rec.source,
          rec.type,
          rec.created_at,
          rec.raw_text,
          storedFtsText,
          rec.preview_text,
          filesJson,
          rec.is_noise ? 1 : 0
        );
        addedSteps += 1;
      }, parseOpts);

      const persistMetadataAndCommit = (vacuumPending = false) => {
        const newByteOffset = parsed.nextByteOffset;
        const newPrefixSha256 = computeOffsetFingerprint(fd, newByteOffset);
        const { totalSteps, maxStepIndex } = getStatsSummary(db);

        const upsertMetaStmt = db.prepare(
          'INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)'
        );
        const nowIso = new Date().toISOString();
        const metaEntries = [
          ['plugin_id', 'agy-transcript-search'],
          ['schema_version', SCHEMA_VERSION],
          ['source_file', openedSource.filename],
          ['source_path', openedSource.path],
          ['source_dev', sourceDev],
          ['source_ino', sourceIno],
          ['source_mtime_ns', mtimeNs],
          ['prefix_sha256', newPrefixSha256],
          ['byte_offset', String(newByteOffset)],
          ['mtime_ms', String(mtimeMs)],
          ['file_size', String(fileSize)],
          ['max_step_index', String(maxStepIndex)],
          ['vacuum_pending', vacuumPending ? '1' : '0'],
          ['updated_at', nowIso],
        ];
        for (const [k, v] of metaEntries) {
          upsertMetaStmt.run(k, v);
        }

        db.exec('COMMIT');
        return { newByteOffset, totalSteps, maxStepIndex };
      };

      if (parsed.timedOut) {
        if (addedSteps > 0 || parsed.nextByteOffset > readFromOffset) {
          const { newByteOffset, totalSteps, maxStepIndex } = persistMetadataAndCommit(shouldVacuum);
          didWrite = true;
          const callerDb = transferDbForCaller();
          return {
            ok: false,
            found: true,
            timedOut: true,
            partial: true,
            conversationId: validId,
            dbPath,
            byteOffset: newByteOffset,
            fileSize,
            mtimeMs,
            totalSteps,
            maxStepIndex,
            addedSteps,
            didWrite: true,
            ...(callerDb ? { db: callerDb } : {}),
          };
        }
        db.exec('ROLLBACK');
        return {
          ok: false,
          found: true,
          timedOut: true,
          partial: true,
          conversationId: validId,
        };
      }

      const { newByteOffset, totalSteps, maxStepIndex } = persistMetadataAndCommit(shouldVacuum);
      didWrite = true;
      if (shouldVacuum && (!Number.isFinite(deadlineAt) || Date.now() < deadlineAt)) {
        try {
          db.exec('VACUUM;');
          db.exec('PRAGMA busy_timeout = 0;');
          const cpRow = db.prepare('PRAGMA wal_checkpoint(TRUNCATE);').get();
          if (cpRow && Number(cpRow.busy ?? 0) === 0) {
            db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('vacuum_pending', '0')").run();
          }
        } catch {
          // Best-effort compaction & WAL shrink; vacuum_pending remains '1' when busy or errored
        } finally {
          try {
            db.exec(`PRAGMA busy_timeout = ${clampBusyTimeoutMs(deadlineAt)};`);
          } catch {
            // Ignore restore error
          }
        }
      }

      const callerDb = transferDbForCaller();
      return {
        ok: true,
        found: true,
        conversationId: validId,
        sourceFile: openedSource.filename,
        sourcePath: openedSource.path,
        dbPath,
        byteOffset: newByteOffset,
        fileSize,
        mtimeMs,
        totalSteps,
        maxStepIndex,
        addedSteps,
        skippedLines: parsed.skippedLines ?? 0,
        rebuilt: needsRebuild,
        didWrite: true,
        ...(callerDb ? { db: callerDb } : {}),
      };
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close errors
    }
    closeDbQuietly(db);
    try {
      if (dbPath) {
        verifyAndEnforcePrivateDbFiles(dbPath);
        if (didWrite && !opts?.skipCachePrune && !transferredDb) {
          runPostQueryCachePrune(dbPath, opts, deadlineAt);
        }
      }
    } catch (err) {
      closeDbQuietly(transferredDb);
      transferredDb = null;
      throw err;
    }
  }
}

function runPostQueryCachePrune(dbPathOrPaths, envOpts = {}, deadlineAt = Infinity) {
  if (envOpts?.skipCachePrune) return;
  const rawPaths = Array.isArray(dbPathOrPaths) ? dbPathOrPaths : [dbPathOrPaths];
  const protectedDbPaths = rawPaths.filter((p) => typeof p === 'string' && p.length > 0);
  if (protectedDbPaths.length === 0) return;
  try {
    maybePruneCacheDir(resolveCacheDir(envOpts), {
      ...(protectedDbPaths.length === 1
        ? { protectedDbPath: protectedDbPaths[0] }
        : { protectedDbPaths }),
      brainDir: resolveBrainDir(envOpts),
      maxCacheBytes: envOpts.maxCacheBytes,
      maxCacheFiles: envOpts.maxCacheFiles,
      forcePrune: envOpts.forcePrune,
      deadlineAt,
    });
  } catch {
    // Best-effort cache GC must never fail a read query
  }
}

function buildRoleFilterClause(role, alias = 's') {
  switch (role) {
    case 'all':
      return '';
    case 'user':
      return `(UPPER(${alias}.type) = 'USER_INPUT' OR (LOWER(${alias}.source) = 'user' AND UPPER(${alias}.type) NOT IN ('GENERIC', 'SYSTEM_MESSAGE', 'CHECKPOINT', 'ERROR_MESSAGE', 'TOOL_CALL', 'TOOL_RESULT')))`;
    case 'assistant':
      return `(UPPER(${alias}.type) = 'PLANNER_RESPONSE' OR (LOWER(${alias}.source) IN ('assistant', 'model', 'planner') AND UPPER(${alias}.type) NOT IN ('GENERIC', 'SYSTEM_MESSAGE', 'CHECKPOINT', 'ERROR_MESSAGE', 'TOOL_CALL', 'TOOL_RESULT')))`;
    case 'error':
      return `(UPPER(${alias}.type) = 'ERROR_MESSAGE' OR LOWER(${alias}.source) = 'error')`;
    case 'tool':
      return `(UPPER(${alias}.type) IN ('GENERIC', 'TOOL_CALL', 'TOOL_RESULT') OR LOWER(${alias}.source) = 'tool')`;
    case 'system':
      return `(UPPER(${alias}.type) IN ('SYSTEM_MESSAGE', 'CHECKPOINT') OR LOWER(${alias}.source) = 'system')`;
    default:
      throw new Error(`Invalid role filter: ${role}`);
  }
}

function getRoleBoost(type) {
  if (type === 'USER_INPUT' || type === 'PLANNER_RESPONSE') return 0.12;
  if (type === 'ERROR_MESSAGE') return 0.08;
  return 0;
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function safeSlice(str, start, end) {
  let s = Math.max(0, start);
  let e = Math.min(str.length, end);
  if (s > 0 && s < str.length && isLowSurrogate(str.charCodeAt(s)) && isHighSurrogate(str.charCodeAt(s - 1))) {
    s += 1;
  }
  if (e > s && e < str.length && isLowSurrogate(str.charCodeAt(e)) && isHighSurrogate(str.charCodeAt(e - 1))) {
    e -= 1;
  }
  return str.slice(s, e);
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

/**
 * Create a compact match-centered snippet around highlight terms.
 */
export function makeSnippet(rawText, highlightTerms = [], maxLen = 280) {
  if (typeof rawText !== 'string' || rawText.length === 0 || maxLen <= 0) {
    return '';
  }
  const normalized = rawText.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) {
    return normalized;
  }

  const terms = Array.isArray(highlightTerms)
    ? highlightTerms.filter((t) => typeof t === 'string' && t.length > 0).map((t) => t.toLowerCase())
    : [];

  if (terms.length === 0) {
    if (maxLen <= 3) return safeSlice(normalized, 0, maxLen);
    return `${safeSlice(normalized, 0, maxLen - 3).trimEnd()}...`;
  }

  const lower = normalized.toLowerCase();
  const candidateAnchors = [];
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1) {
      candidateAnchors.push(idx);
    }
  }

  if (candidateAnchors.length === 0) {
    if (maxLen <= 3) return safeSlice(normalized, 0, maxLen);
    return `${safeSlice(normalized, 0, maxLen - 3).trimEnd()}...`;
  }

  let bestStart = 0;
  let bestCoverage = -1;
  let bestAnchor = candidateAnchors[0];

  for (const anchor of candidateAnchors) {
    const winStart = Math.max(0, anchor - Math.floor(maxLen * 0.35));
    const winEnd = Math.min(normalized.length, winStart + maxLen);
    const winLower = lower.slice(winStart, winEnd);
    let coverage = 0;
    for (const term of terms) {
      if (winLower.includes(term)) {
        coverage += 1;
      }
    }
    if (coverage > bestCoverage || (coverage === bestCoverage && anchor < bestAnchor)) {
      bestCoverage = coverage;
      bestStart = winStart;
      bestAnchor = anchor;
    }
  }

  return extractCenteredWindow(normalized, bestAnchor, bestStart, maxLen);
}

function makeRegexSnippet(rawText, matchIndex, maxLen = 280) {
  if (typeof rawText !== 'string' || rawText.length === 0 || maxLen <= 0) {
    return '';
  }
  const normalized = rawText.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxLen) {
    return normalized;
  }

  const leadWs = rawText.length - rawText.trimStart().length;
  let anchor = 0;
  if (matchIndex > leadWs) {
    anchor = rawText.slice(leadWs, matchIndex).replace(/\s+/g, ' ').length;
  }
  anchor = Math.min(normalized.length, Math.max(0, anchor));
  const winStart = Math.max(0, anchor - Math.floor(maxLen * 0.35));
  return extractCenteredWindow(normalized, anchor, winStart, maxLen);
}

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function assertPlainOptions(options) {
  if (options !== undefined && options !== null && (typeof options !== 'object' || Array.isArray(options))) {
    throw makeCodedError('options must be a plain object', 'INVALID_ARGUMENT');
  }
  return options ?? {};
}

function parseCommonSearchOptions(options) {
  const opts = assertPlainOptions(options);

  const role = opts.role ?? 'all';
  if (typeof role !== 'string' || !VALID_ROLES.has(role)) {
    throw makeCodedError(`Invalid role: ${role}`, 'INVALID_ARGUMENT');
  }

  const sort = opts.sort ?? 'hybrid';
  if (typeof sort !== 'string' || !VALID_SORTS.has(sort)) {
    throw makeCodedError(`Invalid sort: ${sort}`, 'INVALID_ARGUMENT');
  }

  const mode = opts.mode ?? 'fts';
  if (typeof mode !== 'string' || !VALID_MODES.has(mode)) {
    throw makeCodedError(`Invalid mode: ${mode}`, 'INVALID_ARGUMENT');
  }

  let expand = true;
  if (opts.expand !== undefined) {
    if (typeof opts.expand !== 'boolean') {
      throw makeCodedError('expand must be a boolean', 'INVALID_ARGUMENT');
    }
    expand = opts.expand;
  }

  let includeSystem = false;
  if (opts.include_system !== undefined) {
    if (typeof opts.include_system !== 'boolean') {
      throw makeCodedError('include_system must be a boolean', 'INVALID_ARGUMENT');
    }
    includeSystem = opts.include_system;
  }

  const afterStep = opts.after_step ?? null;
  if (afterStep !== null && (!Number.isInteger(afterStep) || afterStep < 0)) {
    throw makeCodedError('after_step must be a non-negative integer', 'INVALID_ARGUMENT');
  }

  const beforeStep = opts.before_step ?? null;
  if (beforeStep !== null && (!Number.isInteger(beforeStep) || beforeStep < 0)) {
    throw makeCodedError('before_step must be a non-negative integer', 'INVALID_ARGUMENT');
  }

  const rawLimit = opts.limit ?? 8;
  if (!Number.isInteger(rawLimit) || rawLimit < 1) {
    throw makeCodedError('limit must be a positive integer', 'INVALID_ARGUMENT');
  }
  const limit = Math.min(20, rawLimit);

  const hasExplicitDeadline = opts.deadlineMs !== undefined;
  let deadlineMs = DEFAULT_REGEX_DEADLINE_MS;
  if (hasExplicitDeadline) {
    if (typeof opts.deadlineMs !== 'number' || !Number.isFinite(opts.deadlineMs) || opts.deadlineMs <= 0) {
      throw makeCodedError('deadlineMs must be a positive number', 'INVALID_ARGUMENT');
    }
    deadlineMs = opts.deadlineMs;
  }

  return {
    role,
    sort,
    mode,
    expand,
    includeSystem,
    afterStep,
    beforeStep,
    limit,
    deadlineMs,
    hasExplicitDeadline,
  };
}

function resetRegexWorkerState(targetWorker = null) {
  if (!targetWorker || cachedRegexWorker === targetWorker) {
    cachedRegexWorker = null;
    regexWorkerReady = false;
  }
  if (!targetWorker || pendingWorkerState?.worker === targetWorker) {
    pendingWorkerState = null;
  }
}

function startRegexWorkerEarly() {
  if (cachedRegexWorker && regexWorkerReady) {
    return;
  }
  if (pendingWorkerState) {
    return;
  }

  const bootSab = new SharedArrayBuffer(4);
  const bootCtrl = new Int32Array(bootSab);
  const worker = new Worker(new URL('./regex-worker.mjs', import.meta.url), {
    workerData: { bootSab },
    execArgv: [],
  });
  worker.unref();

  const state = { worker, bootCtrl };
  pendingWorkerState = state;

  const clearAndAbortBoot = () => {
    resetRegexWorkerState(worker);
    if (Atomics.compareExchange(bootCtrl, 0, 0, -1) === 0) {
      Atomics.notify(bootCtrl, 0);
    }
  };
  worker.on('error', clearAndAbortBoot);
  worker.on('exit', clearAndAbortBoot);
}

function ensureRegexWorker(bootWaitMs = WORKER_BOOT_TIMEOUT_MS) {
  if (cachedRegexWorker && regexWorkerReady) {
    return cachedRegexWorker;
  }

  if (Number.isFinite(bootWaitMs) && bootWaitMs <= 0) {
    return null;
  }

  if (!pendingWorkerState) {
    startRegexWorkerEarly();
  }
  const pending = pendingWorkerState;
  if (!pending) {
    return null;
  }

  const waitTimeout = Number.isFinite(bootWaitMs)
    ? Math.max(1, Math.min(WORKER_BOOT_TIMEOUT_MS, Math.ceil(bootWaitMs)))
    : WORKER_BOOT_TIMEOUT_MS;

  const bootResult = Atomics.wait(pending.bootCtrl, 0, 0, waitTimeout);
  if (bootResult === 'timed-out' || Atomics.load(pending.bootCtrl, 0) !== 1) {
    resetRegexWorkerState(pending.worker);
    try {
      pending.worker.terminate();
    } catch {
      // Ignore terminate failure
    }
    return null;
  }

  if (pendingWorkerState === pending) {
    pendingWorkerState = null;
  }
  cachedRegexWorker = pending.worker;
  regexWorkerReady = true;
  return pending.worker;
}

function runRegexBatchInWorker(pattern, items, remainingMs) {
  const worker = ensureRegexWorker(remainingMs);
  if (!worker) {
    return { timedOut: true, matches: [] };
  }
  const sab = new SharedArrayBuffer(4);
  const ctrl = new Int32Array(sab);
  const { port1, port2 } = new MessageChannel();

  try {
    worker.postMessage({ sab, replyPort: port2, pattern, items }, [port2]);
  } catch (err) {
    resetRegexWorkerState(worker);
    try {
      port1.close();
    } catch {
      // Ignore close error
    }
    try {
      port2.close();
    } catch {
      // Ignore close error
    }
    try {
      worker.terminate();
    } catch {
      // Ignore terminate error
    }
    throw err;
  }

  const waitMs = Math.max(1, Math.ceil(remainingMs));
  const waitStatus = Atomics.wait(ctrl, 0, 0, waitMs);
  if (waitStatus === 'timed-out') {
    resetRegexWorkerState(worker);
    try {
      worker.terminate();
    } catch {
      // Ignore terminate error
    }
    try {
      port1.close();
    } catch {
      // Ignore close error
    }
    return { timedOut: true, matches: [] };
  }

  let received;
  try {
    received = receiveMessageOnPort(port1);
  } finally {
    try {
      port1.close();
    } catch {
      // Ignore close error
    }
  }

  if (!received || !received.message) {
    resetRegexWorkerState(worker);
    try {
      worker.terminate();
    } catch {
      // Ignore terminate error
    }
    throw makeCodedError('Regex worker exited unexpectedly', 'REGEX_WORKER_FAILED');
  }

  if (received.message.ok === false) {
    throw makeCodedError(received.message.error || 'Invalid regex execution', 'INVALID_REGEX');
  }

  return {
    timedOut: false,
    matches: Array.isArray(received.message.matches) ? received.message.matches : [],
  };
}

function getPlanHighlightTerms(plan) {
  if (Array.isArray(plan?.highlightTerms)) {
    return plan.highlightTerms;
  }
  const branches = Array.isArray(plan?.branches) ? plan.branches : [];
  const terms = [];
  const seen = new Set();
  for (const branch of branches) {
    for (const t of extractHighlightTerms(branch?.rawBranch ?? '')) {
      if (!seen.has(t)) {
        seen.add(t);
        terms.push(t);
      }
    }
  }
  return terms;
}

function appendCommonSqlFilters(conditions, params, { role, includeSystem, afterStep, beforeStep }, alias = 's') {
  const roleClause = buildRoleFilterClause(role, alias);
  if (roleClause) {
    conditions.push(roleClause);
  }
  if (!includeSystem && role !== 'system') {
    conditions.push(`${alias}.is_noise = 0`);
  }
  if (afterStep !== null) {
    conditions.push(`${alias}.step_index >= ?`);
    params.push(afterStep);
  }
  if (beforeStep !== null) {
    conditions.push(`${alias}.step_index <= ?`);
    params.push(beforeStep);
  }
}

function normalizeLatinSearchText(text) {
  return segmentCjkForFts(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function rowPassesExpandedAndCjkChecks(row, { singleCjkChars, longCjkGroups, isExpanded }) {
  const ftsText = typeof row.fts_text === 'string' ? row.fts_text : '';
  if (singleCjkChars.length > 0) {
    for (const ch of singleCjkChars) {
      if (!ftsText.includes(ch)) {
        return false;
      }
    }
  }

  if (isExpanded && longCjkGroups.length > 0) {
    const paddedLatin = ` ${normalizeLatinSearchText(ftsText)} `;
    for (const group of longCjkGroups) {
      let groupMatched = false;
      for (const term of group) {
        if (HAS_CJK_CHAR_RE.test(term)) {
          if (ftsText.includes(term)) {
            groupMatched = true;
            break;
          }
        } else {
          const normTerm = normalizeLatinSearchText(term);
          if (normTerm.length > 0 && paddedLatin.includes(` ${normTerm} `)) {
            groupMatched = true;
            break;
          }
        }
      }
      if (!groupMatched) {
        return false;
      }
    }
  }

  return true;
}

function isPlanEmpty(plan) {
  return !plan || !Array.isArray(plan.branches) || plan.branches.length === 0
    || plan.branches.every((b) => b.isEmpty || !b.hasTokens);
}

function computeBranchNegBm25(row, ftsMatch, singleCjkChars) {
  if (ftsMatch) {
    const val = -Number(row.bm25_score ?? 0);
    return Number.isFinite(val) && val > 0 ? val : 0;
  }
  const ftsText = typeof row.fts_text === 'string' ? row.fts_text : '';
  let hitsCount = 0;
  for (const ch of singleCjkChars) {
    hitsCount += countOccurrences(ftsText, ch);
  }
  return hitsCount;
}

export function isNarrowStepWindow(afterStep = null, beforeStep = null, maxStepIndex = -1) {
  if (afterStep !== null && beforeStep !== null) {
    return beforeStep >= afterStep && beforeStep - afterStep <= 1000;
  }
  if (afterStep === null && beforeStep !== null) {
    return beforeStep >= 0 && beforeStep <= 1000;
  }
  if (afterStep !== null && beforeStep === null) {
    return Number.isInteger(maxStepIndex) && maxStepIndex >= afterStep && maxStepIndex - afterStep <= 1000;
  }
  return false;
}

export function buildFtsFromClause(hasFtsMatch, { afterStep = null, beforeStep = null, maxStepIndex = -1 } = {}) {
  if (!hasFtsMatch) {
    return 'FROM steps s';
  }
  return isNarrowStepWindow(afterStep, beforeStep, maxStepIndex)
    ? 'FROM steps_fts JOIN steps s ON s.step_index = steps_fts.rowid'
    : 'FROM steps_fts CROSS JOIN steps s ON s.step_index = steps_fts.rowid';
}

/**
 * Execute a parsed or expanded/relaxed FTS query plan independently per branch,
 * normalize BM25 to [0, 1] per branch, and merge candidates by step_index.
 */
function executeFtsPlanOnDb(db, plan, params) {
  const {
    role,
    includeSystem,
    afterStep,
    beforeStep,
    sort,
    maxStepIndex,
    candidateLimit,
    isExpanded = false,
    deadlineAt = Infinity,
  } = params;

  const highlightTerms = getPlanHighlightTerms(plan);
  const branches = Array.isArray(plan?.branches) ? plan.branches : [];
  const isMultiBranch = branches.length > 1;
  const candidateMap = new Map();
  const branchCountByStep = new Map();
  let singleBranchTotalMatches = 0;
  let countedViaSingleBranchSql = false;
  let partial = false;

  for (const branch of branches) {
    if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
      partial = true;
      break;
    }
    if (!branch || branch.isEmpty || !branch.hasTokens) continue;

    const ftsMatch = typeof branch.ftsMatch === 'string' && branch.ftsMatch.length > 0
      ? branch.ftsMatch
      : null;
    const singleCjkChars = Array.isArray(branch.singleCjkChars) ? branch.singleCjkChars : [];
    const cjkRuns = isExpanded ? [] : (Array.isArray(branch.cjkRuns) ? branch.cjkRuns : []);
    const longCjkGroups = isExpanded && Array.isArray(branch.longCjkGroups)
      ? branch.longCjkGroups
      : [];

    if (!ftsMatch && singleCjkChars.length === 0) continue;

    const conditions = [];
    const baseParams = [];

    if (ftsMatch) {
      conditions.push('steps_fts MATCH ?');
      baseParams.push(ftsMatch);
    }
    for (const ch of singleCjkChars) {
      conditions.push('INSTR(COALESCE(s.fts_text, s.raw_text), ?) > 0');
      baseParams.push(ch);
    }
    for (const run of cjkRuns) {
      conditions.push('INSTR(COALESCE(s.fts_text, s.raw_text), ?) > 0');
      baseParams.push(run);
    }

    appendCommonSqlFilters(conditions, baseParams, { role, includeSystem, afterStep, beforeStep }, 's');

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const fromSql = buildFtsFromClause(Boolean(ftsMatch), { afterStep, beforeStep, maxStepIndex });

    let scoreSelect = '0.0 AS bm25_score';
    const scoreParams = [];
    if (ftsMatch) {
      scoreSelect = 'bm25(steps_fts) AS bm25_score';
    } else if (singleCjkChars.length > 0) {
      const occExprs = singleCjkChars.map(() => "(LENGTH(COALESCE(s.fts_text, s.raw_text)) - LENGTH(REPLACE(COALESCE(s.fts_text, s.raw_text), ?, '')))");
      scoreSelect = `-(${occExprs.join(' + ')}) AS bm25_score`;
      for (const ch of singleCjkChars) {
        scoreParams.push(ch);
      }
    }

    const orderByRel = ftsMatch
      ? 'ORDER BY bm25(steps_fts) ASC, s.step_index DESC'
      : 'ORDER BY bm25_score ASC, s.step_index DESC';

    const countRow = db
      .prepare(`SELECT COUNT(*) AS cnt ${fromSql} ${whereSql}`)
      .get(...baseParams);
    const branchSqlCount = Number(countRow?.cnt ?? 0);
    if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
      partial = true;
      break;
    }
    if (branchSqlCount === 0) continue;

    const needsJsFilter = longCjkGroups.length > 0;
    let branchRows = [];

    if (needsJsFilter) {
      if (branchSqlCount > JS_VERIFY_SCAN_LIMIT) {
        partial = true;
      }

      if (sort === 'recent') {
        branchRows = db
          .prepare(
            `SELECT s.step_index, s.source, s.type, s.created_at, s.raw_text, COALESCE(s.fts_text, s.raw_text) AS fts_text, s.files_json,
                    LENGTH(s.raw_text) AS chars, ${scoreSelect}
             ${fromSql} ${whereSql}
             ORDER BY s.step_index DESC
             LIMIT ?`
          )
          .all(...scoreParams, ...baseParams, JS_VERIFY_SCAN_LIMIT);
      } else if (sort === 'relevance' || branchSqlCount <= JS_VERIFY_SCAN_LIMIT) {
        branchRows = db
          .prepare(
            `SELECT s.step_index, s.source, s.type, s.created_at, s.raw_text, COALESCE(s.fts_text, s.raw_text) AS fts_text, s.files_json,
                    LENGTH(s.raw_text) AS chars, ${scoreSelect}
             ${fromSql} ${whereSql}
             ${orderByRel}
             LIMIT ?`
          )
          .all(...scoreParams, ...baseParams, JS_VERIFY_SCAN_LIMIT);
      } else {
        const localMap = new Map();
        const relRows = db
          .prepare(
            `SELECT s.step_index, s.source, s.type, s.created_at, s.raw_text, COALESCE(s.fts_text, s.raw_text) AS fts_text, s.files_json,
                    LENGTH(s.raw_text) AS chars, ${scoreSelect}
             ${fromSql} ${whereSql}
             ${orderByRel}
             LIMIT 3000`
          )
          .all(...scoreParams, ...baseParams);
        for (const r of relRows) {
          localMap.set(Number(r.step_index), r);
        }
        const recRows = db
          .prepare(
            `SELECT s.step_index, s.source, s.type, s.created_at, s.raw_text, COALESCE(s.fts_text, s.raw_text) AS fts_text, s.files_json,
                    LENGTH(s.raw_text) AS chars, ${scoreSelect}
             ${fromSql} ${whereSql}
             ORDER BY s.step_index DESC
             LIMIT 2000`
          )
          .all(...scoreParams, ...baseParams);
        for (const r of recRows) {
          const idx = Number(r.step_index);
          if (!localMap.has(idx)) {
            localMap.set(idx, r);
          }
        }
        branchRows = Array.from(localMap.values());
      }

      branchRows = branchRows.filter((row) =>
        rowPassesExpandedAndCjkChecks(row, { singleCjkChars, longCjkGroups, isExpanded })
      );
      for (const row of branchRows) {
        const idx = Number(row.step_index);
        branchCountByStep.set(idx, (branchCountByStep.get(idx) ?? 0) + 1);
      }
    } else {
      const canReuseBranchRowsForCount =
        isMultiBranch && sort !== 'recent' && branchSqlCount <= JS_VERIFY_SCAN_LIMIT;

      if (!isMultiBranch) {
        singleBranchTotalMatches = branchSqlCount;
        countedViaSingleBranchSql = true;
      } else if (!canReuseBranchRowsForCount) {
        if (branchSqlCount > MULTI_BRANCH_STEP_LIMIT) {
          partial = true;
        }
        const stepRows = db
          .prepare(`SELECT s.step_index ${fromSql} ${whereSql} LIMIT ?`)
          .all(...baseParams, MULTI_BRANCH_STEP_LIMIT);
        for (const sr of stepRows) {
          const idx = Number(sr.step_index);
          branchCountByStep.set(idx, (branchCountByStep.get(idx) ?? 0) + 1);
        }
      }

      const fetchLimit = isMultiBranch ? JS_VERIFY_SCAN_LIMIT : candidateLimit;
      if (isMultiBranch && sort !== 'recent' && branchSqlCount > JS_VERIFY_SCAN_LIMIT) {
        partial = true;
      }

      if (sort === 'recent') {
        branchRows = db
          .prepare(
            `SELECT s.step_index, s.source, s.type, s.created_at, s.raw_text, COALESCE(s.fts_text, s.raw_text) AS fts_text, s.files_json,
                    LENGTH(s.raw_text) AS chars, ${scoreSelect}
             ${fromSql} ${whereSql}
             ORDER BY s.step_index DESC
             LIMIT ?`
          )
          .all(...scoreParams, ...baseParams, isMultiBranch ? Math.max(candidateLimit, 50) : candidateLimit);
      } else if (sort === 'relevance' || (isMultiBranch && branchSqlCount <= JS_VERIFY_SCAN_LIMIT)) {
        branchRows = db
          .prepare(
            `SELECT s.step_index, s.source, s.type, s.created_at, s.raw_text, COALESCE(s.fts_text, s.raw_text) AS fts_text, s.files_json,
                    LENGTH(s.raw_text) AS chars, ${scoreSelect}
             ${fromSql} ${whereSql}
             ${orderByRel}
             LIMIT ?`
          )
          .all(...scoreParams, ...baseParams, fetchLimit);
      } else {
        const relCap = isMultiBranch ? 3000 : 400;
        const recCap = isMultiBranch ? 2000 : 200;
        const localMap = new Map();
        const relRows = db
          .prepare(
            `SELECT s.step_index, s.source, s.type, s.created_at, s.raw_text, COALESCE(s.fts_text, s.raw_text) AS fts_text, s.files_json,
                    LENGTH(s.raw_text) AS chars, ${scoreSelect}
             ${fromSql} ${whereSql}
             ${orderByRel}
             LIMIT ?`
          )
          .all(...scoreParams, ...baseParams, relCap);
        for (const r of relRows) {
          localMap.set(Number(r.step_index), r);
        }
        if (branchSqlCount > relRows.length) {
          const recRows = db
            .prepare(
              `SELECT s.step_index, s.source, s.type, s.created_at, s.raw_text, COALESCE(s.fts_text, s.raw_text) AS fts_text, s.files_json,
                      LENGTH(s.raw_text) AS chars, ${scoreSelect}
               ${fromSql} ${whereSql}
               ORDER BY s.step_index DESC
               LIMIT ?`
            )
            .all(...scoreParams, ...baseParams, recCap);
          for (const r of recRows) {
            const idx = Number(r.step_index);
            if (!localMap.has(idx)) {
              localMap.set(idx, r);
            }
          }
        }
        branchRows = Array.from(localMap.values());
      }

      if (canReuseBranchRowsForCount) {
        for (const br of branchRows) {
          const idx = Number(br.step_index);
          branchCountByStep.set(idx, (branchCountByStep.get(idx) ?? 0) + 1);
        }
      }
    }

    const scoredBranchRows = branchRows.map((row) => ({
      row,
      rawNeg: computeBranchNegBm25(row, ftsMatch, singleCjkChars),
    }));
    const branchMaxNeg = scoredBranchRows.reduce(
      (acc, item) => (item.rawNeg > acc ? item.rawNeg : acc),
      0
    );

    for (const { row, rawNeg } of scoredBranchRows) {
      const stepIndex = Number(row.step_index);
      const relNorm = branchMaxNeg > 0 ? Math.min(1, rawNeg / branchMaxNeg) : 1;
      const existing = candidateMap.get(stepIndex);
      if (!existing) {
        const snippetSource = typeof row.fts_text === 'string' && row.fts_text.length > 0 ? row.fts_text : row.raw_text;
        candidateMap.set(stepIndex, {
          step_index: stepIndex,
          source: row.source,
          type: row.type,
          created_at: row.created_at,
          chars: Number(row.chars ?? 0),
          relNorm,
          snippet: makeSnippet(snippetSource, highlightTerms, 280),
          files: safeParseFilesJson(row.files_json),
          maxStepIndex,
        });
      } else if (relNorm > existing.relNorm) {
        existing.relNorm = relNorm;
      }
    }

    if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
      partial = true;
      break;
    }
  }

  const candidates = Array.from(candidateMap.values()).map((item) => ({
    ...item,
    matchedBranches: Math.max(1, branchCountByStep.get(item.step_index) ?? 1),
  }));

  const totalMatches = countedViaSingleBranchSql
    ? singleBranchTotalMatches
    : branchCountByStep.size;

  return { totalMatches, partial, candidates };
}

/**
 * Scan steps in descending step_index cursor batches using a preemptible worker thread
 * with hard wall-clock termination on timeout.
 */
function executeRegexOnDb(db, params) {
  const {
    pattern,
    role,
    includeSystem,
    afterStep,
    beforeStep,
    maxStepIndex,
    deadlineAt,
  } = params;

  const baseConditions = [];
  const baseParams = [];
  appendCommonSqlFilters(baseConditions, baseParams, { role, includeSystem, afterStep, beforeStep }, 's');

  const candidates = [];
  let cursorStep = null;
  let partial = false;
  let totalMatches = 0;

  while (true) {
    if (Date.now() >= deadlineAt) {
      partial = true;
      break;
    }

    const batchConditions = [...baseConditions];
    const batchParams = [...baseParams];
    if (cursorStep !== null) {
      batchConditions.push('s.step_index < ?');
      batchParams.push(cursorStep);
    }

    const whereSql = batchConditions.length > 0 ? `WHERE ${batchConditions.join(' AND ')}` : '';
    const rows = db
      .prepare(
        `SELECT s.step_index, s.source, s.type, s.created_at, s.raw_text, COALESCE(s.fts_text, s.raw_text) AS fts_text, s.files_json,
                LENGTH(s.raw_text) AS chars
         FROM steps s
         ${whereSql}
         ORDER BY s.step_index DESC
         LIMIT ?`
      )
      .all(...batchParams, REGEX_BATCH_SIZE);

    if (rows.length === 0) {
      break;
    }

    for (let offset = 0; offset < rows.length; offset += WORKER_REGEX_CHUNK_SIZE) {
      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        partial = true;
        break;
      }

      const chunk = rows.slice(offset, offset + WORKER_REGEX_CHUNK_SIZE);
      const rowByStep = new Map();
      const items = [];

      for (const row of chunk) {
        const stepIndex = Number(row.step_index);
        cursorStep = stepIndex;
        const searchable = includeSystem
          ? row.raw_text
          : (typeof row.fts_text === 'string' ? row.fts_text : '');
        rowByStep.set(stepIndex, { row, searchable });
        items.push({ stepIndex, text: searchable });
      }

      const batchRes = runRegexBatchInWorker(pattern, items, remainingMs);
      if (batchRes.timedOut) {
        partial = true;
        break;
      }

      for (const match of batchRes.matches) {
        const entry = rowByStep.get(match.stepIndex);
        if (!entry) continue;
        totalMatches += 1;
        const { row, searchable } = entry;
        candidates.push({
          step_index: match.stepIndex,
          source: row.source,
          type: row.type,
          created_at: row.created_at,
          chars: Number(row.chars ?? 0),
          relNorm: 1,
          matchedBranches: 1,
          snippet: makeRegexSnippet(searchable, match.index, 280),
          files: safeParseFilesJson(row.files_json),
          maxStepIndex,
        });
      }
    }

    if (partial || rows.length < REGEX_BATCH_SIZE) {
      break;
    }
  }

  return { totalMatches, partial, candidates };
}

function rankCandidates(candidates, { sort, limit, isCrossSession = false }) {
  if (candidates.length === 0) return [];

  const scored = candidates.map((item) => {
    const denomStep = Math.max(1, item.maxStepIndex ?? 1);
    const baseRelNorm = Number.isFinite(item.relNorm) ? item.relNorm : 1;
    const branchBoost = 1 + 0.15 * Math.max(0, (item.matchedBranches ?? 1) - 1);
    const boostedRelNorm = baseRelNorm * branchBoost;
    const stepRecency = item.step_index / denomStep;
    const roleBoost = getRoleBoost(item.type);
    const sessionRankIndex = item.sessionRankIndex ?? 0;
    const recencyWeight = isCrossSession
      ? Math.max(0.7, 1 - sessionRankIndex * 0.05)
      : 1;
    const hybridScore = (0.60 * baseRelNorm + 0.32 * stepRecency + roleBoost) * branchBoost * recencyWeight;

    let displayScore = hybridScore;
    if (sort === 'recent') {
      displayScore = isCrossSession
        ? recencyWeight * (0.96 + 0.04 * stepRecency)
        : stepRecency;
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

  if (sort === 'recent') {
    scored.sort((a, b) => {
      if (isCrossSession) {
        if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
        if (a.sessionRankIndex !== b.sessionRankIndex) return a.sessionRankIndex - b.sessionRankIndex;
      }
      return b.item.step_index - a.item.step_index;
    });
  } else if (sort === 'relevance') {
    scored.sort((a, b) => {
      if (b.boostedRelNorm !== a.boostedRelNorm) return b.boostedRelNorm - a.boostedRelNorm;
      if (isCrossSession) {
        if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
        if (a.sessionRankIndex !== b.sessionRankIndex) return a.sessionRankIndex - b.sessionRankIndex;
      }
      return b.item.step_index - a.item.step_index;
    });
  } else {
    scored.sort((a, b) => {
      if (b.hybridScore !== a.hybridScore) return b.hybridScore - a.hybridScore;
      if (isCrossSession) {
        if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs;
        if (a.sessionRankIndex !== b.sessionRankIndex) return a.sessionRankIndex - b.sessionRankIndex;
      }
      return b.item.step_index - a.item.step_index;
    });
  }

  return scored.slice(0, limit).map(({ item, score }) => ({
    ...(isCrossSession ? { conversation_id: item.conversation_id } : {}),
    step_index: item.step_index,
    source: item.source,
    type: item.type,
    created_at: item.created_at,
    chars: item.chars,
    score,
    snippet: item.snippet,
    files: item.files,
  }));
}

/**
 * Search a synced conversation transcript with 3-stage FTS5 (exact -> expanded -> relaxed)
 * or ReDoS-safe preemptible regex scan and hybrid ranking.
 */
export function searchTranscript(conversationId, query, options = {}, envOpts = {}) {
  if (typeof query !== 'string') {
    const err = new TypeError('query must be a string');
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }

  const validId = validateConversationId(conversationId);
  const {
    role,
    sort,
    mode,
    expand,
    includeSystem,
    afterStep,
    beforeStep,
    limit,
    deadlineMs,
    hasExplicitDeadline,
  } = parseCommonSearchOptions(options);

  if (mode === 'regex') {
    compileSafeRegex(query);
    const opStartedAt = Date.now();
    const effectiveDeadlineMs = hasExplicitDeadline
      ? deadlineMs
      : (regexWorkerReady ? DEFAULT_REGEX_DEADLINE_MS : COLD_REGEX_SINGLE_DEADLINE_MS);
    const deadlineAt = opStartedAt + effectiveDeadlineMs;
    const emptyRange = afterStep !== null && beforeStep !== null && afterStep > beforeStep;
    if (!emptyRange) {
      startRegexWorkerEarly();
    }

    const sync = syncConversationIndex(validId, { ...envOpts, deadlineAt, keepOpen: true, skipCachePrune: true });
    if (!sync.found) {
      return {
        ok: false,
        found: false,
        reason: sync.reason,
        conversationId: sync.conversationId,
        query,
        hits: [],
      };
    }

    let db = sync.db ?? null;
    try {
      if (sync.timedOut && (!sync.dbPath || !(sync.totalSteps > 0) || Date.now() >= deadlineAt)) {
        return {
          ok: true,
          found: true,
          conversationId: sync.conversationId,
          query,
          mode: 'regex',
          match_mode: 'regex',
          role,
          sort,
          totalSteps: sync.totalSteps ?? 0,
          maxStepIndex: sync.maxStepIndex ?? -1,
          totalMatches: 0,
          partial: true,
          hits: [],
        };
      }

      if (emptyRange) {
        return {
          ok: true,
          found: true,
          conversationId: sync.conversationId,
          query,
          mode: 'regex',
          match_mode: 'regex',
          role,
          sort,
          totalSteps: sync.totalSteps,
          maxStepIndex: sync.maxStepIndex,
          totalMatches: 0,
          partial: Boolean(sync.timedOut),
          hits: [],
        };
      }

      const remainingBootMs = deadlineAt - Date.now();
      if (remainingBootMs <= 0) {
        return {
          ok: true,
          found: true,
          conversationId: sync.conversationId,
          query,
          mode: 'regex',
          match_mode: 'regex',
          role,
          sort,
          totalSteps: sync.totalSteps,
          maxStepIndex: sync.maxStepIndex,
          totalMatches: 0,
          partial: true,
          hits: [],
        };
      }

      const worker = ensureRegexWorker(remainingBootMs);
      if (!worker || Date.now() >= deadlineAt) {
        return {
          ok: true,
          found: true,
          conversationId: sync.conversationId,
          query,
          mode: 'regex',
          match_mode: 'regex',
          role,
          sort,
          totalSteps: sync.totalSteps,
          maxStepIndex: sync.maxStepIndex,
          totalMatches: 0,
          partial: true,
          hits: [],
        };
      }

      if (!db) {
        db = new DatabaseSync(sync.dbPath);
      }
      configureDbPragmas(db, clampBusyTimeoutMs(deadlineAt));
      const regexRes = executeRegexOnDb(db, {
        pattern: query,
        role,
        includeSystem,
        afterStep,
        beforeStep,
        maxStepIndex: sync.maxStepIndex,
        deadlineAt,
      });
      const hits = rankCandidates(regexRes.candidates, { sort, limit, isCrossSession: false });
      return {
        ok: true,
        found: true,
        conversationId: sync.conversationId,
        query,
        mode: 'regex',
        match_mode: 'regex',
        role,
        sort,
        totalSteps: sync.totalSteps,
        maxStepIndex: sync.maxStepIndex,
        totalMatches: regexRes.totalMatches,
        partial: Boolean(sync.timedOut || regexRes.partial),
        hits,
      };
    } finally {
      closeDbQuietly(db);
      if (sync.dbPath) {
        verifyAndEnforcePrivateDbFiles(sync.dbPath);
        if (sync.didWrite) {
          runPostQueryCachePrune(sync.dbPath, envOpts, deadlineAt);
        }
      }
    }
  }

  const sync = syncConversationIndex(validId, { ...envOpts, keepOpen: true, skipCachePrune: true });
  if (!sync.found) {
    return {
      ok: false,
      found: false,
      reason: sync.reason,
      conversationId: sync.conversationId,
      query,
      hits: [],
    };
  }

  let db = sync.db ?? null;
  try {
    const emptyRange = afterStep !== null && beforeStep !== null && afterStep > beforeStep;

    const basePlan = parseSearchQueryPlan(query);
    let branchesTruncated = Boolean(basePlan.branchesTruncated);

    if (isPlanEmpty(basePlan) || emptyRange) {
      return {
        ok: true,
        found: true,
        conversationId: sync.conversationId,
        query,
        mode: 'fts',
        match_mode: 'exact',
        ...(branchesTruncated ? { branches_truncated: true } : {}),
        role,
        sort,
        totalSteps: sync.totalSteps,
        maxStepIndex: sync.maxStepIndex,
        totalMatches: 0,
        hits: [],
      };
    }

    if (!db) {
      db = new DatabaseSync(sync.dbPath);
      configureDbPragmas(db);
    }

    const commonExecOpts = {
      role,
      includeSystem,
      afterStep,
      beforeStep,
      sort,
      maxStepIndex: sync.maxStepIndex,
      candidateLimit: limit,
    };

    let matchMode = 'exact';
    let expandedTerms = [];
    let attemptedExpandedTerms = [];
    let execRes = executeFtsPlanOnDb(db, basePlan, {
      ...commonExecOpts,
      isExpanded: false,
    });
    let anyPartial = Boolean(execRes.partial);

    if (execRes.totalMatches === 0 && expand) {
      const expandedPlan = buildExpandedQueryPlan(basePlan);
      if (expandedPlan.canExpand) {
        attemptedExpandedTerms = expandedPlan.expandedTerms;
        execRes = executeFtsPlanOnDb(db, expandedPlan, {
          ...commonExecOpts,
          isExpanded: true,
        });
        anyPartial = anyPartial || Boolean(execRes.partial);
        if (execRes.totalMatches > 0) {
          matchMode = 'expanded';
          expandedTerms = attemptedExpandedTerms;
        }
      }

      if (execRes.totalMatches === 0) {
        const relaxedPlan = buildRelaxedQueryPlan(basePlan);
        if (relaxedPlan.canRelax) {
          if (relaxedPlan.truncated) {
            branchesTruncated = true;
          }
          execRes = executeFtsPlanOnDb(db, relaxedPlan, {
            ...commonExecOpts,
            isExpanded: false,
          });
          anyPartial = anyPartial || Boolean(execRes.partial);
          if (execRes.totalMatches > 0) {
            matchMode = 'relaxed';
            expandedTerms = [];
          }
        }
      }
    }

    if (execRes.totalMatches === 0) {
      matchMode = 'exact';
      expandedTerms = attemptedExpandedTerms;
    }

    const hits = rankCandidates(execRes.candidates, { sort, limit, isCrossSession: false });

    return {
      ok: true,
      found: true,
      conversationId: sync.conversationId,
      query,
      mode: 'fts',
      match_mode: matchMode,
      ...(expandedTerms.length > 0 ? { expanded_terms: expandedTerms } : {}),
      ...(branchesTruncated ? { branches_truncated: true } : {}),
      ...(anyPartial ? { partial: true } : {}),
      role,
      sort,
      totalSteps: sync.totalSteps,
      maxStepIndex: sync.maxStepIndex,
      totalMatches: execRes.totalMatches,
      hits,
    };
  } finally {
    closeDbQuietly(db);
    if (sync.dbPath) {
      verifyAndEnforcePrivateDbFiles(sync.dbPath);
      if (sync.didWrite) {
        runPostQueryCachePrune(sync.dbPath, envOpts);
      }
    }
  }
}

/**
 * Quickly check whether a conversation's SQLite cache already exists in read-only mode
 * and is warm (matching current schema_version, dev/ino, and <= 2 MiB append delta)
 * without parsing the JSONL file or creating empty cache files.
 */
function isWarmCacheUpToDate(conversationId, envOpts = {}, deadlineAt = Infinity) {
  if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
    return false;
  }

  const validId = validateConversationId(conversationId);
  assertCacheOutsideBrainDir(resolveCacheDir(envOpts), resolveBrainDir(envOpts));
  const dbPath = resolveCacheDbPath(validId, envOpts);

  const dbStat = assertNotSymlinkIfExists(dbPath);
  assertNotSymlinkIfExists(`${dbPath}-wal`);
  assertNotSymlinkIfExists(`${dbPath}-shm`);
  if (!dbStat || !dbStat.isFile() || dbStat.size === 0) {
    return false;
  }

  const openedSource = openTranscriptReadOnly(validId, envOpts);
  if (!openedSource.found) {
    return false;
  }

  let db = null;
  try {
    const stat = openedSource.stat;
    const fileSize = Number(stat.size);
    const sourceDev = String(stat.dev);
    const sourceIno = String(stat.ino);
    const mtimeNs = String(stat.mtimeNs);

    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec(`PRAGMA busy_timeout = ${clampBusyTimeoutMs(deadlineAt)};`);
    const { hasCompleteSchema, meta } = readSchemaAndMeta(db);
    if (!hasCompleteSchema) return false;
    if (meta.schema_version !== SCHEMA_VERSION) return false;
    if (meta.source_file !== openedSource.filename) return false;
    if (meta.source_path !== openedSource.path) return false;
    if (meta.source_dev !== sourceDev) return false;
    if (meta.source_ino !== sourceIno) return false;

    const savedByteOffset = Number.parseInt(meta.byte_offset ?? '', 10);
    if (!Number.isInteger(savedByteOffset) || savedByteOffset < 0) return false;
    if (fileSize < savedByteOffset) return false;
    if (fileSize === savedByteOffset && meta.source_mtime_ns !== mtimeNs) return false;

    const deltaBytes = fileSize - savedByteOffset;
    if (deltaBytes > WARM_LARGE_DELTA_BYTES) return false;

    if (savedByteOffset > 0 && meta.prefix_sha256) {
      const currentSig = computeOffsetFingerprint(openedSource.fd, savedByteOffset);
      if (currentSig !== meta.prefix_sha256) return false;
    }

    return true;
  } catch (err) {
    if (err && (err.errcode === 14 || isGenuineCorruptionError(err))) {
      return false;
    }
    throw err;
  } finally {
    try {
      closeSync(openedSource.fd);
    } catch {
      // Ignore close errors
    }
    closeDbQuietly(db);
  }
}

function normalizeSessionCandidatesRelNorm(candidates) {
  const maxRel = candidates.reduce((acc, item) => (item.relNorm > acc ? item.relNorm : acc), 0);
  if (maxRel <= 0 || maxRel === 1) return candidates;
  return candidates.map((item) => ({
    ...item,
    relNorm: Math.min(1, item.relNorm / maxRel),
  }));
}

/**
 * Search across recent Antigravity conversation sessions with global staging,
 * single-FD 25 MiB cold-file guard, and bounded wall-clock budgets.
 */
export function searchAcrossSessions(query, options = {}, envOpts = {}) {
  if (typeof query !== 'string') {
    const err = new TypeError('query must be a string');
    err.code = 'INVALID_ARGUMENT';
    throw err;
  }

  const opts = assertPlainOptions(options);
  const {
    role,
    sort,
    mode,
    expand,
    includeSystem,
    limit,
  } = parseCommonSearchOptions({
    role: opts.role,
    sort: opts.sort,
    mode: opts.mode,
    expand: opts.expand,
    include_system: opts.include_system,
    limit: opts.limit,
  });

  const rawMaxSessions = opts.max_sessions ?? 6;
  if (!Number.isInteger(rawMaxSessions) || rawMaxSessions < 1) {
    throw makeCodedError('max_sessions must be a positive integer', 'INVALID_ARGUMENT');
  }
  const maxSessions = Math.min(15, rawMaxSessions);

  let workspace;
  if (opts.workspace !== undefined && opts.workspace !== null) {
    if (typeof opts.workspace !== 'string') {
      throw makeCodedError('workspace must be a string', 'INVALID_ARGUMENT');
    }
    if (opts.workspace.includes('\0')) {
      throw makeCodedError('workspace must not contain NUL bytes', 'INVALID_ARGUMENT');
    }
    workspace = opts.workspace;
  }

  let basePlan = null;
  let branchesTruncated = false;
  if (mode === 'regex') {
    compileSafeRegex(query);
  } else {
    basePlan = parseSearchQueryPlan(query);
    branchesTruncated = Boolean(basePlan.branchesTruncated);
    if (isPlanEmpty(basePlan)) {
      return {
        ok: true,
        found: true,
        cross_session: true,
        query,
        mode: 'fts',
        match_mode: 'exact',
        ...(branchesTruncated ? { branches_truncated: true } : {}),
        role,
        sort,
        sessions_searched: 0,
        skipped_large: 0,
        partial: false,
        totalMatches: 0,
        hits: [],
      };
    }
  }

  const startedAt = Date.now();
  const totalDeadlineMs = mode === 'regex'
    ? (regexWorkerReady ? CROSS_SESSION_REGEX_DEADLINE_MS : COLD_REGEX_CROSS_DEADLINE_MS)
    : CROSS_SESSION_FTS_DEADLINE_MS;
  const deadlineAt = startedAt + totalDeadlineMs;

  if (mode === 'regex') {
    startRegexWorkerEarly();
  }

  const listed = listRecentSessions(
    {
      limit: maxSessions,
      ...(workspace !== undefined ? { workspace } : {}),
      include_empty: false,
      include_subagents: false,
    },
    envOpts
  );

  let partial = Boolean(listed.partial);
  let skippedLarge = 0;

  if (mode === 'regex') {
    let sessionsSearched = 0;
    let totalMatches = 0;
    const allCandidates = [];
    const touchedDbPaths = [];
    let anySyncWrote = false;

    if (listed.sessions.length > 0) {
      const bootRemaining = deadlineAt - Date.now();
      const worker = bootRemaining > 0
        ? ensureRegexWorker(bootRemaining)
        : null;
      if (!worker || Date.now() >= deadlineAt) {
        partial = true;
      } else {
        for (let i = 0; i < listed.sessions.length; i += 1) {
          if (Date.now() >= deadlineAt) {
            partial = true;
            break;
          }
          const session = listed.sessions[i];
          let db = null;
          let lastDbPath = null;
          try {
            if (session.size_bytes > LARGE_COLD_SESSION_BYTES && !isWarmCacheUpToDate(session.conversation_id, envOpts, deadlineAt)) {
              skippedLarge += 1;
              partial = true;
              continue;
            }

            const sync = syncConversationIndex(session.conversation_id, {
              ...envOpts,
              maxColdBytes: LARGE_COLD_SESSION_BYTES,
              deadlineAt,
              keepOpen: true,
              skipCachePrune: true,
            });
            if (!sync.found) {
              closeDbQuietly(sync.db);
              continue;
            }
            if (sync.didWrite) anySyncWrote = true;
            if (sync.dbPath) touchedDbPaths.push(sync.dbPath);
            if (sync.skippedLarge) {
              closeDbQuietly(sync.db);
              skippedLarge += 1;
              partial = true;
              continue;
            }
            if (sync.timedOut) {
              closeDbQuietly(sync.db);
              partial = true;
              break;
            }

            const remainingMs = deadlineAt - Date.now();
            if (remainingMs <= 0) {
              closeDbQuietly(sync.db);
              partial = true;
              break;
            }

            const remainingSessions = Math.max(1, listed.sessions.length - i);
            const sliceMs = Math.max(15, Math.floor(remainingMs / remainingSessions));
            const sessionDeadlineAt = Math.min(deadlineAt, Date.now() + sliceMs);

            lastDbPath = sync.dbPath;
            db = sync.db ?? new DatabaseSync(sync.dbPath);
            configureDbPragmas(db, clampBusyTimeoutMs(sessionDeadlineAt));
            const regexRes = executeRegexOnDb(db, {
              pattern: query,
              role,
              includeSystem,
              afterStep: null,
              beforeStep: null,
              maxStepIndex: sync.maxStepIndex,
              deadlineAt: sessionDeadlineAt,
            });
            sessionsSearched += 1;
            if (regexRes.partial) {
              partial = true;
            }
            totalMatches += regexRes.totalMatches;
            const parsedTime = Date.parse(session.updated_at);
            const updatedAtMs = Number.isFinite(parsedTime) ? parsedTime : (sync.mtimeMs ?? 0);
            const normCands = normalizeSessionCandidatesRelNorm(regexRes.candidates);
            for (const cand of normCands) {
              allCandidates.push({
                ...cand,
                conversation_id: session.conversation_id,
                sessionRankIndex: i,
                updatedAtMs,
              });
            }
          } catch (err) {
            if (err && err.code === 'CACHE_BRAIN_OVERLAP') {
              throw err;
            }
            partial = true;
          } finally {
            closeDbQuietly(db);
            if (lastDbPath) {
              verifyAndEnforcePrivateDbFiles(lastDbPath);
            }
          }
        }
      }
    }

    if (anySyncWrote && Date.now() < deadlineAt) {
      try {
        maybePruneCacheDir(resolveCacheDir(envOpts), {
          protectedDbPaths: touchedDbPaths,
          brainDir: resolveBrainDir(envOpts),
          maxCacheBytes: envOpts.maxCacheBytes,
          maxCacheFiles: envOpts.maxCacheFiles,
          forcePrune: envOpts.forcePrune,
          deadlineAt,
        });
      } catch {
        // Best-effort cache GC
      }
    }

    const hits = rankCandidates(allCandidates, { sort, limit, isCrossSession: true });
    return {
      ok: true,
      found: true,
      cross_session: true,
      query,
      mode: 'regex',
      match_mode: 'regex',
      role,
      sort,
      sessions_searched: sessionsSearched,
      skipped_large: skippedLarge,
      partial,
      totalMatches,
      hits,
    };
  }

  // FTS mode: sync & keep candidate DB handles open across global Stage 1 -> Stage 2 -> Stage 3
  // so another process cannot evict a synced DB in between stages before querying finishes.
  const syncedSessions = [];
  let anyFtsSyncWrote = false;
  let matchMode = 'exact';
  let expandedTerms = [];
  let attemptedExpandedTerms = [];
  const searchedSessionIds = new Set();
  const perSessionCandidateCap = Math.max(limit, 12);
  let stageRes = { totalMatches: 0, candidates: [] };

  const syncDeadlineAt = Number.isFinite(deadlineAt) && (deadlineAt - Date.now() > 400)
    ? (deadlineAt - 250)
    : deadlineAt;

  try {
    for (let i = 0; i < listed.sessions.length; i += 1) {
      if (Date.now() >= syncDeadlineAt) {
        partial = true;
        break;
      }
      const session = listed.sessions[i];
      let sync = null;
      try {
        if (session.size_bytes > LARGE_COLD_SESSION_BYTES && !isWarmCacheUpToDate(session.conversation_id, envOpts, syncDeadlineAt)) {
          skippedLarge += 1;
          partial = true;
          continue;
        }
        sync = syncConversationIndex(session.conversation_id, {
          ...envOpts,
          maxColdBytes: LARGE_COLD_SESSION_BYTES,
          deadlineAt: syncDeadlineAt,
          keepOpen: true,
          skipCachePrune: true,
        });
        if (!sync.found) {
          closeDbQuietly(sync.db);
          continue;
        }
        if (sync.didWrite) anyFtsSyncWrote = true;
        if (sync.skippedLarge) {
          closeDbQuietly(sync.db);
          skippedLarge += 1;
          partial = true;
          continue;
        }
        if (sync.timedOut) {
          closeDbQuietly(sync.db);
          partial = true;
          break;
        }
        const parsedTime = Date.parse(session.updated_at);
        const updatedAtMs = Number.isFinite(parsedTime) ? parsedTime : (sync.mtimeMs ?? 0);
        syncedSessions.push({
          session,
          sync,
          sessionRankIndex: i,
          updatedAtMs,
        });
      } catch (err) {
        closeDbQuietly(sync?.db);
        if (err && err.code === 'CACHE_BRAIN_OVERLAP') {
          throw err;
        }
        partial = true;
      }
    }

    const runStageAcrossSynced = (plan, isExpanded) => {
      let stageTotalMatches = 0;
      const stageCandidates = [];
      for (const entry of syncedSessions) {
        if (Date.now() >= deadlineAt) {
          partial = true;
          break;
        }
        let db = entry.sync.db ?? null;
        const ownsLocalDb = !db;
        try {
          if (!db) {
            db = new DatabaseSync(entry.sync.dbPath);
            entry.sync.db = db;
            configureDbPragmas(db, clampBusyTimeoutMs(deadlineAt));
          } else {
            db.exec(`PRAGMA busy_timeout = ${clampBusyTimeoutMs(deadlineAt)};`);
          }
          const res = executeFtsPlanOnDb(db, plan, {
            role,
            includeSystem,
            afterStep: null,
            beforeStep: null,
            sort,
            maxStepIndex: entry.sync.maxStepIndex,
            candidateLimit: perSessionCandidateCap,
            isExpanded,
            deadlineAt,
          });
          searchedSessionIds.add(entry.session.conversation_id);
          if (res.partial) {
            partial = true;
          }
          stageTotalMatches += res.totalMatches;
          const normCands = normalizeSessionCandidatesRelNorm(res.candidates);
          for (const cand of normCands) {
            stageCandidates.push({
              ...cand,
              conversation_id: entry.session.conversation_id,
              sessionRankIndex: entry.sessionRankIndex,
              updatedAtMs: entry.updatedAtMs,
            });
          }
        } catch (err) {
          if (ownsLocalDb && db) {
            closeDbQuietly(db);
            entry.sync.db = null;
          }
          if (err && err.code === 'CACHE_BRAIN_OVERLAP') {
            throw err;
          }
          partial = true;
        }
      }
      return { totalMatches: stageTotalMatches, candidates: stageCandidates };
    };

    stageRes = runStageAcrossSynced(basePlan, false);

    if (stageRes.totalMatches === 0 && expand && syncedSessions.length > 0) {
      const expandedPlan = buildExpandedQueryPlan(basePlan);
      if (expandedPlan.canExpand) {
        if (Date.now() >= deadlineAt) {
          partial = true;
        } else {
          attemptedExpandedTerms = expandedPlan.expandedTerms;
          stageRes = runStageAcrossSynced(expandedPlan, true);
          if (stageRes.totalMatches > 0) {
            matchMode = 'expanded';
            expandedTerms = attemptedExpandedTerms;
          }
        }
      }

      if (stageRes.totalMatches === 0) {
        const relaxedPlan = buildRelaxedQueryPlan(basePlan);
        if (relaxedPlan.canRelax) {
          if (Date.now() >= deadlineAt) {
            partial = true;
          } else {
            if (relaxedPlan.truncated) {
              branchesTruncated = true;
            }
            stageRes = runStageAcrossSynced(relaxedPlan, false);
            if (stageRes.totalMatches > 0) {
              matchMode = 'relaxed';
              expandedTerms = [];
            }
          }
        }
      }
    }

    if (stageRes.totalMatches === 0) {
      matchMode = 'exact';
      expandedTerms = attemptedExpandedTerms;
    }
  } finally {
    for (const entry of syncedSessions) {
      closeDbQuietly(entry.sync.db);
      entry.sync.db = null;
    }
    let permErr = null;
    for (const entry of syncedSessions) {
      if (entry.sync.dbPath) {
        try {
          verifyAndEnforcePrivateDbFiles(entry.sync.dbPath);
        } catch (err) {
          if (!permErr) permErr = err;
        }
      }
    }
    if (permErr) {
      throw permErr;
    }
  }

  if (anyFtsSyncWrote && Date.now() < deadlineAt) {
    runPostQueryCachePrune(syncedSessions.map((entry) => entry.sync.dbPath), envOpts, deadlineAt);
  }

  const hits = rankCandidates(stageRes.candidates, { sort, limit, isCrossSession: true });

  return {
    ok: true,
    found: true,
    cross_session: true,
    query,
    mode: 'fts',
    match_mode: matchMode,
    ...(expandedTerms.length > 0 ? { expanded_terms: expandedTerms } : {}),
    ...(branchesTruncated ? { branches_truncated: true } : {}),
    role,
    sort,
    sessions_searched: searchedSessionIds.size,
    skipped_large: skippedLarge,
    partial,
    totalMatches: stageRes.totalMatches,
    hits,
  };
}

function truncateContentFairly(text, cap) {
  if (text.length <= cap) {
    return { text, truncated: false };
  }
  if (cap <= 0) {
    return { text: '', truncated: true };
  }
  const marker = '\n...[truncated]...\n';
  if (cap >= 120) {
    const inner = cap - marker.length;
    const headLen = Math.floor(inner * 0.65);
    const tailLen = inner - headLen;
    const head = safeSlice(text, 0, headLen);
    const tail = safeSlice(text, text.length - tailLen, text.length);
    return { text: `${head}${marker}${tail}`, truncated: true };
  }
  const shortMarker = '...';
  if (cap <= shortMarker.length) {
    return { text: safeSlice(text, 0, cap), truncated: true };
  }
  return {
    text: `${safeSlice(text, 0, cap - shortMarker.length)}${shortMarker}`,
    truncated: true,
  };
}

/**
 * Read a bounded range of steps [startStep..endStep] or around_step +/- window
 * with fair character-budget truncation and full step char counts.
 */
export function readTranscriptSteps(conversationId, startStep, endStep, options = {}, envOpts = {}) {
  const opts = assertPlainOptions(options);
  const hasRangeArgs =
    (startStep !== undefined && startStep !== null)
    || (endStep !== undefined && endStep !== null);
  const hasAroundArg = opts.around_step !== undefined;
  const hasWindowArg = opts.window !== undefined;

  let resolvedStart;
  let resolvedEnd;
  let windowSize;

  if (hasAroundArg) {
    if (hasRangeArgs) {
      throw makeCodedError('Cannot specify both start_step/end_step and around_step', 'INVALID_ARGUMENT');
    }
    if (!Number.isInteger(opts.around_step) || opts.around_step < 0) {
      throw makeCodedError('around_step must be a non-negative integer', 'INVALID_ARGUMENT');
    }
    windowSize = opts.window === undefined ? DEFAULT_AROUND_WINDOW : opts.window;
    if (!Number.isInteger(windowSize) || windowSize < 0 || windowSize > MAX_AROUND_WINDOW) {
      throw makeCodedError(`window must be an integer between 0 and ${MAX_AROUND_WINDOW}`, 'INVALID_ARGUMENT');
    }
    resolvedStart = Math.max(0, opts.around_step - windowSize);
    resolvedEnd = opts.around_step + windowSize;
  } else {
    if (hasWindowArg) {
      throw makeCodedError('window requires around_step', 'INVALID_ARGUMENT');
    }
    if (!Number.isInteger(startStep) || startStep < 0) {
      throw makeCodedError('start_step must be a non-negative integer', 'INVALID_ARGUMENT');
    }
    if (!Number.isInteger(endStep) || endStep < 0) {
      throw makeCodedError('end_step must be a non-negative integer', 'INVALID_ARGUMENT');
    }
    if (startStep > endStep) {
      throw makeCodedError('start_step must be <= end_step', 'INVALID_ARGUMENT');
    }
    resolvedStart = startStep;
    resolvedEnd = endStep;
  }

  const rawMaxChars = opts.max_chars ?? 3200;
  if (!Number.isInteger(rawMaxChars) || rawMaxChars < 200 || rawMaxChars > 3800) {
    throw makeCodedError('max_chars must be an integer between 200 and 3800', 'INVALID_ARGUMENT');
  }

  const sync = syncConversationIndex(conversationId, { ...envOpts, keepOpen: true, skipCachePrune: true });
  if (!sync.found) {
    return {
      ok: false,
      found: false,
      reason: sync.reason,
      conversationId: sync.conversationId,
      startStep: resolvedStart,
      endStep: resolvedEnd,
      ...(hasAroundArg ? { around_step: opts.around_step, window: windowSize } : {}),
      steps: [],
    };
  }

  let db = sync.db ?? null;
  try {
    if (!db) {
      db = new DatabaseSync(sync.dbPath);
      configureDbPragmas(db);
    }

    const rows = db
      .prepare(
        `SELECT step_index, source, type, created_at, raw_text, files_json,
                LENGTH(raw_text) AS chars
         FROM steps
         WHERE step_index BETWEEN ? AND ?
         ORDER BY step_index ASC
         LIMIT ?`
      )
      .all(resolvedStart, resolvedEnd, MAX_READ_STEPS_RETURN + 1);

    if (rows.length === 0) {
      return {
        ok: true,
        found: true,
        conversationId: sync.conversationId,
        startStep: resolvedStart,
        endStep: resolvedEnd,
        ...(hasAroundArg ? { around_step: opts.around_step, window: windowSize } : {}),
        totalSteps: sync.totalSteps,
        maxStepIndex: sync.maxStepIndex,
        maxChars: rawMaxChars,
        truncated: false,
        steps: [],
      };
    }

    const hasMoreRows = rows.length > MAX_READ_STEPS_RETURN;
    const pageRows = hasMoreRows ? rows.slice(0, MAX_READ_STEPS_RETURN) : rows;
    const nextStep = hasMoreRows ? Number(rows[MAX_READ_STEPS_RETURN].step_index) : null;

    // Water-filling allocation so short steps keep full text and long steps share remaining budget fairly.
    const sortedIndices = pageRows
      .map((r, idx) => ({ idx, len: r.raw_text.length }))
      .sort((a, b) => a.len - b.len);

    let remainingBudget = rawMaxChars;
    let remainingCount = pageRows.length;
    const allocatedCaps = new Array(pageRows.length).fill(0);

    for (let i = 0; i < sortedIndices.length; i += 1) {
      const fairShare = Math.floor(remainingBudget / remainingCount);
      const item = sortedIndices[i];
      if (item.len <= fairShare) {
        allocatedCaps[item.idx] = item.len;
        remainingBudget -= item.len;
        remainingCount -= 1;
      } else {
        for (let j = i; j < sortedIndices.length; j += 1) {
          const remItem = sortedIndices[j];
          const extra = j - i < remainingBudget % remainingCount ? 1 : 0;
          allocatedCaps[remItem.idx] = fairShare + extra;
        }
        break;
      }
    }

    let anyTruncated = false;
    const steps = pageRows.map((row, idx) => {
      const cap = allocatedCaps[idx];
      const clipped = truncateContentFairly(row.raw_text, cap);
      if (clipped.truncated) {
        anyTruncated = true;
      }
      return {
        step_index: Number(row.step_index),
        source: row.source,
        type: row.type,
        created_at: row.created_at,
        chars: Number(row.chars ?? 0),
        content: clipped.text,
        files: safeParseFilesJson(row.files_json),
        truncated: clipped.truncated,
      };
    });

    return {
      ok: true,
      found: true,
      conversationId: sync.conversationId,
      startStep: resolvedStart,
      endStep: resolvedEnd,
      ...(hasAroundArg ? { around_step: opts.around_step, window: windowSize } : {}),
      totalSteps: sync.totalSteps,
      maxStepIndex: sync.maxStepIndex,
      maxChars: rawMaxChars,
      truncated: anyTruncated || hasMoreRows,
      ...(nextStep !== null ? { next_step: nextStep } : {}),
      steps,
    };
  } finally {
    closeDbQuietly(db);
    if (sync.dbPath) {
      verifyAndEnforcePrivateDbFiles(sync.dbPath);
      if (sync.didWrite) {
        runPostQueryCachePrune(sync.dbPath, envOpts);
      }
    }
  }
}

/**
 * Return recent high-level timeline entries for a conversation transcript.
 */
export function getTranscriptTimeline(conversationId, options = {}, envOpts = {}) {
  const opts = assertPlainOptions(options);
  const kind = opts.kind ?? 'all';
  if (typeof kind !== 'string' || !VALID_TIMELINE_KINDS.has(kind)) {
    throw makeCodedError(`Invalid timeline kind: ${kind}`, 'INVALID_ARGUMENT');
  }

  const rawLimit = opts.limit ?? 20;
  if (!Number.isInteger(rawLimit) || rawLimit < 1) {
    throw makeCodedError('limit must be a positive integer', 'INVALID_ARGUMENT');
  }
  const limit = Math.min(50, rawLimit);

  let includeSystem = false;
  if (opts.include_system !== undefined) {
    if (typeof opts.include_system !== 'boolean') {
      throw makeCodedError('include_system must be a boolean', 'INVALID_ARGUMENT');
    }
    includeSystem = opts.include_system;
  }

  const sync = syncConversationIndex(conversationId, { ...envOpts, keepOpen: true, skipCachePrune: true });
  if (!sync.found) {
    return {
      ok: false,
      found: false,
      reason: sync.reason,
      conversationId: sync.conversationId,
      kind,
      total_steps: 0,
      entries: [],
    };
  }

  let db = sync.db ?? null;
  try {
    if (!db) {
      db = new DatabaseSync(sync.dbPath);
      configureDbPragmas(db);
    }

    const conditions = [];
    if (kind === 'user') {
      conditions.push("(UPPER(type) = 'USER_INPUT' OR (LOWER(source) = 'user' AND UPPER(type) NOT IN ('GENERIC', 'SYSTEM_MESSAGE', 'CHECKPOINT', 'ERROR_MESSAGE', 'TOOL_CALL', 'TOOL_RESULT')))");
    } else if (kind === 'files') {
      conditions.push("files_json != '[]' AND files_json != ''");
    }
    if (!includeSystem && kind !== 'user') {
      conditions.push('is_noise = 0');
    }
    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const rows = db
      .prepare(
        `SELECT step_index, created_at, source, type, preview_text, files_json,
                LENGTH(raw_text) AS chars
         FROM steps
         ${whereSql}
         ORDER BY step_index DESC
         LIMIT ?`
      )
      .all(limit);

    const entries = rows.map((row) => {
      const summaryText = typeof row.preview_text === 'string'
        ? row.preview_text.replace(/\s+/g, ' ').trim()
        : '';
      const summary = summaryText.length > 220
        ? `${safeSlice(summaryText, 0, 217).trimEnd()}...`
        : summaryText;

      return {
        step_index: Number(row.step_index),
        created_at: row.created_at,
        source: row.source,
        type: row.type,
        chars: Number(row.chars ?? 0),
        summary,
        files: safeParseFilesJson(row.files_json),
      };
    });

    return {
      ok: true,
      found: true,
      conversationId: sync.conversationId,
      kind,
      limit,
      total_steps: sync.totalSteps,
      max_step_index: sync.maxStepIndex,
      entries,
    };
  } finally {
    closeDbQuietly(db);
    if (sync.dbPath) {
      verifyAndEnforcePrivateDbFiles(sync.dbPath);
      if (sync.didWrite) {
        runPostQueryCachePrune(sync.dbPath, envOpts);
      }
    }
  }
}

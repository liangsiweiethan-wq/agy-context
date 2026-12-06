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
  assertCacheOutsideBrainDir,
  enforcePrivateFileModes,
  ensurePrivateCacheDir,
  openTranscriptReadOnly,
  resolveBrainDir,
  resolveCacheDbPath,
  resolveCacheDir,
  validateConversationId,
} from './paths.mjs';
import {
  extractHighlightTerms,
  segmentCjkForFts,
  tokenizeSearchQuery,
} from './tokenizer.mjs';
import { parseJsonlFd } from './extractor.mjs';

const SCHEMA_VERSION = '3';
const FINGERPRINT_WINDOW_BYTES = 4096;
const MAX_READ_STEPS_RETURN = 50;
const VALID_ROLES = new Set(['all', 'user', 'assistant', 'error', 'tool', 'system']);
const VALID_SORTS = new Set(['hybrid', 'recent', 'relevance']);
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
    preview_text TEXT NOT NULL,
    files_json TEXT NOT NULL
  );

  CREATE VIRTUAL TABLE IF NOT EXISTS steps_fts USING fts5(
    raw_text,
    cjk_bigrams,
    tokenize='unicode61'
  );
`;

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

function configureDbPragmas(db) {
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
}

function readSchemaAndMeta(db) {
  const existing = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('meta', 'steps', 'steps_fts')")
    .all();
  const names = new Set(existing.map((row) => row.name));
  const hasCompleteSchema = names.has('meta') && names.has('steps') && names.has('steps_fts');

  if (!hasCompleteSchema) {
    return { hasCompleteSchema: false, meta: Object.create(null) };
  }

  const metaRows = db.prepare('SELECT key, value FROM meta').all();
  const meta = Object.create(null);
  for (const row of metaRows) {
    meta[row.key] = row.value;
  }

  return { hasCompleteSchema: true, meta };
}

function isGenuineCorruptionError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.errcode === 11 || err.errcode === 26) {
    return true;
  }
  const detail = `${err.errstr ?? ''} ${err.message ?? ''}`;
  return err.code === 'ERR_SQLITE_ERROR' && /malformed|not a database|corrupt|file is encrypted/i.test(detail);
}

function openCacheDatabase(dbPath) {
  assertNotSymlinkIfExists(dbPath);
  assertNotSymlinkIfExists(`${dbPath}-wal`);
  assertNotSymlinkIfExists(`${dbPath}-shm`);

  let db = null;
  try {
    db = new DatabaseSync(dbPath);
    configureDbPragmas(db);
    const { hasCompleteSchema, meta } = readSchemaAndMeta(db);
    if (!hasCompleteSchema) {
      db.exec(SCHEMA_SQL);
    }
    verifyAndEnforcePrivateDbFiles(dbPath);
    return { db, hasCompleteSchema, meta, corruptRecovered: false };
  } catch (err) {
    closeDbQuietly(db);
    if (!isGenuineCorruptionError(err)) {
      throw err;
    }
    // Recover only on genuine SQLite file corruption, never on BUSY/EACCES
    removeDbFilesQuietly(dbPath);
    const freshDb = new DatabaseSync(dbPath);
    try {
      configureDbPragmas(freshDb);
      freshDb.exec(SCHEMA_SQL);
      verifyAndEnforcePrivateDbFiles(dbPath);
      return {
        db: freshDb,
        hasCompleteSchema: false,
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
  let dbPath = null;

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

    ensurePrivateCacheDir(opts);
    dbPath = resolveCacheDbPath(validId, opts);

    const opened = openCacheDatabase(dbPath);
    db = opened.db;

    if (isMetaMatchedUpToDate(opened.meta, opened.hasCompleteSchema, opened.corruptRecovered, sourceInfo)) {
      const { totalSteps, maxStepIndex } = getStatsSummary(db);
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
      };
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      const { hasCompleteSchema, meta } = readSchemaAndMeta(db);
      if (isMetaMatchedUpToDate(meta, hasCompleteSchema, opened.corruptRecovered, sourceInfo)) {
        const { totalSteps, maxStepIndex } = getStatsSummary(db);
        db.exec('COMMIT');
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

      if (needsRebuild) {
        db.exec('DROP TABLE IF EXISTS steps_fts; DROP TABLE IF EXISTS steps; DELETE FROM meta;');
        db.exec(SCHEMA_SQL);
      }

      const readFromOffset = needsRebuild ? 0 : savedByteOffset;
      const deleteFtsStmt = db.prepare('DELETE FROM steps_fts WHERE rowid = ?');
      const insertFtsStmt = db.prepare(
        'INSERT INTO steps_fts(rowid, raw_text, cjk_bigrams) VALUES (?, ?, ?)'
      );
      const upsertStepStmt = db.prepare(`
        INSERT OR REPLACE INTO steps (
          step_index, source, type, created_at, raw_text, preview_text, files_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      let addedSteps = 0;
      const parsed = parseJsonlFd(fd, readFromOffset, fileSize, (rec) => {
        const filesJson = JSON.stringify(Array.isArray(rec.files) ? rec.files : []);
        const segmentedRaw = segmentCjkForFts(rec.raw_text);
        deleteFtsStmt.run(rec.step_index);
        insertFtsStmt.run(rec.step_index, segmentedRaw, rec.cjk_bigrams ?? '');
        upsertStepStmt.run(
          rec.step_index,
          rec.source,
          rec.type,
          rec.created_at,
          rec.raw_text,
          rec.preview_text,
          filesJson
        );
        addedSteps += 1;
      });

      const newByteOffset = parsed.nextByteOffset;
      const newPrefixSha256 = computeOffsetFingerprint(fd, newByteOffset);
      const { totalSteps, maxStepIndex } = getStatsSummary(db);

      const upsertMetaStmt = db.prepare(
        'INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)'
      );
      const nowIso = new Date().toISOString();
      const metaEntries = [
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
        ['updated_at', nowIso],
      ];
      for (const [k, v] of metaEntries) {
        upsertMetaStmt.run(k, v);
      }

      db.exec('COMMIT');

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
    if (dbPath) {
      verifyAndEnforcePrivateDbFiles(dbPath);
    }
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

  let start = bestStart;
  let end = Math.min(normalized.length, start + maxLen);
  if (end === normalized.length) {
    start = Math.max(0, end - maxLen);
  }

  const hasPrefix = start > 0;
  const hasSuffix = end < normalized.length;
  const reserved = (hasPrefix ? 3 : 0) + (hasSuffix ? 3 : 0);
  const innerBudget = Math.max(10, maxLen - reserved);

  if (hasPrefix && start + 14 < bestAnchor) {
    const spaceIdx = normalized.indexOf(' ', start);
    if (spaceIdx !== -1 && spaceIdx - start <= 14 && spaceIdx + 1 < bestAnchor) {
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

/**
 * Search a synced conversation transcript with FTS5, single-CJK fallback, and hybrid ranking.
 */
export function searchTranscript(conversationId, query, options = {}, envOpts = {}) {
  if (typeof query !== 'string') {
    throw new TypeError('query must be a string');
  }

  const role = options.role ?? 'all';
  if (!VALID_ROLES.has(role)) {
    throw new Error(`Invalid role: ${role}`);
  }

  const sort = options.sort ?? 'hybrid';
  if (!VALID_SORTS.has(sort)) {
    throw new Error(`Invalid sort: ${sort}`);
  }

  const afterStep = options.after_step ?? null;
  if (afterStep !== null && (!Number.isInteger(afterStep) || afterStep < 0)) {
    throw new Error('after_step must be a non-negative integer');
  }

  const beforeStep = options.before_step ?? null;
  if (beforeStep !== null && (!Number.isInteger(beforeStep) || beforeStep < 0)) {
    throw new Error('before_step must be a non-negative integer');
  }

  const rawLimit = options.limit ?? 8;
  if (!Number.isInteger(rawLimit) || rawLimit < 1) {
    throw new Error('limit must be a positive integer');
  }
  const limit = Math.min(20, rawLimit);

  const sync = syncConversationIndex(conversationId, envOpts);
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

  const tokenized = tokenizeSearchQuery(query);
  if (tokenized.isEmpty) {
    return {
      ok: true,
      found: true,
      conversationId: sync.conversationId,
      query,
      role,
      sort,
      totalSteps: sync.totalSteps,
      maxStepIndex: sync.maxStepIndex,
      totalMatches: 0,
      hits: [],
    };
  }

  if (afterStep !== null && beforeStep !== null && afterStep > beforeStep) {
    return {
      ok: true,
      found: true,
      conversationId: sync.conversationId,
      query,
      role,
      sort,
      totalSteps: sync.totalSteps,
      maxStepIndex: sync.maxStepIndex,
      totalMatches: 0,
      hits: [],
    };
  }

  const highlightTerms = extractHighlightTerms(query);
  const singleCjkChars = Array.isArray(tokenized.singleCjkChars) ? tokenized.singleCjkChars : [];
  const cjkRuns = Array.isArray(tokenized.cjkRuns) ? tokenized.cjkRuns : [];
  const ftsMatch = typeof tokenized.ftsMatch === 'string' && tokenized.ftsMatch.length > 0
    ? tokenized.ftsMatch
    : null;

  let db = null;
  try {
    db = new DatabaseSync(sync.dbPath);
    configureDbPragmas(db);

    const conditions = [];
    const baseParams = [];

    if (ftsMatch) {
      conditions.push('steps_fts MATCH ?');
      baseParams.push(ftsMatch);
    }

    for (const ch of singleCjkChars) {
      conditions.push('INSTR(s.raw_text, ?) > 0');
      baseParams.push(ch);
    }

    for (const run of cjkRuns) {
      conditions.push('INSTR(s.raw_text, ?) > 0');
      baseParams.push(run);
    }

    const roleClause = buildRoleFilterClause(role, 's');
    if (roleClause) {
      conditions.push(roleClause);
    }

    if (afterStep !== null) {
      conditions.push('s.step_index >= ?');
      baseParams.push(afterStep);
    }
    if (beforeStep !== null) {
      conditions.push('s.step_index <= ?');
      baseParams.push(beforeStep);
    }

    const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const fromSql = ftsMatch
      ? 'FROM steps_fts JOIN steps s ON s.step_index = steps_fts.rowid'
      : 'FROM steps s';

    let scoreSelect = '0.0 AS bm25_score';
    const scoreParams = [];
    if (ftsMatch) {
      scoreSelect = 'bm25(steps_fts) AS bm25_score';
    } else if (singleCjkChars.length > 0) {
      const occExprs = singleCjkChars.map(() => '(LENGTH(s.raw_text) - LENGTH(REPLACE(s.raw_text, ?, \'\')))');
      scoreSelect = `-(${occExprs.join(' + ')}) AS bm25_score`;
      for (const ch of singleCjkChars) {
        scoreParams.push(ch);
      }
    }

    const countRow = db
      .prepare(`SELECT COUNT(*) AS cnt ${fromSql} ${whereSql}`)
      .get(...baseParams);
    const totalMatches = Number(countRow?.cnt ?? 0);

    if (totalMatches === 0) {
      return {
        ok: true,
        found: true,
        conversationId: sync.conversationId,
        query,
        role,
        sort,
        totalSteps: sync.totalSteps,
        maxStepIndex: sync.maxStepIndex,
        totalMatches: 0,
        hits: [],
      };
    }

    let candidates = [];
    if (sort === 'recent') {
      candidates = db
        .prepare(
          `SELECT s.step_index, s.source, s.type, s.created_at, s.raw_text, s.preview_text, s.files_json, ${scoreSelect}
           ${fromSql} ${whereSql}
           ORDER BY s.step_index DESC
           LIMIT ?`
        )
        .all(...scoreParams, ...baseParams, limit);
    } else if (sort === 'relevance') {
      const orderSql = ftsMatch
        ? 'ORDER BY bm25(steps_fts) ASC, s.step_index DESC'
        : 'ORDER BY bm25_score ASC, s.step_index DESC';
      candidates = db
        .prepare(
          `SELECT s.step_index, s.source, s.type, s.created_at, s.raw_text, s.preview_text, s.files_json, ${scoreSelect}
           ${fromSql} ${whereSql}
           ${orderSql}
           LIMIT ?`
        )
        .all(...scoreParams, ...baseParams, limit);
    } else {
      const candidateMap = new Map();
      const orderByRel = ftsMatch
        ? 'ORDER BY bm25(steps_fts) ASC, s.step_index DESC'
        : 'ORDER BY bm25_score ASC, s.step_index DESC';

      const relRows = db
        .prepare(
          `SELECT s.step_index, s.source, s.type, s.created_at, s.raw_text, s.preview_text, s.files_json, ${scoreSelect}
           ${fromSql} ${whereSql}
           ${orderByRel}
           LIMIT 400`
        )
        .all(...scoreParams, ...baseParams);
      for (const row of relRows) {
        candidateMap.set(Number(row.step_index), row);
      }

      if (totalMatches > relRows.length) {
        const recRows = db
          .prepare(
            `SELECT s.step_index, s.source, s.type, s.created_at, s.raw_text, s.preview_text, s.files_json, ${scoreSelect}
             ${fromSql} ${whereSql}
             ORDER BY s.step_index DESC
             LIMIT 200`
          )
          .all(...scoreParams, ...baseParams);
        for (const row of recRows) {
          if (!candidateMap.has(Number(row.step_index))) {
            candidateMap.set(Number(row.step_index), row);
          }
        }
      }

      candidates = Array.from(candidateMap.values());
    }

    const denomStep = Math.max(1, sync.maxStepIndex);
    const scored = candidates.map((row) => {
      let negBm25;
      if (ftsMatch) {
        negBm25 = -Number(row.bm25_score ?? 0);
        if (!Number.isFinite(negBm25) || negBm25 < 0) negBm25 = 0;
      } else {
        let hitsCount = 0;
        for (const ch of singleCjkChars) {
          hitsCount += countOccurrences(row.raw_text, ch);
        }
        negBm25 = hitsCount;
      }
      return { row, negBm25 };
    });

    const maxNeg = scored.reduce((acc, item) => (item.negBm25 > acc ? item.negBm25 : acc), 0);

    const ranked = scored.map(({ row, negBm25 }) => {
      const stepIndex = Number(row.step_index);
      const relNorm = maxNeg > 0 ? Math.min(1, negBm25 / maxNeg) : 1;
      const recency = stepIndex / denomStep;
      const roleBoost = getRoleBoost(row.type);
      const hybridScore = 0.60 * relNorm + 0.32 * recency + roleBoost;

      let displayScore = hybridScore;
      if (sort === 'recent') displayScore = recency;
      else if (sort === 'relevance') displayScore = relNorm;

      return {
        step_index: stepIndex,
        source: row.source,
        type: row.type,
        created_at: row.created_at,
        score: Number(displayScore.toFixed(4)),
        negBm25,
        hybridScore,
        snippet: makeSnippet(row.raw_text, highlightTerms, 280),
        files: safeParseFilesJson(row.files_json),
      };
    });

    if (sort === 'recent') {
      ranked.sort((a, b) => b.step_index - a.step_index);
    } else if (sort === 'relevance') {
      ranked.sort((a, b) => {
        if (b.negBm25 !== a.negBm25) return b.negBm25 - a.negBm25;
        return b.step_index - a.step_index;
      });
    } else {
      ranked.sort((a, b) => {
        if (b.hybridScore !== a.hybridScore) return b.hybridScore - a.hybridScore;
        return b.step_index - a.step_index;
      });
    }

    const hits = ranked.slice(0, limit).map(({ negBm25: _n, hybridScore: _h, ...hit }) => hit);

    return {
      ok: true,
      found: true,
      conversationId: sync.conversationId,
      query,
      role,
      sort,
      totalSteps: sync.totalSteps,
      maxStepIndex: sync.maxStepIndex,
      totalMatches,
      hits,
    };
  } finally {
    closeDbQuietly(db);
    verifyAndEnforcePrivateDbFiles(sync.dbPath);
  }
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
 * Read a bounded range of steps [startStep..endStep] with fair character-budget truncation.
 */
export function readTranscriptSteps(conversationId, startStep, endStep, options = {}, envOpts = {}) {
  if (!Number.isInteger(startStep) || startStep < 0) {
    throw new Error('start_step must be a non-negative integer');
  }
  if (!Number.isInteger(endStep) || endStep < 0) {
    throw new Error('end_step must be a non-negative integer');
  }
  if (startStep > endStep) {
    throw new Error('start_step must be <= end_step');
  }

  const rawMaxChars = options.max_chars ?? 3200;
  if (!Number.isInteger(rawMaxChars) || rawMaxChars < 200 || rawMaxChars > 3800) {
    throw new Error('max_chars must be an integer between 200 and 3800');
  }

  const sync = syncConversationIndex(conversationId, envOpts);
  if (!sync.found) {
    return {
      ok: false,
      found: false,
      reason: sync.reason,
      conversationId: sync.conversationId,
      startStep,
      endStep,
      steps: [],
    };
  }

  let db = null;
  try {
    db = new DatabaseSync(sync.dbPath);
    configureDbPragmas(db);

    const rows = db
      .prepare(
        `SELECT step_index, source, type, created_at, raw_text, files_json
         FROM steps
         WHERE step_index BETWEEN ? AND ?
         ORDER BY step_index ASC
         LIMIT ?`
      )
      .all(startStep, endStep, MAX_READ_STEPS_RETURN + 1);

    if (rows.length === 0) {
      return {
        ok: true,
        found: true,
        conversationId: sync.conversationId,
        startStep,
        endStep,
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
        content: clipped.text,
        files: safeParseFilesJson(row.files_json),
        truncated: clipped.truncated,
      };
    });

    return {
      ok: true,
      found: true,
      conversationId: sync.conversationId,
      startStep,
      endStep,
      totalSteps: sync.totalSteps,
      maxStepIndex: sync.maxStepIndex,
      maxChars: rawMaxChars,
      truncated: anyTruncated || hasMoreRows,
      ...(nextStep !== null ? { next_step: nextStep } : {}),
      steps,
    };
  } finally {
    closeDbQuietly(db);
    verifyAndEnforcePrivateDbFiles(sync.dbPath);
  }
}

/**
 * Return recent high-level timeline entries for a conversation transcript.
 */
export function getTranscriptTimeline(conversationId, options = {}, envOpts = {}) {
  const kind = options.kind ?? 'all';
  if (!VALID_TIMELINE_KINDS.has(kind)) {
    throw new Error(`Invalid timeline kind: ${kind}`);
  }

  const rawLimit = options.limit ?? 20;
  if (!Number.isInteger(rawLimit) || rawLimit < 1) {
    throw new Error('limit must be a positive integer');
  }
  const limit = Math.min(50, rawLimit);

  const sync = syncConversationIndex(conversationId, envOpts);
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

  let db = null;
  try {
    db = new DatabaseSync(sync.dbPath);
    configureDbPragmas(db);

    let whereSql = '';
    if (kind === 'user') {
      whereSql = "WHERE (UPPER(type) = 'USER_INPUT' OR (LOWER(source) = 'user' AND UPPER(type) NOT IN ('GENERIC', 'SYSTEM_MESSAGE', 'CHECKPOINT', 'ERROR_MESSAGE', 'TOOL_CALL', 'TOOL_RESULT')))";
    } else if (kind === 'files') {
      whereSql = "WHERE files_json != '[]' AND files_json != ''";
    }

    const rows = db
      .prepare(
        `SELECT step_index, created_at, source, type, preview_text, files_json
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
    verifyAndEnforcePrivateDbFiles(sync.dbPath);
  }
}

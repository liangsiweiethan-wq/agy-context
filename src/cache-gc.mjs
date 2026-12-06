import { lstatSync, opendirSync, realpathSync, unlinkSync, utimesSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { assertCacheOutsideBrainDir } from './paths.mjs';

export const DEFAULT_MAX_CACHE_BYTES = 256 * 1024 * 1024;
export const DEFAULT_MAX_CACHE_FILES = 100;
export const PRUNE_TARGET_RATIO = 0.85;
export const PRUNE_THROTTLE_MS = 5 * 60 * 1000;
const LRU_TOUCH_THROTTLE_MS = 60 * 1000;
const SAFE_CACHE_STEM_RE = /^[A-Za-z0-9._-]{1,128}$/;
const EXPECTED_PLUGIN_ID = 'agy-transcript-search';
const ALLOWED_SCHEMA_VERSIONS = new Set(['1', '2', '3', '4', '5']);
const ALLOWED_SOURCE_FILES = new Set(['transcript.jsonl', 'transcript_full.jsonl']);
const REQUIRED_STEPS_COLUMNS = ['step_index', 'source', 'type', 'created_at', 'raw_text', 'preview_text', 'files_json'];
const REQUIRED_META_COLUMNS = ['key', 'value'];

const lastPruneByCacheDir = new Map();
const lastTouchByDbPath = new Map();

function makeCodedError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function normalizePathKey(targetPath) {
  return process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
}

function resolveWithRealParent(targetPath) {
  const abs = resolve(targetPath);
  try {
    return join(realpathSync(dirname(abs)), basename(abs));
  } catch {
    return abs;
  }
}

function lstatBigIntOrNull(targetPath) {
  try {
    return lstatSync(targetPath, { bigint: true });
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return null;
    }
    throw err;
  }
}

function parseNonNegIntEnv(rawValue) {
  if (typeof rawValue !== 'string') return null;
  const trimmed = rawValue.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/**
 * Resolve cache byte and file-count caps from explicit options, environment variables, or defaults.
 */
export function resolveCachePruneLimits(opts = {}) {
  let maxCacheBytes = DEFAULT_MAX_CACHE_BYTES;
  if (opts?.maxCacheBytes !== undefined && opts?.maxCacheBytes !== null) {
    if (typeof opts.maxCacheBytes !== 'number' || !Number.isFinite(opts.maxCacheBytes) || opts.maxCacheBytes < 0) {
      throw makeCodedError('maxCacheBytes must be a finite non-negative number', 'INVALID_ARGUMENT');
    }
    maxCacheBytes = Math.floor(opts.maxCacheBytes);
  } else {
    const envMb = parseNonNegIntEnv(process.env.AGY_TRANSCRIPT_CACHE_MAX_MB);
    if (envMb !== null) {
      const scaled = envMb * 1024 * 1024;
      if (Number.isSafeInteger(scaled)) {
        maxCacheBytes = scaled;
      }
    }
  }

  let maxCacheFiles = DEFAULT_MAX_CACHE_FILES;
  if (opts?.maxCacheFiles !== undefined && opts?.maxCacheFiles !== null) {
    if (!Number.isInteger(opts.maxCacheFiles) || opts.maxCacheFiles < 0) {
      throw makeCodedError('maxCacheFiles must be a non-negative integer', 'INVALID_ARGUMENT');
    }
    maxCacheFiles = opts.maxCacheFiles;
  } else {
    const envFiles = parseNonNegIntEnv(process.env.AGY_TRANSCRIPT_CACHE_MAX_FILES);
    if (envFiles !== null) {
      maxCacheFiles = envFiles;
    }
  }

  return { maxCacheBytes, maxCacheFiles };
}

function verifyOwnedCacheDb(dbPath, hasWalFile = false) {
  let db = null;
  try {
    if (hasWalFile) {
      db = new DatabaseSync(dbPath, { readOnly: true });
    } else {
      const roUrl = pathToFileURL(dbPath);
      roUrl.search = '?immutable=1';
      db = new DatabaseSync(roUrl.href, { readOnly: true });
    }
    db.exec('PRAGMA busy_timeout = 0;');

    const tables = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('meta', 'steps', 'steps_fts')")
      .all();
    const tableSqlByName = new Map(tables.map((r) => [r.name, typeof r.sql === 'string' ? r.sql : '']));
    if (!tableSqlByName.has('meta') || !tableSqlByName.has('steps') || !tableSqlByName.has('steps_fts')) {
      return { owned: false, busy: false };
    }

    const ftsSql = tableSqlByName.get('steps_fts') ?? '';
    if (!/CREATE\s+VIRTUAL\s+TABLE\b[\s\S]*\bUSING\s+fts5\b/i.test(ftsSql) || !ftsSql.toLowerCase().includes('cjk_bigrams')) {
      return { owned: false, busy: false };
    }

    const stepsCols = new Set(
      db.prepare('PRAGMA table_info(steps)').all().map((r) => r.name)
    );
    for (const col of REQUIRED_STEPS_COLUMNS) {
      if (!stepsCols.has(col)) {
        return { owned: false, busy: false };
      }
    }

    const metaCols = new Set(
      db.prepare('PRAGMA table_info(meta)').all().map((r) => r.name)
    );
    for (const col of REQUIRED_META_COLUMNS) {
      if (!metaCols.has(col)) {
        return { owned: false, busy: false };
      }
    }

    const metaRows = db
      .prepare("SELECT key, value FROM meta WHERE key IN ('schema_version', 'source_file', 'plugin_id')")
      .all();
    const meta = Object.create(null);
    for (const r of metaRows) {
      meta[r.key] = r.value;
    }

    const hasValidSchema = typeof meta.schema_version === 'string' && ALLOWED_SCHEMA_VERSIONS.has(meta.schema_version);
    const hasValidSourceFile = typeof meta.source_file === 'string' && ALLOWED_SOURCE_FILES.has(meta.source_file);
    const hasValidPluginId = meta.plugin_id === undefined || meta.plugin_id === EXPECTED_PLUGIN_ID;
    return { owned: hasValidSchema && hasValidSourceFile && hasValidPluginId, busy: false };
  } catch (err) {
    const detail = `${err?.errstr ?? ''} ${err?.message ?? ''}`;
    if (err?.errcode === 5 || err?.errcode === 6 || /busy|locked/i.test(detail)) {
      return { owned: false, busy: true };
    }
    return { owned: false, busy: false };
  } finally {
    if (db) {
      try {
        if (db.isOpen !== false) db.close();
      } catch {
        // Ignore close error
      }
    }
  }
}

function closeDbQuietly(db) {
  if (!db) return;
  try {
    db.exec('ROLLBACK;');
  } catch {
    // Ignore when no transaction is open
  }
  try {
    if (db.isOpen !== false) db.close();
  } catch {
    // Ignore close error
  }
}

/**
 * Safely evict a plugin cache DB by switching from WAL to DELETE under EXCLUSIVE locking mode
 * (which rejects active WAL readers and active writers via SQLITE_BUSY and checkpoints cleanly)
 * before holding BEGIN EXCLUSIVE to unlink on POSIX, or unlinking immediately after close on Windows.
 */
function evictDbExclusively(item) {
  const preStat = lstatBigIntOrNull(item.dbPath);
  if (!preStat || preStat.isSymbolicLink() || !preStat.isFile()) {
    return { unlinked: false, gone: !preStat };
  }
  if (preStat.dev !== item.dev || preStat.ino !== item.ino) {
    return { unlinked: false, gone: false };
  }

  let db = null;
  let mainRes = { unlinked: false, gone: false };
  try {
    db = new DatabaseSync(item.dbPath);
    db.exec('PRAGMA busy_timeout = 0;');
    db.exec('PRAGMA locking_mode = EXCLUSIVE;');
    const modeRow = db.prepare('PRAGMA journal_mode = DELETE;').get();
    if (String(modeRow?.journal_mode ?? '').toLowerCase() !== 'delete') {
      return { unlinked: false, gone: false };
    }
    db.exec('BEGIN EXCLUSIVE;');

    if (process.platform !== 'win32') {
      mainRes = tryUnlinkRegularFile(item.dbPath, { dev: item.dev, ino: item.ino });
    }
  } catch {
    return { unlinked: false, gone: false };
  } finally {
    closeDbQuietly(db);
  }

  if (process.platform === 'win32') {
    mainRes = tryUnlinkRegularFile(item.dbPath, { dev: item.dev, ino: item.ino });
  }
  return mainRes;
}

function isIgnorableUnlinkError(err) {
  return Boolean(err && (err.code === 'ENOENT' || err.code === 'EBUSY' || err.code === 'EPERM'));
}

function tryUnlinkRegularFile(filePath, expectedIdentity = null) {
  const st = lstatBigIntOrNull(filePath);
  if (!st) {
    return { unlinked: false, gone: true, freed: 0, refusedSymlink: false };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { unlinked: false, gone: false, freed: 0, refusedSymlink: true };
  }
  if (
    expectedIdentity
    && (st.dev !== expectedIdentity.dev || st.ino !== expectedIdentity.ino)
  ) {
    return { unlinked: false, gone: false, freed: 0, refusedSymlink: false };
  }
  const fileSize = Number(st.size);
  try {
    unlinkSync(filePath);
    return { unlinked: true, gone: true, freed: fileSize, refusedSymlink: false };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { unlinked: false, gone: true, freed: 0, refusedSymlink: false };
    }
    if (isIgnorableUnlinkError(err)) {
      return { unlinked: false, gone: false, freed: 0, refusedSymlink: false };
    }
    throw err;
  }
}

function collectProtectedTargets(opts) {
  const pathKeys = new Set();
  const devInos = new Set();
  const candidates = [];

  if (typeof opts?.protectedDbPath === 'string' && opts.protectedDbPath.trim()) {
    candidates.push(opts.protectedDbPath);
  }
  if (opts?.protectedDbPaths) {
    for (const p of opts.protectedDbPaths) {
      if (typeof p === 'string' && p.trim()) {
        candidates.push(p);
      }
    }
  }

  for (const raw of candidates) {
    const resolvedReal = resolveWithRealParent(raw);
    pathKeys.add(normalizePathKey(resolvedReal));
    const pStat = lstatBigIntOrNull(resolvedReal);
    if (pStat && !pStat.isSymbolicLink() && pStat.isFile()) {
      devInos.add(`${String(pStat.dev)}:${String(pStat.ino)}`);
    }
  }

  return { pathKeys, devInos };
}

/**
 * Throttled read-hit timestamp bump on the cache .sqlite file (never source logs)
 * so frequently searched warm caches retain LRU priority even on relatime/noatime volumes.
 */
export function touchCacheDbLru(dbPath) {
  if (typeof dbPath !== 'string' || !dbPath.trim()) return;
  const key = normalizePathKey(resolveWithRealParent(dbPath));
  const nowMs = Date.now();
  if (nowMs - (lastTouchByDbPath.get(key) ?? 0) < LRU_TOUCH_THROTTLE_MS) {
    return;
  }
  try {
    const st = lstatBigIntOrNull(dbPath);
    if (!st || st.isSymbolicLink() || !st.isFile()) return;
    const now = new Date(nowMs);
    utimesSync(dbPath, now, now);
    lastTouchByDbPath.set(key, nowMs);
  } catch {
    // Best-effort LRU recency update must never break reads
  }
}

/**
 * Evict oldest non-protected, verified plugin-owned SQLite cache DB groups (plus -wal/-shm)
 * using LRU timestamps down to PRUNE_TARGET_RATIO (85%) when byte or file-count caps are exceeded.
 */
export function pruneCacheDir(cacheDir, opts = {}) {
  if (typeof cacheDir !== 'string' || !cacheDir.trim()) {
    throw makeCodedError('cacheDir must be a non-empty string', 'INVALID_CACHE_DIR');
  }

  const targetCacheDir = resolve(cacheDir);
  const dirStat = lstatBigIntOrNull(targetCacheDir);
  if (!dirStat) {
    return { pruned: 0, kept: 0, freedBytes: 0, remainingBytes: 0, skipped: true };
  }
  if (dirStat.isSymbolicLink()) {
    throw makeCodedError(`Refusing symlink cache directory: ${targetCacheDir}`, 'SYMLINK_NOT_ALLOWED');
  }
  if (!dirStat.isDirectory()) {
    throw makeCodedError(`Cache path is not a directory: ${targetCacheDir}`, 'INVALID_CACHE_DIR');
  }

  const realCacheDir = realpathSync(targetCacheDir);
  if (typeof opts?.brainDir === 'string' && opts.brainDir.trim()) {
    assertCacheOutsideBrainDir(realCacheDir, opts.brainDir);
  }

  const { maxCacheBytes, maxCacheFiles } = resolveCachePruneLimits(opts);
  if (maxCacheBytes === 0 && maxCacheFiles === 0) {
    return { pruned: 0, kept: 0, freedBytes: 0, remainingBytes: 0, skipped: true };
  }

  const deadlineAt = Number.isFinite(opts?.deadlineAt) ? opts.deadlineAt : Infinity;
  if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
    return { pruned: 0, kept: 0, freedBytes: 0, remainingBytes: 0, skipped: true };
  }

  const protectedTargets = collectProtectedTargets(opts);
  const rawCandidates = [];
  let rawTotalBytes = 0;
  let timedOut = false;
  const dir = opendirSync(realCacheDir);

  // Pass 1: Stat-only scan (zero SQLite opens, uses mtimeNs so read probes never skew LRU).
  try {
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
      if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
        timedOut = true;
        break;
      }
      if (!entry.name.endsWith('.sqlite')) continue;
      if (entry.isSymbolicLink()) continue;
      const stem = entry.name.slice(0, -'.sqlite'.length);
      if (!SAFE_CACHE_STEM_RE.test(stem)) continue;

      const dbPath = join(realCacheDir, entry.name);
      const dbStat = lstatBigIntOrNull(dbPath);
      if (!dbStat || dbStat.isSymbolicLink() || !dbStat.isFile()) continue;

      let totalBytes = Number(dbStat.size);
      let lastUsedNs = dbStat.mtimeNs;
      let hasWalFile = false;
      const sidecars = { '-wal': null, '-shm': null };

      for (const suffix of ['-wal', '-shm']) {
        const compStat = lstatBigIntOrNull(`${dbPath}${suffix}`);
        if (!compStat || compStat.isSymbolicLink() || !compStat.isFile()) continue;
        sidecars[suffix] = { dev: compStat.dev, ino: compStat.ino };
        totalBytes += Number(compStat.size);
        if (suffix === '-wal' && compStat.size > 0n) {
          hasWalFile = true;
          if (compStat.mtimeNs > lastUsedNs) {
            lastUsedNs = compStat.mtimeNs;
          }
        }
      }

      rawCandidates.push({
        name: entry.name,
        dbPath,
        dev: dbStat.dev,
        ino: dbStat.ino,
        sidecars,
        hasWalFile,
        totalBytes,
        lastUsedNs,
      });
      rawTotalBytes += totalBytes;
    }
  } finally {
    try {
      dir.closeSync();
    } catch {
      // Ignore directory close error
    }
  }

  if (timedOut) {
    return {
      pruned: 0,
      kept: rawCandidates.length,
      freedBytes: 0,
      remainingBytes: rawTotalBytes,
      skipped: true,
    };
  }

  const rawOverByteCap = maxCacheBytes > 0 && rawTotalBytes > maxCacheBytes;
  const rawOverFileCap = maxCacheFiles > 0 && rawCandidates.length > maxCacheFiles;
  if (!rawOverByteCap && !rawOverFileCap) {
    return {
      pruned: 0,
      kept: rawCandidates.length,
      freedBytes: 0,
      remainingBytes: rawTotalBytes,
      skipped: false,
    };
  }

  // Pass 2: Verify plugin ownership lazily only when raw cache totals exceed configured limits.
  // Foreign or unverified busy DBs are ignored completely and never inflate quota against real caches.
  const entries = [];
  let totalCacheBytes = 0;
  for (const cand of rawCandidates) {
    if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
      return {
        pruned: 0,
        kept: rawCandidates.length,
        freedBytes: 0,
        remainingBytes: rawTotalBytes,
        skipped: true,
      };
    }

    const ownership = verifyOwnedCacheDb(cand.dbPath, cand.hasWalFile);
    if (!ownership.owned) {
      continue;
    }

    const samePath = protectedTargets.pathKeys.has(normalizePathKey(cand.dbPath));
    const sameIdentity = protectedTargets.devInos.has(`${String(cand.dev)}:${String(cand.ino)}`);
    entries.push({
      ...cand,
      isProtected: samePath || sameIdentity,
    });
    totalCacheBytes += cand.totalBytes;
  }

  const overByteCap = maxCacheBytes > 0 && totalCacheBytes > maxCacheBytes;
  const overFileCap = maxCacheFiles > 0 && entries.length > maxCacheFiles;
  if (!overByteCap && !overFileCap) {
    return {
      pruned: 0,
      kept: entries.length,
      freedBytes: 0,
      remainingBytes: totalCacheBytes,
      skipped: false,
    };
  }

  const targetBytes = maxCacheBytes > 0 ? Math.floor(maxCacheBytes * PRUNE_TARGET_RATIO) : Infinity;
  const targetFiles = maxCacheFiles > 0 ? Math.max(1, Math.floor(maxCacheFiles * PRUNE_TARGET_RATIO)) : Infinity;

  const evictable = entries
    .filter((item) => !item.isProtected)
    .sort((a, b) => {
      if (a.lastUsedNs !== b.lastUsedNs) {
        return a.lastUsedNs < b.lastUsedNs ? -1 : 1;
      }
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });

  let pruned = 0;
  let freedBytes = 0;
  let remainingBytes = totalCacheBytes;
  let remainingFiles = entries.length;

  for (const item of evictable) {
    if (remainingBytes <= targetBytes && remainingFiles <= targetFiles) {
      break;
    }
    if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
      break;
    }

    const mainRes = evictDbExclusively(item);
    if (!mainRes.gone) {
      continue;
    }

    let survivingBytes = 0;
    for (const suffix of ['-wal', '-shm']) {
      const compPath = `${item.dbPath}${suffix}`;
      const expectedComp = item.sidecars[suffix];
      if (expectedComp) {
        tryUnlinkRegularFile(compPath, expectedComp);
      }
      const afterComp = lstatBigIntOrNull(compPath);
      if (
        afterComp
        && !afterComp.isSymbolicLink()
        && afterComp.isFile()
        && expectedComp
        && afterComp.dev === expectedComp.dev
        && afterComp.ino === expectedComp.ino
      ) {
        survivingBytes += Number(afterComp.size);
      }
    }

    if (mainRes.unlinked) {
      pruned += 1;
    }
    const netFreed = Math.max(0, item.totalBytes - survivingBytes);
    remainingFiles = Math.max(0, remainingFiles - 1);
    freedBytes += netFreed;
    remainingBytes = Math.max(0, remainingBytes - netFreed);
  }

  return {
    pruned,
    kept: Math.max(0, remainingFiles),
    freedBytes,
    remainingBytes,
    skipped: false,
  };
}

/**
 * Throttled entry point invoked after cache index writes.
 */
export function maybePruneCacheDir(cacheDir, opts = {}) {
  if (typeof cacheDir !== 'string' || !cacheDir.trim()) {
    return { pruned: 0, kept: 0, freedBytes: 0, remainingBytes: 0, skipped: true };
  }
  const key = normalizePathKey(resolveWithRealParent(cacheDir));
  const now = Date.now();
  const forcePrune = opts?.forcePrune === true;

  if (!forcePrune) {
    const lastRun = lastPruneByCacheDir.get(key) ?? 0;
    if (now - lastRun < PRUNE_THROTTLE_MS) {
      return { pruned: 0, kept: 0, freedBytes: 0, remainingBytes: 0, skipped: true };
    }
  }

  const res = pruneCacheDir(cacheDir, opts);
  if (!res.skipped) {
    lastPruneByCacheDir.set(key, Date.now());
  }
  return res;
}

/**
 * Clear in-memory prune/touch throttle timestamps (for deterministic unit tests).
 */
export function resetPruneThrottleForTests() {
  lastPruneByCacheDir.clear();
  lastTouchByDbPath.clear();
}

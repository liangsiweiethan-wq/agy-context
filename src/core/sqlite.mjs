import { randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, constants as fsConstants, fstatSync, lstatSync,
  openSync, readdirSync, readSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { clampInt, makeCodedError } from './config.mjs';

const MAX_BUSY_TIMEOUT_MS = 30000;
const MALFORMED_LOCK_STALE_MS = 300000;
const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

function lstatOrNull(filePath, opts = undefined) {
  try { return lstatSync(filePath, opts); } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
}

/** Return true when `err` represents SQLite lock or busy contention. */
export function isSqliteBusyOrLocked(err) {
  if (!err || typeof err !== 'object') return false;
  if (Number.isInteger(err.errcode)) {
    const base = err.errcode & 0xff;
    if (base === 5 || base === 6) return true;
  }
  if (err.code === 'SQLITE_BUSY' || err.code === 'SQLITE_LOCKED') return true;
  const detail = `${err.errstr ?? ''} ${err.message ?? ''}`;
  return /\b(?:SQLITE_BUSY|SQLITE_LOCKED)\b|database is locked|database table is locked/i.test(detail);
}

/** Return true ONLY for genuine SQLite corruption/non-DB errors, never on busy/locked. */
export function isGenuineCorruptionError(err) {
  if (!err || typeof err !== 'object' || isSqliteBusyOrLocked(err)) return false;
  if (Number.isInteger(err.errcode)) {
    const base = err.errcode & 0xff;
    if (base === 11 || base === 26) return true;
  }
  const detail = `${err.errstr ?? ''} ${err.message ?? ''}`;
  if (/\b(?:SQLITE_CORRUPT|SQLITE_NOTADB)\b/i.test(detail)) return true;
  return err.code === 'ERR_SQLITE_ERROR' && /database disk image is malformed|file is not a database|not a database|file is encrypted/i.test(detail);
}

export function stripSqlComments(sql, maskQuotes = false) {
  if (typeof sql !== 'string' || !sql) return '';
  let out = '';
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i], next = sql[i + 1];
    if (ch === '\'' || ch === '"' || ch === '`') {
      const q = ch;
      if (!maskQuotes) out += ch; else out += ' ';
      while (++i < sql.length) {
        if (!maskQuotes) out += sql[i];
        if (sql[i] === q && sql[i + 1] === q) { if (!maskQuotes) out += sql[++i]; else i += 1; } else if (sql[i] === q) break;
      }
      if (maskQuotes) out += ' ';
    } else if (ch === '[') {
      if (!maskQuotes) out += ch; else out += ' ';
      while (++i < sql.length) { if (!maskQuotes) out += sql[i]; if (sql[i] === ']') break; }
      if (maskQuotes) out += ' ';
    } else if (ch === '-' && next === '-') {
      out += ' '; i += 1; while (i + 1 < sql.length && sql[i + 1] !== '\n') i += 1;
    } else if (ch === '/' && next === '*') {
      out += ' '; i += 2; while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1; i += 1;
    } else out += ch;
  }
  return out;
}

/** Wrap SQLite TEXT expression to return BLOB losslessly when embedded NUL bytes exist (Node 22 fix). */
export function sqlNulSafeText(expr) {
  return `CASE WHEN INSTR(CAST(${expr} AS BLOB), X'00') > 0 THEN CAST(${expr} AS BLOB) ELSE ${expr} END`;
}

/** Decode SQLite TEXT or BLOB (Uint8Array/ArrayBuffer) returned by sqlNulSafeText. */
export function decodeSqlText(val) {
  if (typeof val === 'string') return val;
  if (ArrayBuffer.isView(val)) return Buffer.from(val.buffer, val.byteOffset, val.byteLength).toString('utf8');
  if (val instanceof ArrayBuffer) return Buffer.from(val).toString('utf8');
  return null;
}

/** Return the path of any existing non-directory ancestor of `targetPath` (maps Windows ENOENT -> ENOTDIR). */
export function findNonDirAncestor(targetPath) {
  let probe = dirname(resolve(targetPath));
  while (true) {
    const st = lstatOrNull(probe);
    if (st) {
      if (!st.isSymbolicLink()) return st.isDirectory() ? null : probe;
      try { return statSync(probe).isDirectory() ? null : probe; } catch (err) {
        return err && (err.code === 'ENOTDIR' || err.code === 'ENOENT') ? probe : null;
      }
    }
    const parent = dirname(probe);
    if (parent === probe) return null;
    probe = parent;
  }
}

function lstatStrictOrMissing(filePath, invalidCode, retryWinTransient = false) {
  const maxTries = retryWinTransient && process.platform === 'win32' ? 10 : 1;
  for (let attempt = 0; attempt < maxTries; attempt += 1) {
    try { return lstatSync(filePath); } catch (err) {
      if (err && err.code === 'ENOENT') {
        if (findNonDirAncestor(filePath)) throw makeCodedError(`Invalid path component (not a directory): ${filePath}`, invalidCode);
        return null;
      }
      if (err && err.code === 'ENOTDIR') throw makeCodedError(`Invalid path component (not a directory): ${filePath}`, invalidCode);
      if (attempt + 1 < maxTries && err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES')) {
        Atomics.wait(SLEEP_CELL, 0, 0, 15);
        continue;
      }
      throw err;
    }
  }
  return null;
}

/** Reject symlinks, hardlinks (nlink > 1), non-regular files, and unowned SQLite DB/sidecars. */
export function assertDbFilesSafe(dbPath) {
  let mainExists = false;
  for (const cand of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]) {
    const st = lstatStrictOrMissing(cand, 'INVALID_DATA_FILE', cand !== dbPath);
    if (!st) continue;
    if (st.isSymbolicLink()) throw makeCodedError(`Refusing symlink in database path: ${cand}`, 'SYMLINK_NOT_ALLOWED');
    if (!st.isFile()) throw makeCodedError(`Database path is not a regular file: ${cand}`, 'INVALID_DATA_FILE');
    if (Number(st.nlink) > 1) throw makeCodedError(`Refusing hardlinked database file: ${cand}`, 'HARDLINK_NOT_ALLOWED');
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw makeCodedError(`Database file not owned by current user: ${cand}`, 'CACHE_OWNER_MISMATCH');
    }
    if (cand === dbPath) mainExists = true;
  }
  return mainExists;
}

function pruneOlderCorruptBackups(dbPath, keepTag) {
  const dir = dirname(dbPath), base = basename(dbPath);
  const prefixes = [`${base}.corrupt-`, `${base}-wal.corrupt-`, `${base}-shm.corrupt-`, `${base}-journal.corrupt-`];
  let entries;
  try { entries = readdirSync(dir); } catch { return; }
  for (const name of entries) {
    const matchedPrefix = prefixes.find((p) => name.startsWith(p));
    if (!matchedPrefix) continue;
    const tag = name.slice(matchedPrefix.length);
    if (tag === keepTag) continue;
    const full = join(dir, name);
    try {
      const st = lstatOrNull(full);
      if (st && !st.isSymbolicLink() && st.isFile() && Number(st.nlink) === 1) unlinkSync(full);
    } catch { /* best-effort old backup cleanup */ }
  }
}

/** Safely quarantine a corrupt DB and its WAL/SHM/journal sidecars without splitting active handles. */
export function quarantineCorruptDb(dbPath) {
  if (typeof dbPath !== 'string' || !dbPath.trim()) throw makeCodedError('dbPath must be a non-empty string', 'INVALID_ARGUMENT');
  assertDbFilesSafe(dbPath);
  const existing = [];
  for (const cand of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]) {
    const st = lstatOrNull(cand);
    if (st) existing.push(cand);
  }
  const tag = `${Date.now()}-${process.pid}`;
  const moved = [];
  try {
    for (const cand of existing) {
      const dest = `${cand}.corrupt-${tag}`;
      try {
        renameSync(cand, dest);
        if (process.platform !== 'win32') { try { chmodSync(dest, 0o600); } catch { /* ignore */ } }
        moved.push({ from: cand, to: dest });
      } catch (err) {
        if (err && err.code === 'ENOENT') continue;
        throw err;
      }
    }
    pruneOlderCorruptBackups(dbPath, tag);
    return moved;
  } catch (err) {
    for (let i = moved.length - 1; i >= 0; i -= 1) {
      try { renameSync(moved[i].to, moved[i].from); } catch { /* best-effort rollback */ }
    }
    const isBusy = err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'EACCES';
    const wrapped = makeCodedError(`Failed to quarantine corrupt database: ${err?.message || err}`, isBusy ? 'DB_QUARANTINE_BUSY' : 'DB_QUARANTINE_FAILED');
    wrapped.cause = err;
    throw wrapped;
  }
}

function isProcessDead(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try { process.kill(pid, 0); return false; } catch (err) { return err?.code === 'ESRCH'; }
}

function readLockSnapshot(filePath) {
  const st = lstatOrNull(filePath, { bigint: true });
  if (!st) return { exists: false };
  if (st.isSymbolicLink()) throw makeCodedError(`Refusing symlink lockfile: ${filePath}`, 'SYMLINK_NOT_ALLOWED');
  if (!st.isFile()) throw makeCodedError(`Invalid lockfile path: ${filePath}`, 'INVALID_DATA_FILE');
  if (st.nlink > 1n) throw makeCodedError(`Refusing hardlinked lockfile: ${filePath}`, 'HARDLINK_NOT_ALLOWED');

  let fd;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0));
    const fst = fstatSync(fd, { bigint: true });
    if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino) {
      return { exists: true, dev: st.dev, ino: st.ino, validMeta: false, pid: null, token: null, ageMs: 0 };
    }
    let meta = null;
    if (fst.size <= 1024n) {
      const buf = Buffer.allocUnsafe(Number(fst.size));
      const n = readSync(fd, buf, 0, buf.length, 0);
      try { meta = JSON.parse(buf.subarray(0, n).toString('utf8')); } catch { meta = null; }
    }
    const validMeta = Number.isInteger(meta?.pid) && meta.pid > 0 && typeof meta?.token === 'string' && meta.token.length > 0;
    const ageMs = Math.max(0, Date.now() - Number(fst.mtimeNs / 1000000n));
    return {
      exists: true, dev: fst.dev, ino: fst.ino, validMeta,
      pid: validMeta ? meta.pid : null, token: validMeta ? meta.token : null, ageMs,
    };
  } catch (err) {
    if (err && err.code === 'ENOENT') return { exists: false };
    throw err;
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

function isLockReapable(snap) {
  if (!snap.exists) return false;
  // Never steal a lock by age while its owner PID is alive (or EPERM-protected)
  if (snap.validMeta) return isProcessDead(snap.pid);
  return snap.ageMs > MALFORMED_LOCK_STALE_MS;
}

function unlinkIfSameFile(filePath, dev, ino) {
  const cur = lstatOrNull(filePath, { bigint: true });
  if (cur && !cur.isSymbolicLink() && cur.dev === dev && cur.ino === ino) {
    try { unlinkSync(filePath); } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
  }
}

function unlinkIfMatchedMeta(filePath, expected) {
  if (!expected) return;
  const cur = readLockSnapshot(filePath);
  if (!cur.exists || cur.dev !== expected.stat.dev || cur.ino !== expected.stat.ino) return;
  if (!cur.validMeta || cur.pid !== expected.pid || cur.token !== expected.token) return;
  try { unlinkSync(filePath); } catch (err) { if (!err || err.code !== 'ENOENT') throw err; }
}

function acquireExclusiveMetaLock(lockPath) {
  const pre = lstatOrNull(lockPath);
  if (pre?.isSymbolicLink()) throw makeCodedError(`Refusing symlink lockfile: ${lockPath}`, 'SYMLINK_NOT_ALLOWED');
  const token = randomBytes(16).toString('hex');
  const fd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_RDWR, 0o600);
  let committed = false;
  let createdStat = null;
  try {
    createdStat = fstatSync(fd, { bigint: true });
    writeFileSync(fd, JSON.stringify({ pid: process.pid, token }));
    if (process.platform !== 'win32') { try { chmodSync(lockPath, 0o600); } catch { /* ignore */ } }
    createdStat = fstatSync(fd, { bigint: true });
    committed = true;
    return { pid: process.pid, token, stat: createdStat };
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
    if (!committed && createdStat) {
      try { unlinkIfSameFile(lockPath, createdStat.dev, createdStat.ino); } catch { /* ignore cleanup error */ }
    }
  }
}

function tryReapStaleLock(lockPath) {
  const snap = readLockSnapshot(lockPath);
  if (!isLockReapable(snap)) return;

  const reapPath = `${lockPath}.reap`;
  let reapLock;
  try {
    reapLock = acquireExclusiveMetaLock(reapPath);
  } catch (err) {
    if (!err || err.code !== 'EEXIST') throw err;
    const rSnap = readLockSnapshot(reapPath);
    if (isLockReapable(rSnap)) {
      if (rSnap.validMeta) unlinkIfMatchedMeta(reapPath, { pid: rSnap.pid, token: rSnap.token, stat: { dev: rSnap.dev, ino: rSnap.ino } });
      else unlinkIfSameFile(reapPath, rSnap.dev, rSnap.ino);
    }
    return;
  }

  try {
    const cur = readLockSnapshot(lockPath);
    if (!cur.exists || cur.dev !== snap.dev || cur.ino !== snap.ino) return;
    const sameDeadOwner = snap.validMeta
      ? (cur.validMeta && cur.pid === snap.pid && cur.token === snap.token && isProcessDead(cur.pid))
      : (!cur.validMeta && cur.ageMs > MALFORMED_LOCK_STALE_MS);
    if (sameDeadOwner) unlinkIfSameFile(lockPath, cur.dev, cur.ino);
  } finally {
    try { unlinkIfMatchedMeta(reapPath, reapLock); } catch { /* best-effort .reap release */ }
  }
}

/** Serialize cross-process corruption recovery via exclusive advisory lockfile + double-check. */
export function recoverCorruptDbSafely(dbPath, verifyOpenFn, opts = {}) {
  if (typeof dbPath !== 'string' || !dbPath.trim()) throw makeCodedError('dbPath must be a non-empty string', 'INVALID_ARGUMENT');
  if (typeof verifyOpenFn !== 'function') throw makeCodedError('verifyOpenFn must be a function', 'INVALID_ARGUMENT');

  const lockPath = `${dbPath}.quarantine.lock`;
  const timeoutMs = Number.isFinite(opts?.lockTimeoutMs) ? Math.max(0, opts.lockTimeoutMs) : DEFAULT_LOCK_TIMEOUT_MS;
  const deadlineAt = Number.isFinite(opts?.deadlineAt) ? opts.deadlineAt : Date.now() + timeoutMs;

  let lockInfo = null;
  while (true) {
    try {
      lockInfo = acquireExclusiveMetaLock(lockPath);
      break;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') throw err;
      tryReapStaleLock(lockPath);
      const rem = deadlineAt - Date.now();
      if (rem <= 0) throw makeCodedError('Timed out waiting for corrupt database recovery lock', 'DB_QUARANTINE_LOCK_TIMEOUT');
      Atomics.wait(SLEEP_CELL, 0, 0, Math.min(20, Math.max(1, Math.floor(rem))));
    }
  }

  try {
    try { return verifyOpenFn(dbPath); } catch (err) {
      if (!isGenuineCorruptionError(err)) throw err;
    }
    quarantineCorruptDb(dbPath);
    return verifyOpenFn(dbPath);
  } finally {
    try { unlinkIfMatchedMeta(lockPath, lockInfo); } catch { /* best-effort lock release */ }
  }
}

/** Apply `PRAGMA busy_timeout` FIRST before any query or WAL switch, then WAL/NORMAL/FK. */
export function applyBasePragmas(db, busyTimeoutMs = 3000, opts = {}) {
  const safeBusy = clampInt(busyTimeoutMs, 0, MAX_BUSY_TIMEOUT_MS, 3000);
  db.exec(`PRAGMA busy_timeout = ${safeBusy};`);
  const retryUntil = Date.now() + Math.min(safeBusy, 500);
  while (true) {
    try {
      if (opts?.autoVacuumIncremental === true) db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
      const jm = String(db.prepare('PRAGMA journal_mode;').get()?.journal_mode ?? '').toLowerCase();
      if (jm !== 'wal') db.exec('PRAGMA journal_mode = WAL;');
      db.exec('PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
      return;
    } catch (err) {
      if (isSqliteBusyOrLocked(err) && Date.now() < retryUntil) {
        Atomics.wait(SLEEP_CELL, 0, 0, 15);
        continue;
      }
      throw err;
    }
  }
}

/** Prepare a write statement with BigInt rowid readback so >2^53 FTS5 shadow rowids never throw ERR_OUT_OF_RANGE. */
export function prepareWrite(db, sql) {
  const stmt = db.prepare(sql);
  stmt.setReadBigInts(true);
  return stmt;
}

const WIN_SHM_CONTENTION_CODES = new Set([15, 4618, 4874, 5130, 5386]);
function isTransientWalContention(err) {
  if (isSqliteBusyOrLocked(err)) return true;
  if (process.platform === 'win32' && err && typeof err === 'object') {
    if (Number.isInteger(err.errcode) && WIN_SHM_CONTENTION_CODES.has(err.errcode)) return true;
    if (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') return true;
  }
  return false;
}

/** Retry a synchronous SQLite op on transient busy/WAL-recovery errors that bypass PRAGMA busy_timeout. */
export function retryOnSqliteBusy(fn, deadlineAt, capMs = 500) {
  const now = Date.now();
  const budgetEnd = now + Math.max(0, Number(capMs) || 0);
  const limit = Number.isFinite(deadlineAt) ? Math.min(deadlineAt, budgetEnd) : budgetEnd;
  while (true) {
    try { return fn(); } catch (err) {
      if (isTransientWalContention(err) && Date.now() < limit) {
        Atomics.wait(SLEEP_CELL, 0, 0, 15);
        continue;
      }
      throw err;
    }
  }
}

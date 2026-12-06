import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export const PLUGIN_ID = 'agy-transcript-search';
export const CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

const TRANSCRIPT_CANDIDATES = Object.freeze([
  'transcript_full.jsonl',
  'transcript.jsonl',
]);

function makeCodedError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function pickValidPath(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/\$\{[^}]*\}/.test(trimmed)) return null;
  return resolve(trimmed);
}

function isPathInsideDir(parentDir, childPath) {
  const rel = relative(parentDir, childPath);
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);
}

function isRealPathInsideRoot(rootRealDir, targetRealPath) {
  const normRoot = process.platform === 'win32' ? rootRealDir.toLowerCase() : rootRealDir;
  const normTarget = process.platform === 'win32' ? targetRealPath.toLowerCase() : targetRealPath;
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normTarget.startsWith(prefix);
}

function sameRealPath(a, b) {
  if (process.platform === 'win32') {
    return a.toLowerCase() === b.toLowerCase();
  }
  return a === b;
}

function lstatOrNull(targetPath, opts = undefined) {
  try {
    return lstatSync(targetPath, opts);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return null;
    }
    throw err;
  }
}

function resolveRealishPath(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    throw makeCodedError('Directory path must be a non-empty string', 'INVALID_PATH');
  }
  let probe = resolve(targetPath);
  const trailing = [];

  while (true) {
    try {
      const realBase = realpathSync(probe);
      return trailing.length > 0 ? join(realBase, ...trailing.reverse()) : realBase;
    } catch (err) {
      if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) {
        throw err;
      }
      const parent = dirname(probe);
      if (parent === probe) {
        return resolve(targetPath);
      }
      trailing.push(basename(probe));
      probe = parent;
    }
  }
}

/**
 * Validate a conversation ID strictly against path traversal, reserved names, and unsafe characters.
 */
export function validateConversationId(id) {
  if (
    typeof id !== 'string'
    || id.length === 0
    || id.length > 128
    || /\s/.test(id)
    || id.includes('/')
    || id.includes('\\')
    || id.includes('..')
    || id.includes('\0')
    || id.includes('%')
    || id.includes(':')
    || id.startsWith('.')
    || id.endsWith('.')
    || WINDOWS_RESERVED_NAME_RE.test(id)
    || !CONVERSATION_ID_RE.test(id)
  ) {
    throw makeCodedError('Invalid conversation ID', 'INVALID_CONVERSATION_ID');
  }
  return id;
}

/**
 * Resolve the root Antigravity brain directory.
 */
export function resolveBrainDir(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const env = options.env && typeof options.env === 'object' ? options.env : process.env;
  const home = typeof options.home === 'string' && options.home ? options.home : homedir();

  const direct = pickValidPath(options.brainDir) ?? pickValidPath(env.AGY_TRANSCRIPT_SEARCH_BRAIN_DIR);
  if (direct) return direct;

  const appData = pickValidPath(env.ANTIGRAVITY_APP_DATA_DIR);
  if (appData) return join(appData, 'brain');

  return join(home, '.gemini', 'antigravity', 'brain');
}

/**
 * Resolve the plugin data directory, ignoring empty or unexpanded ${...} values.
 */
export function resolveDataDir(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const env = options.env && typeof options.env === 'object' ? options.env : process.env;
  const home = typeof options.home === 'string' && options.home ? options.home : homedir();

  return (
    pickValidPath(options.dataDir)
    ?? pickValidPath(env.AGY_TRANSCRIPT_SEARCH_DATA_DIR)
    ?? pickValidPath(env.PLUGIN_DATA)
    ?? join(home, '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID)
  );
}

/**
 * Resolve the cache directory inside the plugin data directory.
 */
export function resolveCacheDir(opts = {}) {
  return resolve(join(resolveDataDir(opts), 'cache'));
}

function getRealIdentity(targetPath) {
  try {
    const real = realpathSync(targetPath);
    const st = statSync(real);
    return `${String(st.dev)}:${String(st.ino)}`;
  } catch {
    return null;
  }
}

function collectExistingAncestorIdentities(targetPath) {
  const identities = new Set();
  let probe = resolve(targetPath);
  while (true) {
    const identity = getRealIdentity(probe);
    if (identity) {
      identities.add(identity);
    }
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return identities;
}

/**
 * Ensure the cache directory and brain directory never nest or overlap.
 */
export function assertCacheOutsideBrainDir(cacheDir, brainDir) {
  const realCache = resolveRealishPath(cacheDir);
  const realBrain = resolveRealishPath(brainDir);

  const normCache = process.platform === 'win32' ? realCache.toLowerCase() : realCache;
  const normBrain = process.platform === 'win32' ? realBrain.toLowerCase() : realBrain;

  if (
    normCache === normBrain
    || isRealPathInsideRoot(normBrain, normCache)
    || isRealPathInsideRoot(normCache, normBrain)
  ) {
    throw makeCodedError(
      'Cache directory must not be inside or contain brain directory',
      'CACHE_BRAIN_OVERLAP',
    );
  }

  // Also compare filesystem dev/ino identities across existing ancestors so case-insensitive
  // volumes (e.g. APFS on macOS) and mount aliases cannot bypass path containment checks.
  const brainIdentity = getRealIdentity(realBrain);
  if (brainIdentity) {
    const cacheAncestors = collectExistingAncestorIdentities(cacheDir);
    if (cacheAncestors.has(brainIdentity)) {
      throw makeCodedError(
        'Cache directory must not be inside or contain brain directory',
        'CACHE_BRAIN_OVERLAP',
      );
    }
  }

  const cacheIdentity = getRealIdentity(realCache);
  if (cacheIdentity) {
    const brainAncestors = collectExistingAncestorIdentities(brainDir);
    if (brainAncestors.has(cacheIdentity)) {
      throw makeCodedError(
        'Cache directory must not be inside or contain brain directory',
        'CACHE_BRAIN_OVERLAP',
      );
    }
  }
}

/**
 * Ensure the cache directory exists as an owner-only non-symlink directory with 0o700 permissions on POSIX.
 */
export function ensurePrivateCacheDir(opts = {}) {
  const dataDir = resolveDataDir(opts);
  const cacheDir = resolveCacheDir(opts);

  for (const dirPath of [dataDir, cacheDir]) {
    const existing = lstatOrNull(dirPath);
    if (existing) {
      if (existing.isSymbolicLink()) {
        throw makeCodedError(`Cache directory path cannot be a symlink: ${dirPath}`, 'SYMLINK_NOT_ALLOWED');
      }
      if (!existing.isDirectory()) {
        throw makeCodedError(`Cache directory path is not a directory: ${dirPath}`, 'INVALID_CACHE_DIR');
      }
    }
  }

  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });

  const afterStat = lstatSync(cacheDir);
  if (afterStat.isSymbolicLink()) {
    throw makeCodedError(`Cache directory cannot be a symlink: ${cacheDir}`, 'SYMLINK_NOT_ALLOWED');
  }
  if (!afterStat.isDirectory()) {
    throw makeCodedError(`Cache directory is not a directory: ${cacheDir}`, 'INVALID_CACHE_DIR');
  }
  if (typeof process.getuid === 'function' && afterStat.uid !== process.getuid()) {
    throw makeCodedError('Cache directory is not owned by current user', 'CACHE_OWNER_MISMATCH');
  }

  if (process.platform !== 'win32') {
    try {
      chmodSync(cacheDir, 0o700);
    } catch (err) {
      throw makeCodedError(
        `Failed to enforce 0o700 on cache directory: ${err?.message || err}`,
        'CACHE_PERMISSION_ERROR',
      );
    }
    const verified = lstatSync(cacheDir);
    if (verified.isSymbolicLink() || !verified.isDirectory()) {
      throw makeCodedError(`Cache directory is invalid: ${cacheDir}`, 'INVALID_CACHE_DIR');
    }
    if (typeof process.getuid === 'function' && verified.uid !== process.getuid()) {
      throw makeCodedError('Cache directory is not owned by current user', 'CACHE_OWNER_MISMATCH');
    }
    if ((verified.mode & 0o777) !== 0o700) {
      throw makeCodedError(
        `Cache directory mode could not be locked to 0o700 (got 0o${(verified.mode & 0o777).toString(8)})`,
        'CACHE_PERMISSION_ERROR',
      );
    }
  }

  return cacheDir;
}

/**
 * Resolve and verify the SQLite cache file path for a conversation inside the cache directory.
 */
export function resolveCacheDbPath(conversationId, opts = {}) {
  const safeId = validateConversationId(conversationId);
  const cacheDir = resolveCacheDir(opts);
  const dbPath = resolve(join(cacheDir, `${safeId}.sqlite`));
  if (!isPathInsideDir(cacheDir, dbPath)) {
    throw makeCodedError('Resolved cache DB path escapes cache directory', 'INVALID_CACHE_PATH');
  }
  return dbPath;
}

/**
 * Best-effort 0o600 permissions for SQLite DB and its WAL/SHM sidecar files on POSIX.
 */
export function enforcePrivateFileModes(dbPath) {
  if (typeof dbPath !== 'string' || !dbPath || process.platform === 'win32') return;
  for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      const st = lstatSync(candidate);
      if (!st.isSymbolicLink() && st.isFile()) {
        chmodSync(candidate, 0o600);
      }
    } catch {
      // Ignore ENOENT or platform chmod errors
    }
  }
}

/**
 * Safely resolve the transcript JSONL file for a conversation without following symlinks.
 */
export function resolveTranscriptSource(conversationId, opts = {}) {
  const safeId = validateConversationId(conversationId);
  const brainDir = resolveBrainDir(opts);

  const brainStat = lstatOrNull(brainDir, { bigint: true });
  if (!brainStat) {
    return { found: false, reason: 'BRAIN_DIR_MISSING', conversationId: safeId };
  }
  if (brainStat.isSymbolicLink()) {
    throw makeCodedError('Brain directory cannot be a symlink', 'SYMLINK_NOT_ALLOWED');
  }
  if (!brainStat.isDirectory()) {
    throw makeCodedError('Brain directory path is not a directory', 'INVALID_BRAIN_DIR');
  }

  const brainRealDir = realpathSync(brainDir);
  let currentDir = brainDir;
  const segments = [safeId, '.system_generated', 'logs'];
  const segmentIdentities = [
    { path: brainDir, dev: brainStat.dev, ino: brainStat.ino },
  ];

  for (let i = 0; i < segments.length; i += 1) {
    currentDir = join(currentDir, segments[i]);
    const segStat = lstatOrNull(currentDir, { bigint: true });
    if (!segStat) {
      return {
        found: false,
        reason: i === 0 ? 'CONVERSATION_NOT_FOUND' : 'LOGS_DIR_MISSING',
        conversationId: safeId,
      };
    }
    if (segStat.isSymbolicLink()) {
      throw makeCodedError(`Symlink rejected in transcript path segment: ${segments[i]}`, 'SYMLINK_NOT_ALLOWED');
    }
    if (!segStat.isDirectory()) {
      throw makeCodedError(`Expected directory in transcript path segment: ${segments[i]}`, 'INVALID_TRANSCRIPT_DIR');
    }
    segmentIdentities.push({
      path: currentDir,
      dev: segStat.dev,
      ino: segStat.ino,
    });
  }

  const logsRealDir = realpathSync(currentDir);
  const expectedLogsRealDir = join(brainRealDir, safeId, '.system_generated', 'logs');
  if (!isRealPathInsideRoot(brainRealDir, logsRealDir) || !sameRealPath(logsRealDir, expectedLogsRealDir)) {
    throw makeCodedError('Transcript logs directory escapes expected conversation path', 'PATH_TRAVERSAL_REJECTED');
  }

  for (const filename of TRANSCRIPT_CANDIDATES) {
    const candidatePath = join(currentDir, filename);
    const fileStat = lstatOrNull(candidatePath, { bigint: true });
    if (!fileStat) continue;

    if (fileStat.isSymbolicLink()) {
      throw makeCodedError(`Symlink transcript file rejected: ${filename}`, 'SYMLINK_NOT_ALLOWED');
    }
    if (!fileStat.isFile()) {
      throw makeCodedError(`Transcript source is not a regular file: ${filename}`, 'INVALID_TRANSCRIPT_FILE');
    }

    const fileRealPath = realpathSync(candidatePath);
    const expectedFileRealPath = join(expectedLogsRealDir, filename);
    if (!isRealPathInsideRoot(brainRealDir, fileRealPath) || !sameRealPath(fileRealPath, expectedFileRealPath)) {
      throw makeCodedError('Transcript file escapes expected conversation path', 'PATH_TRAVERSAL_REJECTED');
    }

    return {
      found: true,
      conversationId: safeId,
      path: fileRealPath,
      filename,
      brainRealDir,
      logsRealDir,
      lstatDev: fileStat.dev,
      lstatIno: fileStat.ino,
      segmentIdentities,
    };
  }

  return {
    found: false,
    reason: 'TRANSCRIPT_NOT_FOUND',
    conversationId: safeId,
  };
}

/**
 * Open a conversation transcript read-only with O_NOFOLLOW + O_NONBLOCK and verify fd dev/ino identity.
 */
export function openTranscriptReadOnly(conversationId, opts = {}) {
  const source = resolveTranscriptSource(conversationId, opts);
  if (!source.found) {
    return {
      found: false,
      reason: source.reason,
      conversationId: source.conversationId,
    };
  }

  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = openSync(source.path, flags);
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw makeCodedError(`Symlink transcript file rejected: ${source.filename}`, 'SYMLINK_NOT_ALLOWED');
    }
    throw err;
  }

  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) {
      throw makeCodedError(`Transcript source is not a regular file: ${source.filename}`, 'INVALID_TRANSCRIPT_FILE');
    }
    if (stat.dev !== source.lstatDev || stat.ino !== source.lstatIno) {
      throw makeCodedError('Transcript source changed during open', 'SOURCE_IDENTITY_MISMATCH');
    }

    if (process.platform === 'win32') {
      const postOpenStat = lstatSync(source.path, { bigint: true });
      if (postOpenStat.isSymbolicLink()) {
        throw makeCodedError(`Symlink transcript file rejected: ${source.filename}`, 'SYMLINK_NOT_ALLOWED');
      }
      if (!postOpenStat.isFile()) {
        throw makeCodedError(`Transcript source is not a regular file: ${source.filename}`, 'INVALID_TRANSCRIPT_FILE');
      }
      if (postOpenStat.dev !== stat.dev || postOpenStat.ino !== stat.ino) {
        throw makeCodedError('Transcript source changed during open', 'SOURCE_IDENTITY_MISMATCH');
      }
    }

    const expectedTarget = join(
      source.brainRealDir,
      source.conversationId,
      '.system_generated',
      'logs',
      source.filename,
    );
    const currentRealTarget = realpathSync(source.path);
    if (!sameRealPath(currentRealTarget, expectedTarget)) {
      throw makeCodedError('Transcript target changed during open', 'PATH_TRAVERSAL_REJECTED');
    }

    const parentRealDir = realpathSync(dirname(source.path));
    if (!sameRealPath(parentRealDir, source.logsRealDir)) {
      throw makeCodedError('Transcript directory changed during open', 'PATH_TRAVERSAL_REJECTED');
    }

    for (const seg of source.segmentIdentities) {
      let segStat;
      try {
        segStat = lstatSync(seg.path, { bigint: true });
      } catch (err) {
        if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
          throw makeCodedError('Transcript ancestor directory changed during open', 'SOURCE_IDENTITY_MISMATCH');
        }
        throw err;
      }
      if (segStat.isSymbolicLink()) {
        throw makeCodedError('Symlink rejected in transcript ancestor path during open', 'SYMLINK_NOT_ALLOWED');
      }
      if (!segStat.isDirectory()) {
        throw makeCodedError('Transcript ancestor path is not a directory', 'INVALID_TRANSCRIPT_DIR');
      }
      if (segStat.dev !== seg.dev || segStat.ino !== seg.ino) {
        throw makeCodedError('Transcript ancestor directory changed during open', 'SOURCE_IDENTITY_MISMATCH');
      }
    }

    return {
      found: true,
      fd,
      path: source.path,
      filename: source.filename,
      brainRealDir: source.brainRealDir,
      stat,
    };
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      // Best-effort close on validation failure
    }
    throw err;
  }
}

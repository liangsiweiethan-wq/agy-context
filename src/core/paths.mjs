import { chmodSync, closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { PLUGIN_ID, VALID_SOURCES, isForeignPluginDataDir, isPlainObject, makeCodedError } from './config.mjs';

export const CONVERSATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
const TRANSCRIPT_CANDIDATES = Object.freeze(['transcript_full.jsonl', 'transcript.jsonl']);
const ROOT_ORDER = { custom: 0, desktop: 1, cli: 2 };

const normCmp = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
const sameRealPath = (a, b) => normCmp(a) === normCmp(b);
const isRelativeSubpath = (rel) => Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel);

function pickValidPath(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return !trimmed || /\$\{[^}]*\}/.test(trimmed) ? null : resolve(trimmed);
}

function isRealPathInsideRoot(rootRealDir, targetRealPath) {
  const normRoot = normCmp(rootRealDir);
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normCmp(targetRealPath).startsWith(prefix);
}

function lstatOrNull(targetPath, opts = undefined) {
  try { return lstatSync(targetPath, opts); } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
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
      if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) throw err;
      const parent = dirname(probe);
      if (parent === probe) return resolve(targetPath);
      trailing.push(basename(probe));
      probe = parent;
    }
  }
}

function getRealIdentity(targetPath) {
  try { const st = statSync(realpathSync(targetPath), { bigint: true }); return st.ino > 0n ? `${st.dev}:${st.ino}` : null; } catch { return null; }
}

function collectAncestorIdentities(targetPath) {
  const ids = new Set();
  for (let probe = resolve(targetPath); ;) {
    const id = getRealIdentity(probe);
    if (id) ids.add(id);
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return ids;
}

/** Validate conversation_id strictly against traversal, reserved names, and unsafe characters. */
export function validateConversationId(id) {
  if (
    typeof id !== 'string' || id.length === 0 || id.length > 128 || /\s/.test(id)
    || id.includes('/') || id.includes('\\') || id.includes('..') || id.includes('\0')
    || id.includes('%') || id.includes(':') || id.startsWith('.') || id.endsWith('.')
    || WINDOWS_RESERVED_NAME_RE.test(id) || !CONVERSATION_ID_RE.test(id)
  ) {
    throw makeCodedError('Invalid conversation ID', 'INVALID_CONVERSATION_ID');
  }
  return id;
}

/** Resolve configured brain directories (`custom`, `desktop`, and `cli`). */
export function resolveBrainRoots(opts = {}) {
  const options = isPlainObject(opts) ? opts : {};
  const env = isPlainObject(options.env) ? options.env : process.env;
  const home = typeof options.home === 'string' && options.home ? options.home : homedir();

  if (Array.isArray(options.brainRoots)) {
    const out = [], seen = new Set();
    for (const item of options.brainRoots) {
      const dir = pickValidPath(typeof item === 'string' ? item : (isPlainObject(item) ? item.dir : null));
      if (!dir || seen.has(normCmp(dir))) continue;
      seen.add(normCmp(dir));
      const rk = isPlainObject(item) ? item.kind : 'custom';
      out.push({ kind: rk === 'desktop' || rk === 'cli' || rk === 'custom' ? rk : 'custom', dir });
    }
    return out.sort((a, b) => (ROOT_ORDER[a.kind] ?? 9) - (ROOT_ORDER[b.kind] ?? 9));
  }

  const direct = pickValidPath(options.brainDir ?? options.brain_dir) ?? pickValidPath(env.AGY_CONTEXT_BRAIN_DIR);
  if (direct) return [{ kind: 'custom', dir: direct }];

  const appData = pickValidPath(options.appDataDir ?? options.app_data_dir) ?? pickValidPath(env.ANTIGRAVITY_APP_DATA_DIR);
  if (appData) {
    const base = basename(appData), lower = base.toLowerCase();
    if (lower === 'antigravity' || lower === 'antigravity-cli') {
      const geminiRoot = dirname(appData);
      const desktopDir = lower === 'antigravity' ? join(appData, 'brain') : join(geminiRoot, 'antigravity', 'brain');
      const cliDir = lower === 'antigravity-cli' ? join(appData, 'brain') : join(geminiRoot, 'antigravity-cli', 'brain');
      return [{ kind: 'desktop', dir: desktopDir }, { kind: 'cli', dir: cliDir }];
    }
    return [{ kind: 'desktop', dir: join(appData, 'brain') }];
  }
  return [{ kind: 'desktop', dir: join(home, '.gemini', 'antigravity', 'brain') }, { kind: 'cli', dir: join(home, '.gemini', 'antigravity-cli', 'brain') }];
}

/** Resolve the private plugin data directory, ignoring unexpanded ${...} placeholders. */
export function resolveDataDir(opts = {}) {
  const options = isPlainObject(opts) ? opts : {};
  const env = isPlainObject(options.env) ? options.env : process.env;
  const home = typeof options.home === 'string' && options.home ? options.home : homedir();
  const appData = pickValidPath(options.appDataDir ?? options.app_data_dir) ?? pickValidPath(env.ANTIGRAVITY_APP_DATA_DIR);
  const effApp = appData && basename(appData).toLowerCase() === 'antigravity-cli' ? join(dirname(appData), 'antigravity') : appData;
  return (
    pickValidPath(options.dataDir ?? options.data_dir)
    ?? pickValidPath(env.AGY_CONTEXT_DATA_DIR)
    ?? (!isForeignPluginDataDir(env.PLUGIN_DATA) ? pickValidPath(env.PLUGIN_DATA) : null)
    ?? join(effApp ?? join(home, '.gemini', 'antigravity'), 'plugin_data', PLUGIN_ID)
  );
}

export const resolveIndexDbPath = (opts = {}) => resolve(join(resolveDataDir(opts), 'index.sqlite'));
export const resolveGuardDbPath = (opts = {}) => resolve(join(resolveDataDir(opts), 'guard.sqlite'));
export const resolveLocalReanchorPath = (opts = {}) => resolve(join(resolveDataDir(opts), 'reanchor.local.md'));

/** Return unique brain roots from options, env overrides, appDataDir, and OS default home. */
export function collectCandidateBrainRoots(opts = {}) {
  const o = isPlainObject(opts) ? opts : {}, env = isPlainObject(o.env) ? o.env : process.env, seen = new Set(), out = [];
  const add = (items) => { for (const r of items) { const k = normCmp(resolve(r.dir)); if (!seen.has(k)) { seen.add(k); out.push(r); } } };
  add(resolveBrainRoots(o));
  for (const b of [pickValidPath(o.brainDir ?? o.brain_dir), pickValidPath(env.AGY_CONTEXT_BRAIN_DIR)]) if (b) add([{ kind: 'custom', dir: b }]);
  for (const appDir of [pickValidPath(o.appDataDir ?? o.app_data_dir), pickValidPath(env.ANTIGRAVITY_APP_DATA_DIR)]) {
    if (!appDir) continue;
    add(resolveBrainRoots({ appDataDir: appDir, env: {} }));
    const b = basename(appDir), low = b.toLowerCase();
    if ((low === 'antigravity' || low === 'antigravity-cli') && b !== low) add([{ kind: low === 'antigravity-cli' ? 'cli' : 'desktop', dir: join(dirname(appDir), low, 'brain') }]);
  }
  for (const h of [pickValidPath(o.home), pickValidPath(env.HOME), pickValidPath(env.USERPROFILE)]) if (h) add(resolveBrainRoots({ home: h, env: {} }));
  add(resolveBrainRoots({ env: {} }));
  return out;
}

/** Return unique candidate plugin data directories from explicit path, env overrides, and default location. */
export function collectCandidateDataDirs(explicitDir, env = process.env) {
  const seen = new Set(), out = [];
  const rawList = [explicitDir, resolveDataDir({ env }), resolveDataDir({ env: {} })];
  if (isPlainObject(env)) {
    rawList.push(pickValidPath(env.AGY_CONTEXT_DATA_DIR), pickValidPath(env.PLUGIN_DATA));
    const appDir = pickValidPath(env.ANTIGRAVITY_APP_DATA_DIR);
    if (appDir) rawList.push(resolveDataDir({ env: { ANTIGRAVITY_APP_DATA_DIR: appDir } }));
    const envHome = pickValidPath(env.HOME) ?? (process.platform === 'win32' ? pickValidPath(env.USERPROFILE) : null);
    if (envHome) rawList.push(resolveDataDir({ home: envHome, env: {} }));
  }
  for (const cand of rawList) {
    if (typeof cand !== 'string' || !cand.trim()) continue;
    const res = resolve(cand), key = normCmp(res);
    if (!seen.has(key)) { seen.add(key); out.push(res); }
  }
  return out;
}

/** Return true if two paths are equal or nested (APFS case-alias & symlink identity safe). */
export function pathsOverlap(pathA, pathB) {
  if (typeof pathA !== 'string' || !pathA.trim() || typeof pathB !== 'string' || !pathB.trim()) return false;
  const realA = resolveRealishPath(pathA), normA = normCmp(realA);
  const realB = resolveRealishPath(pathB), normB = normCmp(realB);
  if (normA === normB || isRealPathInsideRoot(normB, normA) || isRealPathInsideRoot(normA, normB)) return true;
  const idA = getRealIdentity(realA), idB = getRealIdentity(realB);
  if (idA && idB && idA === idB) return true;
  const ancA = collectAncestorIdentities(realA), ancB = collectAncestorIdentities(realB);
  if (realA !== resolve(pathA)) for (const id of collectAncestorIdentities(pathA)) ancA.add(id);
  if (realB !== resolve(pathB)) for (const id of collectAncestorIdentities(pathB)) ancB.add(id);
  return Boolean((idB && ancA.has(idB)) || (idA && ancB.has(idA)));
}

/** Ensure `dataDir` never equals, nests inside, or contains any brain directory (APFS/mount safe). */
export function assertDataOutsideBrainDirs(dataDir, brainRoots) {
  resolveRealishPath(dataDir);
  const list = Array.isArray(brainRoots) ? brainRoots : (brainRoots ? [brainRoots] : []);
  for (const item of list) {
    const brainDir = typeof item === 'string' ? item : item?.dir;
    if (typeof brainDir !== 'string' || !brainDir.trim()) continue;
    if (pathsOverlap(dataDir, brainDir)) {
      throw makeCodedError('Data directory must not overlap or contain brain directory', 'CACHE_BRAIN_OVERLAP');
    }
  }
}

function assertPrivateDirStat(st, dirPath) {
  if (st.isSymbolicLink()) throw makeCodedError(`Data directory cannot be a symlink: ${dirPath}`, 'SYMLINK_NOT_ALLOWED');
  if (!st.isDirectory()) throw makeCodedError(`Data directory is not a directory: ${dirPath}`, 'INVALID_DATA_DIR');
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw makeCodedError('Data directory is not owned by current user', 'CACHE_OWNER_MISMATCH');
  }
}

/** Ensure the plugin data directory exists as an owner-only non-symlink directory (0o700 on POSIX). */
export function ensurePrivateDataDir(opts = {}) {
  const dataDir = resolveDataDir(opts);
  const existing = lstatOrNull(dataDir);
  if (existing) {
    if (existing.isSymbolicLink()) throw makeCodedError(`Data directory path cannot be a symlink: ${dataDir}`, 'SYMLINK_NOT_ALLOWED');
    if (!existing.isDirectory()) throw makeCodedError(`Data directory path is not a directory: ${dataDir}`, 'INVALID_DATA_DIR');
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  assertPrivateDirStat(lstatSync(dataDir), dataDir);

  if (process.platform !== 'win32') {
    try { chmodSync(dataDir, 0o700); } catch (err) {
      throw makeCodedError(`Failed to enforce 0o700 on data directory: ${err?.message || err}`, 'CACHE_PERMISSION_ERROR');
    }
    const verified = lstatSync(dataDir);
    assertPrivateDirStat(verified, dataDir);
    if ((verified.mode & 0o777) !== 0o700) {
      throw makeCodedError(`Data directory mode could not be locked to 0o700 (got 0o${(verified.mode & 0o777).toString(8)})`, 'CACHE_PERMISSION_ERROR');
    }
  }
  return dataDir;
}

/** Best-effort 0o600 permissions for SQLite DB and its WAL/SHM sidecar files on POSIX. */
export function enforcePrivateDbModes(dbPath) {
  if (typeof dbPath !== 'string' || !dbPath || process.platform === 'win32') return;
  for (const cand of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]) {
    try { const st = lstatSync(cand); if (!st.isSymbolicLink() && st.isFile() && Number(st.nlink) === 1) chmodSync(cand, 0o600); } catch { /* ignore ENOENT */ }
  }
}

function verifySegmentsAndBuildSource(safeId, root, filenameCandidates, throwOnMissing = false) {
  const brainDir = root.dir, brainStat = lstatOrNull(brainDir, { bigint: true });
  if (!brainStat) {
    if (throwOnMissing) throw makeCodedError('Brain directory missing', 'BRAIN_DIR_MISSING');
    return { found: false, reason: 'BRAIN_DIR_MISSING', conversation_id: safeId };
  }
  if (brainStat.isSymbolicLink()) throw makeCodedError('Brain directory cannot be a symlink', 'SYMLINK_NOT_ALLOWED');
  if (!brainStat.isDirectory()) throw makeCodedError('Brain directory path is not a directory', 'INVALID_BRAIN_DIR');

  const brainRealDir = realpathSync(brainDir);
  let currentDir = brainDir;
  const segmentIdentities = [{ path: brainDir, dev: brainStat.dev, ino: brainStat.ino }];
  for (const [idx, seg] of [safeId, '.system_generated', 'logs'].entries()) {
    currentDir = join(currentDir, seg);
    const st = lstatOrNull(currentDir, { bigint: true });
    if (!st) {
      const reason = idx === 0 ? 'CONVERSATION_NOT_FOUND' : 'LOGS_DIR_MISSING';
      if (throwOnMissing) throw makeCodedError(`Transcript path missing (${reason})`, reason);
      return { found: false, reason, conversation_id: safeId };
    }
    if (st.isSymbolicLink()) throw makeCodedError(`Symlink rejected in transcript path segment: ${seg}`, 'SYMLINK_NOT_ALLOWED');
    if (!st.isDirectory()) throw makeCodedError(`Expected directory in transcript path segment: ${seg}`, 'INVALID_TRANSCRIPT_DIR');
    segmentIdentities.push({ path: currentDir, dev: st.dev, ino: st.ino });
  }

  const logsRealDir = realpathSync(currentDir), expectedLogs = join(brainRealDir, safeId, '.system_generated', 'logs');
  if (!isRealPathInsideRoot(brainRealDir, logsRealDir) || !sameRealPath(logsRealDir, expectedLogs)) {
    throw makeCodedError('Transcript logs directory escapes expected conversation path', 'PATH_TRAVERSAL_REJECTED');
  }
  for (const filename of filenameCandidates) {
    const fst = lstatOrNull(join(currentDir, filename), { bigint: true });
    if (!fst) continue;
    if (fst.isSymbolicLink()) throw makeCodedError(`Symlink transcript file rejected: ${filename}`, 'SYMLINK_NOT_ALLOWED');
    if (!fst.isFile()) throw makeCodedError(`Transcript source is not a regular file: ${filename}`, 'INVALID_TRANSCRIPT_FILE');
    const fileRealPath = realpathSync(join(currentDir, filename));
    if (!isRealPathInsideRoot(brainRealDir, fileRealPath) || !sameRealPath(fileRealPath, join(expectedLogs, filename))) {
      throw makeCodedError('Transcript file escapes expected conversation path', 'PATH_TRAVERSAL_REJECTED');
    }
    return {
      found: true, conversation_id: safeId, source_root: root.kind, brain_dir: brainDir, brain_real_dir: brainRealDir,
      logs_real_dir: logsRealDir, path: fileRealPath, filename, lstat_dev: fst.dev, lstat_ino: fst.ino, segment_identities: segmentIdentities,
    };
  }
  if (throwOnMissing) throw makeCodedError('Transcript file not found', 'TRANSCRIPT_NOT_FOUND');
  return { found: false, reason: 'TRANSCRIPT_NOT_FOUND', conversation_id: safeId };
}

export const resolveTranscriptInRoot = (safeId, root) => verifySegmentsAndBuildSource(safeId, root, TRANSCRIPT_CANDIDATES, false);

/** Safely locate a conversation transcript across Desktop + CLI brain roots without following symlinks. */
export function resolveTranscriptSource(conversationId, opts = {}) {
  const safeId = validateConversationId(conversationId), sourceFilter = opts?.source ?? 'all';
  if (typeof sourceFilter !== 'string' || !VALID_SOURCES.has(sourceFilter)) {
    throw makeCodedError('source must be one of all, desktop, cli', 'INVALID_ARGUMENT');
  }
  const roots = resolveBrainRoots(opts)
    .filter((r) => sourceFilter === 'all' || r.kind === sourceFilter)
    .sort((a, b) => (ROOT_ORDER[a.kind] ?? 9) - (ROOT_ORDER[b.kind] ?? 9));

  let lastReason = 'BRAIN_DIR_MISSING';
  for (const root of roots) {
    const res = resolveTranscriptInRoot(safeId, root);
    if (res.found) return res;
    if (res.reason === 'TRANSCRIPT_NOT_FOUND' || (res.reason === 'LOGS_DIR_MISSING' && lastReason !== 'TRANSCRIPT_NOT_FOUND')) lastReason = res.reason;
    else if (lastReason === 'BRAIN_DIR_MISSING' && res.reason === 'CONVERSATION_NOT_FOUND') lastReason = res.reason;
  }
  return { found: false, reason: lastReason, conversation_id: safeId };
}

function openVerifiedSource(source) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
  let fd;
  try { fd = openSync(source.path, flags); } catch (err) {
    if (err && err.code === 'ELOOP') throw makeCodedError(`Symlink transcript file rejected: ${source.filename}`, 'SYMLINK_NOT_ALLOWED');
    throw err;
  }
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile()) throw makeCodedError(`Transcript source is not a regular file: ${source.filename}`, 'INVALID_TRANSCRIPT_FILE');
    if (stat.dev !== source.lstat_dev || stat.ino !== source.lstat_ino) throw makeCodedError('Transcript source changed during open', 'SOURCE_IDENTITY_MISMATCH');
    if (process.platform === 'win32') {
      const post = lstatSync(source.path, { bigint: true });
      if (post.isSymbolicLink()) throw makeCodedError(`Symlink transcript file rejected: ${source.filename}`, 'SYMLINK_NOT_ALLOWED');
      if (!post.isFile()) throw makeCodedError(`Transcript source is not a regular file: ${source.filename}`, 'INVALID_TRANSCRIPT_FILE');
      if (post.dev !== stat.dev || post.ino !== stat.ino) throw makeCodedError('Transcript source changed during open', 'SOURCE_IDENTITY_MISMATCH');
    }
    const expectedTarget = join(source.brain_real_dir, source.conversation_id, '.system_generated', 'logs', source.filename);
    if (!sameRealPath(realpathSync(source.path), expectedTarget) || !sameRealPath(realpathSync(dirname(source.path)), source.logs_real_dir)) {
      throw makeCodedError('Transcript target or directory changed during open', 'PATH_TRAVERSAL_REJECTED');
    }
    for (const seg of source.segment_identities) {
      const st = lstatOrNull(seg.path, { bigint: true });
      if (!st || st.dev !== seg.dev || st.ino !== seg.ino) throw makeCodedError('Transcript ancestor directory changed during open', 'SOURCE_IDENTITY_MISMATCH');
      if (st.isSymbolicLink()) throw makeCodedError('Symlink rejected in transcript ancestor path during open', 'SYMLINK_NOT_ALLOWED');
      if (!st.isDirectory()) throw makeCodedError('Transcript ancestor path is not a directory', 'INVALID_TRANSCRIPT_DIR');
    }
    return {
      found: true, fd, conversation_id: source.conversation_id, source_root: source.source_root,
      path: source.path, filename: source.filename, brain_real_dir: source.brain_real_dir, stat,
    };
  } catch (err) {
    try { closeSync(fd); } catch { /* best-effort close */ }
    throw err;
  }
}

/** Open a conversation transcript read-only with O_NOFOLLOW + O_NONBLOCK and verify dev/ino identity. */
export function openTranscriptReadOnly(conversationId, opts = {}) {
  const source = resolveTranscriptSource(conversationId, opts);
  return source.found ? openVerifiedSource(source) : { found: false, reason: source.reason, conversation_id: source.conversation_id };
}

/** Strictly verify and open an arbitrary transcript path inside configured brain roots without following symlinks. */
export function openTranscriptFileSafe(filePath, opts = {}) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) {
    throw makeCodedError('Transcript file path must be a non-empty string without NUL bytes', 'INVALID_ARGUMENT');
  }
  if (Number.isFinite(opts?.deadlineMs) && opts.deadlineMs <= 0) {
    throw makeCodedError('Timed out before opening transcript', 'TIMED_OUT');
  }
  const absTarget = resolve(filePath.trim());
  const rawRoots = Array.isArray(opts?.roots) ? opts.roots : resolveBrainRoots(opts);
  const roots = rawRoots.map((r) => (typeof r === 'string' ? { kind: 'custom', dir: resolve(r) } : { kind: r?.kind ?? 'custom', dir: resolve(r.dir) }));

  let matched = null, sawSymlinkRoot = false;
  for (const root of roots) {
    const st = lstatOrNull(root.dir, { bigint: true });
    if (!st) continue;
    if (st.isSymbolicLink()) {
      sawSymlinkRoot = true;
      if (isRelativeSubpath(relative(root.dir, absTarget))) throw makeCodedError('Brain directory cannot be a symlink', 'SYMLINK_NOT_ALLOWED');
      continue;
    }
    if (!st.isDirectory()) continue;
    const relLex = relative(root.dir, absTarget), relReal = relative(realpathSync(root.dir), absTarget);
    const rel = isRelativeSubpath(relLex) ? relLex : (isRelativeSubpath(relReal) ? relReal : null);
    if (rel) { matched = { root, rel }; break; }
  }
  if (!matched) {
    throw makeCodedError('Transcript path is outside configured brain directories', sawSymlinkRoot ? 'SYMLINK_NOT_ALLOWED' : 'PATH_TRAVERSAL_REJECTED');
  }
  const segs = matched.rel.split(/[\\/]+/).filter(Boolean);
  if (segs.length !== 4 || segs[1] !== '.system_generated' || segs[2] !== 'logs' || !TRANSCRIPT_CANDIDATES.includes(segs[3])) {
    throw makeCodedError('Transcript path must point to <conversation_id>/.system_generated/logs/transcript*.jsonl', 'PATH_TRAVERSAL_REJECTED');
  }
  const safeCid = validateConversationId(segs[0]);
  const expectedCidRaw = opts?.expectedConversationId ?? opts?.expected_conversation_id;
  if (expectedCidRaw !== undefined && expectedCidRaw !== null && safeCid !== validateConversationId(expectedCidRaw)) {
    throw makeCodedError('Transcript conversation_id mismatch', 'CONVERSATION_MISMATCH');
  }
  const directStat = lstatOrNull(absTarget, { bigint: true });
  if (directStat?.isSymbolicLink()) throw makeCodedError(`Symlink transcript file rejected: ${segs[3]}`, 'SYMLINK_NOT_ALLOWED');
  const source = verifySegmentsAndBuildSource(safeCid, matched.root, [segs[3]], true);
  if (directStat && (directStat.dev !== source.lstat_dev || directStat.ino !== source.lstat_ino)) {
    throw makeCodedError('Transcript target identity mismatch', 'PATH_TRAVERSAL_REJECTED');
  }
  return openVerifiedSource(source);
}

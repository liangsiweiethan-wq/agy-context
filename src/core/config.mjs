import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export const PLUGIN_ID = 'agy-context';
export const DISPLAY_NAME = 'AGY Context';
export const MCP_SERVER_NAME = 'ctx';
export const SCHEMA_VERSION = '2';
export const LOCAL_CONFIG_FILENAME = 'config.local.json';
const MAX_LOCAL_CONFIG_BYTES = 8192;
export const MAX_RESPONSE_BYTES = 4096;
export const LARGE_COLD_SESSION_BYTES = 25 * 1024 * 1024;
export const WARM_LARGE_DELTA_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_CACHE_MB = 256;

export const VALID_SOURCES = new Set(['all', 'desktop', 'cli']);
export const VALID_ROLES = new Set(['all', 'user', 'assistant', 'tool', 'error', 'system']);
export const VALID_SORTS = new Set(['hybrid', 'recent', 'relevance']);
export const VALID_MODES = new Set(['fts', 'regex', 'semantic', 'hybrid']);
export const VALID_TIMELINE_KINDS = new Set(['all', 'user', 'files', 'checkpoints']);
export const VALID_DEFAULT_SEARCH_MODES = new Set(['auto', 'fts', 'hybrid']);

export const DEFAULT_EMBEDDING_TIMEOUT_MS = 4000;
export const MIN_EMBEDDING_TIMEOUT_MS = 100;
export const MAX_EMBEDDING_TIMEOUT_MS = 60000;
export const DEFAULT_EMBEDDING_DIMENSIONS_MIN = 32;
export const DEFAULT_EMBEDDING_DIMENSIONS_MAX = 4096;

const UNEXPANDED_VAR_RE = /\$\{[^}]*\}/;

function readPackageVersion() {
  let raw;
  try {
    raw = readFileSync(new URL('../../package.json', import.meta.url), 'utf8');
  } catch (err) {
    const out = makeCodedError(`Failed to read package.json: ${err?.message || err}`, 'PACKAGE_METADATA_MISSING');
    out.cause = err;
    throw out;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const out = makeCodedError(`Invalid JSON in package.json: ${err?.message || err}`, 'PACKAGE_METADATA_INVALID');
    out.cause = err;
    throw out;
  }
  if (typeof parsed?.version !== 'string' || !parsed.version.trim()) {
    throw makeCodedError('package.json is missing a valid version field', 'PACKAGE_METADATA_INVALID');
  }
  return parsed.version.trim();
}

/** Create an Error instance carrying a structured machine-readable `code`. */
export function makeCodedError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/** Return true when `val` is a non-null, non-array object. */
export function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

/** Coerce `val` to a truncated integer clamped inside [min, max], or return `def`. */
export function clampInt(val, min, max, def) {
  if (val === undefined || val === null || typeof val === 'boolean') return def;
  let num;
  if (typeof val === 'number') num = val;
  else if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return def;
    num = Number(trimmed);
  } else return def;
  if (!Number.isFinite(num)) return def;
  const intVal = Math.trunc(num);
  if (intVal < min) return min;
  if (intVal > max) return max;
  return intVal;
}

/** Clamp embedding timeout to canonical [100ms, 60000ms] bounds, defaulting <=0/invalid to 4000ms. */
export function clampEmbeddingTimeoutMs(raw) {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return DEFAULT_EMBEDDING_TIMEOUT_MS;
  const num = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() ? Number(raw.trim()) : NaN);
  if (!Number.isFinite(num) || num <= 0) return DEFAULT_EMBEDDING_TIMEOUT_MS;
  return Math.max(MIN_EMBEDDING_TIMEOUT_MS, Math.min(MAX_EMBEDDING_TIMEOUT_MS, Math.floor(num)));
}

export const PACKAGE_VERSION = readPackageVersion();

function pickConfigString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return !trimmed || UNEXPANDED_VAR_RE.test(trimmed) ? null : trimmed;
}

function parseBoolFlag(explicitVal, envVal, localVal = false) {
  if (typeof explicitVal === 'boolean') return explicitVal;
  if (typeof explicitVal === 'string' && explicitVal.trim()) return explicitVal.trim() === '1';
  if (typeof envVal === 'string' && envVal.trim()) return envVal.trim() === '1';
  return Boolean(localVal);
}

/** Return true when `rawPath` ends with `.../plugin_data/<otherPlugin>` rather than `expectedPluginId`. */
export function isForeignPluginDataDir(rawPath, expectedPluginId = PLUGIN_ID) {
  if (typeof rawPath !== 'string') return false;
  const trimmed = rawPath.trim().replace(/[\\/]+$/, '');
  if (!trimmed) return false;
  const segments = trimmed.split(/[\\/]+/).filter(seg => seg && seg !== '.');
  if (segments.length < 2) return false;
  const parent = segments[segments.length - 2].toLowerCase();
  const leaf = segments[segments.length - 1].toLowerCase();
  return parent === 'plugin_data' && leaf !== String(expectedPluginId).toLowerCase();
}

function resolveLocalConfigDir(options, env, hasExplicitEnv) {
  const explicitData = pickConfigString(options.dataDir) ?? pickConfigString(options.data_dir)
    ?? pickConfigString(env.AGY_CONTEXT_DATA_DIR) ?? (!isForeignPluginDataDir(env.PLUGIN_DATA) ? pickConfigString(env.PLUGIN_DATA) : null);
  if (explicitData) return resolve(explicitData);
  const appData = pickConfigString(options.appDataDir) ?? pickConfigString(options.app_data_dir) ?? pickConfigString(env.ANTIGRAVITY_APP_DATA_DIR);
  if (appData) {
    const resolvedApp = resolve(appData);
    const effApp = basename(resolvedApp).toLowerCase() === 'antigravity-cli' ? join(dirname(resolvedApp), 'antigravity') : resolvedApp;
    return join(effApp, 'plugin_data', PLUGIN_ID);
  }
  const explicitHome = pickConfigString(options.home) ?? pickConfigString(env.HOME) ?? pickConfigString(env.USERPROFILE);
  if (explicitHome) return join(resolve(explicitHome), '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID);
  return hasExplicitEnv ? null : join(resolve(homedir()), '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID);
}

/** Safely read optional `<dataDir>/config.local.json` with O_NOFOLLOW, owner, size, and identity checks. */
export function readLocalConfigFile(opts = {}) {
  const options = isPlainObject(opts) ? opts : {};
  const hasExplicitEnv = Object.hasOwn(options, 'env') && isPlainObject(options.env);
  const env = hasExplicitEnv ? options.env : process.env;
  const dir = resolveLocalConfigDir(options, env, hasExplicitEnv);
  if (!dir) return { path: null, present: false, ok: true, data: {} };

  const localPath = join(dir, LOCAL_CONFIG_FILENAME);
  const fail = (error) => ({ path: localPath, present: true, ok: false, error, data: {} });
  const missing = () => ({ path: localPath, present: false, ok: true, data: {} });

  let dirStat;
  try { dirStat = lstatSync(dir); } catch (err) {
    return err && (err.code === 'ENOENT' || err.code === 'ENOTDIR') ? missing() : fail(err?.code || 'LOCAL_CONFIG_STAT_FAILED');
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return fail(dirStat.isSymbolicLink() ? 'SYMLINK_NOT_ALLOWED' : 'INVALID_DATA_DIR');

  let st;
  try { st = lstatSync(localPath, { bigint: true }); } catch (err) {
    return err && (err.code === 'ENOENT' || err.code === 'ENOTDIR') ? missing() : fail(err?.code || 'LOCAL_CONFIG_STAT_FAILED');
  }
  if (st.isSymbolicLink()) return fail('SYMLINK_NOT_ALLOWED');
  if (!st.isFile()) return fail('INVALID_LOCAL_CONFIG');
  if (st.nlink > 1n) return fail('HARDLINK_NOT_ALLOWED');
  if (st.size > BigInt(MAX_LOCAL_CONFIG_BYTES)) return fail('LOCAL_CONFIG_TOO_LARGE');
  if (typeof process.getuid === 'function' && st.uid !== BigInt(process.getuid())) return fail('LOCAL_CONFIG_OWNER_MISMATCH');

  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
  let fd = null;
  try {
    try { fd = openSync(localPath, flags); } catch (err) {
      if (err?.code === 'ELOOP') return fail('SYMLINK_NOT_ALLOWED');
      return (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') ? missing() : fail(err?.code || 'LOCAL_CONFIG_OPEN_FAILED');
    }
    const fst = fstatSync(fd, { bigint: true });
    if (!fst.isFile()) return fail('INVALID_LOCAL_CONFIG');
    if (fst.dev !== st.dev || fst.ino !== st.ino) return fail('LOCAL_CONFIG_CHANGED');
    if (fst.nlink > 1n) return fail('HARDLINK_NOT_ALLOWED');
    if (fst.size > BigInt(MAX_LOCAL_CONFIG_BYTES)) return fail('LOCAL_CONFIG_TOO_LARGE');
    if (process.platform === 'win32') {
      const post = lstatSync(localPath, { bigint: true });
      if (post.isSymbolicLink()) return fail('SYMLINK_NOT_ALLOWED');
      if (!post.isFile() || post.dev !== fst.dev || post.ino !== fst.ino) return fail('LOCAL_CONFIG_CHANGED');
    }
    const buf = Buffer.allocUnsafe(MAX_LOCAL_CONFIG_BYTES + 1);
    let total = 0;
    while (total < buf.length) { const n = readSync(fd, buf, total, buf.length - total, total); if (n <= 0) break; total += n; }
    if (total > MAX_LOCAL_CONFIG_BYTES) return fail('LOCAL_CONFIG_TOO_LARGE');
    const raw = buf.subarray(0, total).toString('utf8').trim();
    if (!raw) return { path: localPath, present: true, ok: true, data: {} };
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return fail('LOCAL_CONFIG_INVALID_JSON'); }
    return isPlainObject(parsed) ? { path: localPath, present: true, ok: true, data: parsed } : fail('LOCAL_CONFIG_INVALID_ROOT');
  } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* best-effort close */ }
  }
}

function parseOptionalDimensions(raw) {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return null;
  if (typeof raw === 'string' && !raw.trim()) return null;
  return clampInt(raw, DEFAULT_EMBEDDING_DIMENSIONS_MIN, DEFAULT_EMBEDDING_DIMENSIONS_MAX, null);
}

function parseMinScore(raw) {
  if (raw === undefined || raw === null || typeof raw === 'boolean') return 0;
  const num = typeof raw === 'number' ? raw : (typeof raw === 'string' && raw.trim() ? Number(raw.trim()) : NaN);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.min(0.99, Number(num.toFixed(4)));
}

function parseQueryInstruction(raw) {
  if (typeof raw !== 'string') return '';
  const clean = raw.replace(/\0/g, '').trim();
  return clean.length > 512 ? clean.slice(0, 512).trim() : clean;
}

function parseOptionalToken(raw) {
  const clean = pickConfigString(raw)?.replace(/\0/g, '').trim() ?? '';
  return clean.length > 64 ? clean.slice(0, 64).trim() : clean;
}

function parseDefaultSearchMode(raw) {
  if (typeof raw !== 'string') return 'auto';
  const norm = raw.trim().toLowerCase();
  return VALID_DEFAULT_SEARCH_MODES.has(norm) ? norm : 'auto';
}

/** Resolve runtime configuration from explicit options, AGY_CONTEXT_* env vars, and optional config.local.json. */
export function resolveRuntimeConfig(opts = {}) {
  const options = isPlainObject(opts) ? opts : {};
  const env = isPlainObject(options.env) ? options.env : process.env;
  const home = pickConfigString(options.home) ?? homedir();
  const brainDir = pickConfigString(options.brainDir) ?? pickConfigString(options.brain_dir) ?? pickConfigString(env.AGY_CONTEXT_BRAIN_DIR);
  const appDataDir = pickConfigString(options.appDataDir) ?? pickConfigString(options.app_data_dir) ?? pickConfigString(env.ANTIGRAVITY_APP_DATA_DIR);
  const dataDir = pickConfigString(options.dataDir) ?? pickConfigString(options.data_dir)
    ?? pickConfigString(env.AGY_CONTEXT_DATA_DIR) ?? (!isForeignPluginDataDir(env.PLUGIN_DATA) ? pickConfigString(env.PLUGIN_DATA) : null);

  const localCfg = readLocalConfigFile(options);
  const localData = localCfg.ok ? localCfg.data : {};

  const rawMaxMb = options.cacheMaxMb ?? options.cache_max_mb ?? env.AGY_CONTEXT_CACHE_MAX_MB ?? localData.cacheMaxMb ?? localData.cache_max_mb;
  const cacheMaxMb = clampInt(rawMaxMb, 0, 1024 * 1024, DEFAULT_MAX_CACHE_MB);
  let maxCacheBytes = cacheMaxMb * 1024 * 1024;
  const explicitBytes = options.maxCacheBytes ?? options.max_cache_bytes;
  if (typeof explicitBytes === 'number' && Number.isFinite(explicitBytes) && explicitBytes >= 0) {
    maxCacheBytes = Math.floor(explicitBytes);
  }

  const noNotify = parseBoolFlag(options.noNotify ?? options.no_notify, env.AGY_CONTEXT_NO_NOTIFY);
  const embeddingEndpoint = pickConfigString(options.embeddingEndpoint) ?? pickConfigString(options.embedding_endpoint)
    ?? pickConfigString(env.AGY_CONTEXT_EMBEDDING_ENDPOINT) ?? pickConfigString(localData.embeddingEndpoint) ?? pickConfigString(localData.embedding_endpoint) ?? '';
  const embeddingModel = pickConfigString(options.embeddingModel) ?? pickConfigString(options.embedding_model)
    ?? pickConfigString(env.AGY_CONTEXT_EMBEDDING_MODEL) ?? pickConfigString(localData.embeddingModel) ?? pickConfigString(localData.embedding_model) ?? '';
  const embeddingApiKey = pickConfigString(options.embeddingApiKey) ?? pickConfigString(options.embedding_api_key)
    ?? pickConfigString(env.AGY_CONTEXT_EMBEDDING_API_KEY) ?? '';
  const rawTimeout = options.embeddingTimeoutMs ?? options.embedding_timeout_ms
    ?? pickConfigString(env.AGY_CONTEXT_EMBEDDING_TIMEOUT_MS) ?? localData.embeddingTimeoutMs ?? localData.embedding_timeout_ms;
  const embeddingTimeoutMs = clampEmbeddingTimeoutMs(rawTimeout);
  const allowRemoteEmbedding = parseBoolFlag(
    options.allowRemoteEmbedding ?? options.allow_remote_embedding,
    env.AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING,
    localData.allowRemoteEmbedding === true || localData.allow_remote_embedding === true,
  );
  const embeddingDimensions = parseOptionalDimensions(
    options.embeddingDimensions ?? options.embedding_dimensions
      ?? env.AGY_CONTEXT_EMBEDDING_DIMENSIONS ?? localData.embeddingDimensions ?? localData.embedding_dimensions,
  );
  const embeddingQueryInstruction = parseQueryInstruction(
    options.embeddingQueryInstruction ?? options.embedding_query_instruction
      ?? env.AGY_CONTEXT_EMBEDDING_QUERY_INSTRUCTION ?? localData.embeddingQueryInstruction ?? localData.embedding_query_instruction,
  );
  const embeddingQueryInputType = parseOptionalToken(
    options.embeddingQueryInputType ?? options.embedding_query_input_type
      ?? env.AGY_CONTEXT_EMBEDDING_QUERY_INPUT_TYPE ?? localData.embeddingQueryInputType ?? localData.embedding_query_input_type,
  );
  const embeddingPassageInputType = parseOptionalToken(
    options.embeddingPassageInputType ?? options.embedding_passage_input_type
      ?? env.AGY_CONTEXT_EMBEDDING_PASSAGE_INPUT_TYPE ?? localData.embeddingPassageInputType ?? localData.embedding_passage_input_type,
  );
  const embeddingTruncate = parseOptionalToken(
    options.embeddingTruncate ?? options.embedding_truncate
      ?? env.AGY_CONTEXT_EMBEDDING_TRUNCATE ?? localData.embeddingTruncate ?? localData.embedding_truncate,
  );
  const embeddingMinScore = parseMinScore(
    options.embeddingMinScore ?? options.embedding_min_score
      ?? env.AGY_CONTEXT_EMBEDDING_MIN_SCORE ?? localData.embeddingMinScore ?? localData.embedding_min_score,
  );
  const defaultSearchMode = parseDefaultSearchMode(
    options.defaultSearchMode ?? options.default_search_mode
      ?? env.AGY_CONTEXT_DEFAULT_SEARCH_MODE ?? localData.defaultSearchMode ?? localData.default_search_mode,
  );

  return {
    plugin_id: PLUGIN_ID,
    display_name: DISPLAY_NAME,
    mcp_server_name: MCP_SERVER_NAME,
    schema_version: SCHEMA_VERSION,
    package_version: PACKAGE_VERSION,
    home,
    brain_dir: brainDir,
    app_data_dir: appDataDir,
    data_dir: dataDir,
    cache_max_mb: cacheMaxMb,
    max_cache_bytes: maxCacheBytes,
    no_notify: noNotify,
    embedding_endpoint: embeddingEndpoint,
    embedding_model: embeddingModel,
    embedding_api_key: embeddingApiKey,
    embedding_timeout_ms: embeddingTimeoutMs,
    allow_remote_embedding: allowRemoteEmbedding,
    embedding_dimensions: embeddingDimensions,
    embedding_query_instruction: embeddingQueryInstruction,
    embedding_query_input_type: embeddingQueryInputType,
    embedding_passage_input_type: embeddingPassageInputType,
    embedding_truncate: embeddingTruncate,
    embedding_min_score: embeddingMinScore,
    default_search_mode: defaultSearchMode,
  };
}

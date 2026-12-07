import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';

export const PLUGIN_ID = 'agy-context';
export const DISPLAY_NAME = 'AGY Context';
export const MCP_SERVER_NAME = 'ctx';
export const SCHEMA_VERSION = '2';
export const MAX_RESPONSE_BYTES = 4096;
export const LARGE_COLD_SESSION_BYTES = 25 * 1024 * 1024;
export const WARM_LARGE_DELTA_BYTES = 2 * 1024 * 1024;
export const DEFAULT_MAX_CACHE_MB = 256;

export const VALID_SOURCES = new Set(['all', 'desktop', 'cli']);
export const VALID_ROLES = new Set(['all', 'user', 'assistant', 'tool', 'error', 'system']);
export const VALID_SORTS = new Set(['hybrid', 'recent', 'relevance']);
export const VALID_MODES = new Set(['fts', 'regex', 'semantic', 'hybrid']);
export const VALID_TIMELINE_KINDS = new Set(['all', 'user', 'files', 'checkpoints']);

export const DEFAULT_EMBEDDING_TIMEOUT_MS = 4000;
export const MIN_EMBEDDING_TIMEOUT_MS = 100;
export const MAX_EMBEDDING_TIMEOUT_MS = 60000;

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

function parseBoolFlag(explicitVal, envVal) {
  if (typeof explicitVal === 'boolean') return explicitVal;
  if (typeof explicitVal === 'string') return explicitVal.trim() === '1';
  if (typeof envVal === 'string') return envVal.trim() === '1';
  return false;
}

/** Resolve runtime configuration from explicit options and AGY_CONTEXT_* environment variables. */
export function resolveRuntimeConfig(opts = {}) {
  const options = isPlainObject(opts) ? opts : {};
  const env = isPlainObject(options.env) ? options.env : process.env;
  const home = pickConfigString(options.home) ?? homedir();

  const brainDir =
    pickConfigString(options.brainDir)
    ?? pickConfigString(options.brain_dir)
    ?? pickConfigString(env.AGY_CONTEXT_BRAIN_DIR);

  const appDataDir =
    pickConfigString(options.appDataDir)
    ?? pickConfigString(options.app_data_dir)
    ?? pickConfigString(env.ANTIGRAVITY_APP_DATA_DIR);

  const dataDir =
    pickConfigString(options.dataDir)
    ?? pickConfigString(options.data_dir)
    ?? pickConfigString(env.AGY_CONTEXT_DATA_DIR)
    ?? pickConfigString(env.PLUGIN_DATA);

  const rawMaxMb = options.cacheMaxMb ?? options.cache_max_mb ?? env.AGY_CONTEXT_CACHE_MAX_MB;
  const cacheMaxMb = clampInt(rawMaxMb, 0, 1024 * 1024, DEFAULT_MAX_CACHE_MB);

  let maxCacheBytes = cacheMaxMb * 1024 * 1024;
  const explicitBytes = options.maxCacheBytes ?? options.max_cache_bytes;
  if (typeof explicitBytes === 'number' && Number.isFinite(explicitBytes) && explicitBytes >= 0) {
    maxCacheBytes = Math.floor(explicitBytes);
  }

  const noNotify = parseBoolFlag(options.noNotify ?? options.no_notify, env.AGY_CONTEXT_NO_NOTIFY);
  const embeddingEndpoint =
    pickConfigString(options.embeddingEndpoint)
    ?? pickConfigString(options.embedding_endpoint)
    ?? pickConfigString(env.AGY_CONTEXT_EMBEDDING_ENDPOINT)
    ?? '';
  const embeddingModel =
    pickConfigString(options.embeddingModel)
    ?? pickConfigString(options.embedding_model)
    ?? pickConfigString(env.AGY_CONTEXT_EMBEDDING_MODEL)
    ?? '';
  const embeddingApiKey =
    pickConfigString(options.embeddingApiKey)
    ?? pickConfigString(options.embedding_api_key)
    ?? pickConfigString(env.AGY_CONTEXT_EMBEDDING_API_KEY)
    ?? '';
  const rawTimeout = options.embeddingTimeoutMs ?? options.embedding_timeout_ms ?? env.AGY_CONTEXT_EMBEDDING_TIMEOUT_MS;
  const embeddingTimeoutMs = clampEmbeddingTimeoutMs(rawTimeout);
  const allowRemoteEmbedding = parseBoolFlag(
    options.allowRemoteEmbedding ?? options.allow_remote_embedding,
    env.AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING,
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
  };
}

import { createHash } from 'node:crypto';

const MAX_CACHE_ENTRIES = 64;
const CACHE_TTL_MS = 5 * 60 * 1000;
const queryCache = new Map();

/** Format a search query with an optional Qwen3-style asymmetric instruction prefix. */
export function formatQueryForEmbedding(queryText, instruction = '') {
  const cleanQuery = typeof queryText === 'string' ? queryText : String(queryText ?? '');
  const cleanInst = typeof instruction === 'string' ? instruction.trim() : '';
  return cleanInst ? `Instruct: ${cleanInst}\nQuery:${cleanQuery}` : cleanQuery;
}

/** Build an opaque cache key scoped to endpoint, model, dimensions, instruction, and query text. */
export function makeQueryCacheKey(config, queryText) {
  const payload = JSON.stringify([
    config?.endpoint || '',
    config?.model || 'default',
    Number.isInteger(config?.dimensions) ? config.dimensions : null,
    typeof config?.query_instruction === 'string' ? config.query_instruction.trim() : '',
    typeof config?.query_input_type === 'string' ? config.query_input_type.trim() : '',
    typeof config?.truncate === 'string' ? config.truncate.trim() : '',
    typeof queryText === 'string' ? queryText : String(queryText ?? ''),
  ]);
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

/** Look up a cached Float32Array query vector (returns a fresh copy or null on miss/expiry). */
export function getCachedQueryVector(cacheKey, nowMs = Date.now()) {
  if (typeof cacheKey !== 'string' || !cacheKey) return null;
  const entry = queryCache.get(cacheKey);
  if (!entry) return null;
  if (nowMs - entry.storedAt > CACHE_TTL_MS) {
    queryCache.delete(cacheKey);
    return null;
  }
  queryCache.delete(cacheKey);
  queryCache.set(cacheKey, entry);
  return new Float32Array(entry.vec);
}

/** Store a Float32Array query vector in the bounded LRU cache. */
export function setCachedQueryVector(cacheKey, vec, nowMs = Date.now()) {
  if (typeof cacheKey !== 'string' || !cacheKey || !vec || typeof vec.length !== 'number' || vec.length === 0) return;
  if (queryCache.has(cacheKey)) queryCache.delete(cacheKey);
  while (queryCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = queryCache.keys().next().value;
    if (oldestKey === undefined) break;
    queryCache.delete(oldestKey);
  }
  queryCache.set(cacheKey, { vec: new Float32Array(vec), storedAt: nowMs });
}

/** Clear all cached query vectors (used in tests). */
export function clearQueryVectorCache() {
  queryCache.clear();
}

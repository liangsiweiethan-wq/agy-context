import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import { URL } from 'node:url';
import { clampEmbeddingTimeoutMs, isPlainObject, makeCodedError, resolveRuntimeConfig } from '../core/config.mjs';
import { formatQueryForEmbedding, getCachedQueryVector, makeQueryCacheKey } from './query-cache.mjs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '[::1]', 'localhost']);
const MAX_EMBED_RESPONSE_BYTES = 2 * 1024 * 1024;

function isLoopbackIp(addr) {
  if (typeof addr !== 'string') return false;
  const norm = addr.toLowerCase();
  if (norm === '::1' || norm === '127.0.0.1') return true;
  if (norm.startsWith('::ffff:')) {
    const mapped = norm.slice(7);
    return mapped === '127.0.0.1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(mapped);
  }
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(norm);
}

function validateEndpointUrl(rawEndpoint, allowRemote) {
  let url;
  try {
    url = new URL(rawEndpoint);
  } catch {
    throw makeCodedError('Invalid AGY_CONTEXT_EMBEDDING_ENDPOINT URL', 'INVALID_EMBEDDING_ENDPOINT');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw makeCodedError(
      `Unsupported embedding endpoint protocol: ${url.protocol} (only http: and https: allowed)`,
      'INVALID_EMBEDDING_ENDPOINT',
    );
  }
  const hostname = url.hostname.toLowerCase();
  const isLoopback = LOOPBACK_HOSTS.has(hostname);
  if (!isLoopback) {
    if (!allowRemote) {
      throw makeCodedError(
        `Remote embedding endpoint blocked (hostname: ${hostname}). Set AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING=1 to allow.`,
        'REMOTE_EMBEDDING_BLOCKED',
      );
    }
    if (url.protocol !== 'https:') {
      throw makeCodedError(
        'Remote embedding endpoints require https: when AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING=1',
        'REMOTE_HTTPS_REQUIRED',
      );
    }
  }
  return { url, hostname, isLoopback };
}

export async function resolvePinnedTargets(url, allowRemote, timeoutMs = Infinity, lookupFn = lookup) {
  const hostname = url.hostname.toLowerCase();
  const bareHost = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (allowRemote && !LOOPBACK_HOSTS.has(hostname)) {
    return [{ host: bareHost, family: isIP(bareHost) === 6 ? 6 : undefined }];
  }
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw makeCodedError(`Remote embedding endpoint blocked (hostname: ${hostname})`, 'REMOTE_EMBEDDING_BLOCKED');
  }
  if (isIP(bareHost) !== 0) {
    if (!isLoopbackIp(bareHost)) throw makeCodedError(`Remote embedding IP blocked (${bareHost})`, 'REMOTE_EMBEDDING_BLOCKED');
    return [{ host: bareHost, family: bareHost.includes(':') ? 6 : 4 }];
  }
  const resolver = typeof lookupFn === 'function' ? lookupFn : lookup;
  let resolved;
  let timer = null;
  try {
    const pending = Promise.resolve(resolver(bareHost, { all: true }));
    pending.catch(() => {});
    resolved = Number.isFinite(timeoutMs)
      ? await Promise.race([
          pending,
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(makeCodedError('DNS resolution timed out', 'EMBEDDING_TIMEOUT')), Math.max(1, Math.floor(timeoutMs)));
            timer.unref?.();
          }),
        ])
      : await pending;
  } catch (err) {
    if (err?.code === 'EMBEDDING_TIMEOUT') throw err;
    throw makeCodedError(`Failed to resolve loopback host ${bareHost}: ${err?.message || err}`, 'REMOTE_EMBEDDING_BLOCKED');
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (!Array.isArray(resolved) || resolved.length === 0 || !resolved.every((entry) => isLoopbackIp(entry?.address))) {
    throw makeCodedError(`Hostname ${bareHost} resolved to non-loopback address`, 'REMOTE_EMBEDDING_BLOCKED');
  }
  const deduped = [];
  const seen = new Set();
  for (const entry of resolved) {
    if (!seen.has(entry.address)) {
      seen.add(entry.address);
      deduped.push({ host: entry.address, family: entry.address.includes(':') ? 6 : 4 });
    }
  }
  deduped.sort((a, b) => (a.host === '127.0.0.1' ? -1 : b.host === '127.0.0.1' ? 1 : 0));
  return deduped;
}

function buildRuntimeOpts(envOpts) {
  const opts = isPlainObject(envOpts) ? envOpts : {};
  const mergedEnv = isPlainObject(opts.env)
    ? opts.env
    : {
        ...process.env,
        ...(opts.AGY_CONTEXT_EMBEDDING_ENDPOINT !== undefined ? { AGY_CONTEXT_EMBEDDING_ENDPOINT: opts.AGY_CONTEXT_EMBEDDING_ENDPOINT } : {}),
        ...(opts.AGY_CONTEXT_EMBEDDING_MODEL !== undefined ? { AGY_CONTEXT_EMBEDDING_MODEL: opts.AGY_CONTEXT_EMBEDDING_MODEL } : {}),
        ...(opts.AGY_CONTEXT_EMBEDDING_API_KEY !== undefined ? { AGY_CONTEXT_EMBEDDING_API_KEY: opts.AGY_CONTEXT_EMBEDDING_API_KEY } : {}),
        ...(opts.AGY_CONTEXT_EMBEDDING_TIMEOUT_MS !== undefined ? { AGY_CONTEXT_EMBEDDING_TIMEOUT_MS: opts.AGY_CONTEXT_EMBEDDING_TIMEOUT_MS } : {}),
        ...(opts.AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING !== undefined ? { AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING: opts.AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING } : {}),
        ...(opts.AGY_CONTEXT_EMBEDDING_DIMENSIONS !== undefined ? { AGY_CONTEXT_EMBEDDING_DIMENSIONS: opts.AGY_CONTEXT_EMBEDDING_DIMENSIONS } : {}),
        ...(opts.AGY_CONTEXT_EMBEDDING_QUERY_INSTRUCTION !== undefined ? { AGY_CONTEXT_EMBEDDING_QUERY_INSTRUCTION: opts.AGY_CONTEXT_EMBEDDING_QUERY_INSTRUCTION } : {}),
        ...(opts.AGY_CONTEXT_EMBEDDING_MIN_SCORE !== undefined ? { AGY_CONTEXT_EMBEDDING_MIN_SCORE: opts.AGY_CONTEXT_EMBEDDING_MIN_SCORE } : {}),
        ...(opts.AGY_CONTEXT_DEFAULT_SEARCH_MODE !== undefined ? { AGY_CONTEXT_DEFAULT_SEARCH_MODE: opts.AGY_CONTEXT_DEFAULT_SEARCH_MODE } : {}),
      };
  return { ...opts, env: mergedEnv };
}

/**
 * Resolve optional local semantic embedding configuration. Disabled by default unless
 * AGY_CONTEXT_EMBEDDING_ENDPOINT is configured; enforces http/https + loopback SSRF guard.
 */
export function resolveSemanticConfig(envOpts = {}) {
  const cfg = resolveRuntimeConfig(buildRuntimeOpts(envOpts));
  const allowRemote = Boolean(cfg.allow_remote_embedding);
  const timeoutMs = cfg.embedding_timeout_ms;
  const model = cfg.embedding_model || 'default';
  const apiKey = cfg.embedding_api_key || null;
  const baseFields = {
    model,
    api_key: apiKey,
    timeout_ms: timeoutMs,
    dimensions: cfg.embedding_dimensions ?? null,
    query_instruction: cfg.embedding_query_instruction || '',
    min_score: cfg.embedding_min_score ?? 0,
    default_search_mode: cfg.default_search_mode || 'auto',
  };

  if (!cfg.embedding_endpoint) {
    return { enabled: false, endpoint: null, hostname: null, is_loopback: false, allow_remote: allowRemote, ...baseFields };
  }

  const { url, hostname, isLoopback } = validateEndpointUrl(cfg.embedding_endpoint, allowRemote);
  return { enabled: true, endpoint: url.toString(), hostname, is_loopback: isLoopback, allow_remote: allowRemote, ...baseFields };
}

function validateEmbeddingVector(vec) {
  if (!Array.isArray(vec) || vec.length === 0) {
    throw makeCodedError('Embedding response contained an empty or non-array vector', 'EMBEDDING_REQUEST_FAILED');
  }
  for (let i = 0; i < vec.length; i += 1) {
    if (typeof vec[i] !== 'number' || !Number.isFinite(vec[i])) {
      throw makeCodedError('Embedding vector contained non-finite values', 'EMBEDDING_REQUEST_FAILED');
    }
  }
  return vec;
}

function extractBatchEmbeddings(json, expectedCount) {
  if (Array.isArray(json?.data)) {
    const vecs = [...json.data].sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0)).map((entry) => validateEmbeddingVector(entry?.embedding));
    if (vecs.length !== expectedCount) throw makeCodedError(`Expected ${expectedCount} embeddings, received ${vecs.length}`, 'EMBEDDING_REQUEST_FAILED');
    return vecs;
  }
  if (Array.isArray(json?.embeddings)) {
    const vecs = json.embeddings.map(validateEmbeddingVector);
    if (vecs.length !== expectedCount) throw makeCodedError(`Expected ${expectedCount} embeddings, received ${vecs.length}`, 'EMBEDDING_REQUEST_FAILED');
    return vecs;
  }
  if (Array.isArray(json?.embedding) && expectedCount === 1) {
    return [validateEmbeddingVector(json.embedding)];
  }
  throw makeCodedError('Unrecognized embedding response payload shape', 'EMBEDDING_REQUEST_FAILED');
}

const isTimeoutAbort = (err, signal) => Boolean(
  signal?.aborted || err?.name === 'TimeoutError' || err?.name === 'AbortError' || err?.code === 'ABORT_ERR',
);

function requestJsonOnce(url, target, headers, bodyBuf, timeoutMs) {
  const isHttps = url.protocol === 'https:';
  const transport = isHttps ? https : http;
  const signal = AbortSignal.timeout(timeoutMs);

  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(makeCodedError('Embedding request timed out', 'EMBEDDING_TIMEOUT'));
      return;
    }
    let settled = false;
    let req;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const failTransport = (err, prefix) => {
      if (isTimeoutAbort(err, signal)) {
        fail(makeCodedError('Embedding request timed out', 'EMBEDDING_TIMEOUT'));
        return;
      }
      const out = makeCodedError(`${prefix}: ${err?.message || err}`, 'EMBEDDING_REQUEST_FAILED');
      out.rawCode = err?.code;
      fail(out);
    };
    const onAbort = () => {
      try { req?.destroy(); } catch { /* ignore */ }
      fail(makeCodedError('Embedding request timed out', 'EMBEDDING_TIMEOUT'));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    const tlsHost = url.hostname.startsWith('[') && url.hostname.endsWith(']') ? url.hostname.slice(1, -1) : url.hostname;
    const servernameOpt = isHttps && isIP(tlsHost) === 0 ? { servername: tlsHost } : {};
    req = transport.request({
      host: target.host,
      ...(target.family ? { family: target.family } : {}),
      port: url.port ? Number(url.port) : (isHttps ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: 'POST',
      headers: { ...headers, host: url.host, 'content-length': String(bodyBuf.byteLength) },
      ...servernameOpt,
      signal,
    }, (res) => {
      const code = res.statusCode ?? 0;
      if (code >= 300 && code < 400) {
        res.destroy();
        fail(makeCodedError(`Embedding endpoint redirect blocked (HTTP ${code})`, 'EMBEDDING_REQUEST_FAILED'));
        return;
      }
      if (code < 200 || code >= 300) {
        res.resume();
        const err = makeCodedError(`Embedding endpoint returned HTTP ${code}`, 'EMBEDDING_REQUEST_FAILED');
        err.statusCode = code;
        fail(err);
        return;
      }
      const chunks = [];
      let totalBytes = 0;
      res.on('data', (chunk) => {
        totalBytes += chunk.byteLength;
        if (totalBytes > MAX_EMBED_RESPONSE_BYTES) {
          res.destroy();
          req.destroy();
          fail(makeCodedError('Embedding response exceeded 2 MiB limit', 'EMBEDDING_REQUEST_FAILED'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (settled) return;
        if (isTimeoutAbort(null, signal)) {
          fail(makeCodedError('Embedding request timed out', 'EMBEDDING_TIMEOUT'));
          return;
        }
        if (!res.complete) {
          fail(makeCodedError('Embedding response stream truncated before completion', 'EMBEDDING_REQUEST_FAILED'));
          return;
        }
        settled = true;
        cleanup();
        try {
          resolve(JSON.parse(Buffer.concat(chunks, totalBytes).toString('utf8')));
        } catch {
          reject(makeCodedError('Invalid JSON response from embedding endpoint', 'EMBEDDING_REQUEST_FAILED'));
        }
      });
      res.on('error', (err) => failTransport(err, 'Embedding response error'));
      res.on('close', () => {
        if (settled) return;
        if (isTimeoutAbort(null, signal)) {
          fail(makeCodedError('Embedding request timed out', 'EMBEDDING_TIMEOUT'));
        } else if (!res.complete) {
          fail(makeCodedError('Embedding response stream closed prematurely', 'EMBEDDING_REQUEST_FAILED'));
        }
      });
    });

    req.on('error', (err) => failTransport(err, 'Embedding request failed'));
    req.end(bodyBuf);
  });
}

async function postJson(url, targets, headers, bodyObj, getTimeoutMs, fetchImpl) {
  const nextTimeout = () => (typeof getTimeoutMs === 'function' ? getTimeoutMs() : getTimeoutMs);
  const bodyStr = JSON.stringify(bodyObj);
  if (typeof fetchImpl === 'function') {
    const signal = AbortSignal.timeout(nextTimeout());
    let text;
    try {
      const resp = await fetchImpl(url.toString(), { method: 'POST', headers, body: bodyStr, redirect: 'error', signal });
      if (!resp.ok) {
        const err = makeCodedError(`Embedding endpoint returned HTTP ${resp.status}`, 'EMBEDDING_REQUEST_FAILED');
        err.statusCode = resp.status;
        throw err;
      }
      text = await resp.text();
    } catch (err) {
      if (err?.code === 'EMBEDDING_REQUEST_FAILED' || err?.code === 'EMBEDDING_TIMEOUT') throw err;
      if (isTimeoutAbort(err, signal)) throw makeCodedError('Embedding request timed out', 'EMBEDDING_TIMEOUT');
      throw makeCodedError('Embedding request failed', 'EMBEDDING_REQUEST_FAILED');
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_EMBED_RESPONSE_BYTES) throw makeCodedError('Embedding response exceeded 2 MiB limit', 'EMBEDDING_REQUEST_FAILED');
    try { return JSON.parse(text); } catch { throw makeCodedError('Invalid JSON response from embedding endpoint', 'EMBEDDING_REQUEST_FAILED'); }
  }

  const bodyBuf = Buffer.from(bodyStr, 'utf8');
  let lastErr;
  for (let i = 0; i < targets.length; i += 1) {
    try {
      return await requestJsonOnce(url, targets[i], headers, bodyBuf, nextTimeout());
    } catch (err) {
      lastErr = err;
      if (err?.rawCode !== 'ECONNREFUSED' || i === targets.length - 1) throw err;
    }
  }
  throw lastErr;
}

/**
 * Request dense vector embeddings for texts via DNS-pinned node:http/https (or explicit test fetchImpl).
 * Supports OpenAI `/v1/embeddings` ({data:[{embedding}]}) and Ollama `/api/embeddings` ({embedding}|{embeddings}).
 */
export async function embedTexts(texts, config, deadlineAt = Infinity, deps = {}) {
  if (!config?.enabled || !config?.endpoint) throw makeCodedError('Semantic embedding endpoint is not configured', 'SEMANTIC_NOT_CONFIGURED');
  const allowRemote = Boolean(config.allow_remote);
  const { url } = validateEndpointUrl(config.endpoint, allowRemote);
  if (!Array.isArray(texts) || texts.length === 0) return [];

  const fetchImpl = typeof deps?.fetchImpl === 'function' ? deps.fetchImpl : null;
  const cleanTexts = texts.map((t) => (typeof t === 'string' ? t : String(t ?? '')));
  const baseTimeout = clampEmbeddingTimeoutMs(config.timeout_ms);
  const headers = { 'content-type': 'application/json' };
  if (config.api_key) headers.authorization = `Bearer ${config.api_key}`;

  const computeTimeout = () => {
    if (!Number.isFinite(deadlineAt)) return baseTimeout;
    const rem = Math.floor(deadlineAt - Date.now());
    if (rem <= 0) throw makeCodedError('Embedding request timed out before dispatch', 'EMBEDDING_TIMEOUT');
    return Math.min(baseTimeout, Math.max(1, rem));
  };
  const targets = fetchImpl ? [] : await resolvePinnedTargets(url, allowRemote, computeTimeout(), deps?.lookupImpl);

  let embeddings;
  if (url.pathname.toLowerCase().endsWith('/api/embeddings')) {
    const firstJson = await postJson(url, targets, headers, { model: config.model || 'default', prompt: cleanTexts[0] }, computeTimeout, fetchImpl);
    if (Array.isArray(firstJson?.embeddings) || Array.isArray(firstJson?.data)) {
      embeddings = extractBatchEmbeddings(firstJson, cleanTexts.length);
    } else if (Array.isArray(firstJson?.embedding)) {
      embeddings = [validateEmbeddingVector(firstJson.embedding)];
      for (let i = 1; i < cleanTexts.length; i += 1) {
        const nextJson = await postJson(url, targets, headers, { model: config.model || 'default', prompt: cleanTexts[i] }, computeTimeout, fetchImpl);
        if (!Array.isArray(nextJson?.embedding)) throw makeCodedError('Expected {embedding} from Ollama /api/embeddings', 'EMBEDDING_REQUEST_FAILED');
        embeddings.push(validateEmbeddingVector(nextJson.embedding));
      }
    } else {
      throw makeCodedError('Unrecognized Ollama embedding response shape', 'EMBEDDING_REQUEST_FAILED');
    }
  } else {
    const reqBody = {
      model: config.model || 'default',
      input: cleanTexts,
      ...(Number.isInteger(config.dimensions) ? { dimensions: config.dimensions } : {}),
    };
    const json = await postJson(url, targets, headers, reqBody, computeTimeout, fetchImpl);
    embeddings = extractBatchEmbeddings(json, cleanTexts.length);
  }

  const dims = embeddings[0].length;
  if (Number.isInteger(config.dimensions) && dims !== config.dimensions) {
    throw makeCodedError(`Embedding dimension mismatch: expected ${config.dimensions}, got ${dims}`, 'EMBEDDING_DIMENSION_MISMATCH');
  }
  for (let i = 1; i < embeddings.length; i += 1) {
    if (embeddings[i].length !== dims) {
      const code = Number.isInteger(config.dimensions) ? 'EMBEDDING_DIMENSION_MISMATCH' : 'EMBEDDING_REQUEST_FAILED';
      throw makeCodedError(`Inconsistent embedding dimensions: expected ${dims}, got ${embeddings[i].length}`, code);
    }
  }
  return embeddings;
}

/** Embed a single search query, applying optional asymmetric instruction prefix and reading LRU cache. */
export async function embedQueryText(queryText, config, deadlineAt = Infinity, deps = {}) {
  const useCache = deps?.bypassCache !== true && typeof deps?.fetchImpl !== 'function';
  if (useCache) {
    const cached = getCachedQueryVector(makeQueryCacheKey(config, queryText));
    if (cached) return { vec: cached, fromCache: true };
  }
  const formatted = formatQueryForEmbedding(queryText, config?.query_instruction);
  const [vec] = await embedTexts([formatted], config, deadlineAt, deps);
  return { vec: new Float32Array(vec), fromCache: false };
}

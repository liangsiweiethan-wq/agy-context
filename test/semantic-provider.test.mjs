import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { closeDbQuietly, openIndexDb } from '../src/index/db.mjs';
import { runDoctor } from '../src/mcp/server.mjs';
import { searchTranscripts } from '../src/search/fts.mjs';
import { embedQueryText, embedTexts, resolvePinnedTargets, resolveSemanticConfig } from '../src/semantic/provider.mjs';
import { clearQueryVectorCache, makeQueryCacheKey } from '../src/semantic/query-cache.mjs';
import { normalizeEndpointScope } from '../src/semantic/vector.mjs';
import { warmupEmbeddings } from '../src/semantic/warmup.mjs';
import { makeSandbox, writeTranscript } from './helpers/sandbox.mjs';
import { startMockEmbeddingServer, trackAndCloseServer } from './helpers/semantic-mock.mjs';

describe('semantic loopback SSRF guard & transport contracts', () => {
  it('disables semantic by default and enforces loopback SSRF guard unless opted in', () => {
    const disabled = resolveSemanticConfig({ env: {} });
    assert.equal(disabled.enabled, false);

    for (const remoteUrl of [
      'https://api.example.com/v1/embeddings',
      'http://10.0.0.5:8080/v1/embeddings',
      'http://192.168.1.10:11434/api/embeddings',
      'ftp://127.0.0.1/v1/embeddings',
    ]) {
      assert.throws(
        () => resolveSemanticConfig({ env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: remoteUrl } }),
        err => err && (err.code === 'REMOTE_EMBEDDING_BLOCKED' || err.code === 'INVALID_EMBEDDING_ENDPOINT'),
        `Expected rejection for ${remoteUrl}`,
      );
    }

    for (const localUrl of [
      'http://127.0.0.1:11434/api/embeddings',
      'http://localhost:8080/v1/embeddings',
      'http://[::1]:8080/v1/embeddings',
    ]) {
      const cfg = resolveSemanticConfig({
        env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: localUrl, AGY_CONTEXT_EMBEDDING_MODEL: 'bge-m3' },
      });
      assert.equal(cfg.enabled, true);
      assert.equal(cfg.model, 'bge-m3');
    }

    const remoteAllowed = resolveSemanticConfig({
      env: {
        AGY_CONTEXT_EMBEDDING_ENDPOINT: 'https://embed.example.com/v1/embeddings',
        AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING: '1',
      },
    });
    assert.equal(remoteAllowed.enabled, true);
  });

  it('blocks HTTP 302/307 redirects without connecting to redirect target', async (t) => {
    let destHits = 0;
    const destServer = http.createServer((_req, res) => {
      destHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }] }));
    });
    await new Promise(resolve => destServer.listen(0, '127.0.0.1', resolve));
    trackAndCloseServer(t, destServer);
    const destUrl = `http://127.0.0.1:${destServer.address().port}/v1/embeddings`;

    for (const statusCode of [302, 307]) {
      const redirector = http.createServer((_req, res) => {
        res.writeHead(statusCode, { location: destUrl });
        res.end();
      });
      await new Promise(resolve => redirector.listen(0, '127.0.0.1', resolve));
      const redirCfg = resolveSemanticConfig({
        env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${redirector.address().port}/v1/embeddings` },
      });
      await assert.rejects(
        () => embedTexts(['database'], redirCfg),
        err => err && err.code === 'EMBEDDING_REQUEST_FAILED',
      );
      redirector.closeAllConnections?.();
      redirector.closeIdleConnections?.();
      await new Promise(resolve => redirector.close(() => resolve()));
    }
    assert.equal(destHits, 0);
  });

  it('enforces Gate 2 REMOTE_HTTPS_REQUIRED, 2 MiB cap, and direct loopback Host pinning', async (t) => {
    assert.throws(
      () => resolveSemanticConfig({
        env: {
          AGY_CONTEXT_EMBEDDING_ENDPOINT: 'http://remote.example.com/v1/embeddings',
          AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING: '1',
        },
      }),
      err => err && err.code === 'REMOTE_HTTPS_REQUIRED',
    );

    const localMock = await startMockEmbeddingServer(t, 'openai');
    const localPort = new URL(localMock.baseUrl).port;
    const localhostCfg = resolveSemanticConfig({
      env: {
        AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://localhost:${localPort}/v1/embeddings`,
        AGY_CONTEXT_EMBEDDING_MODEL: 'mock-host-pin',
      },
    });
    const hostVecs = await embedTexts(['database schema'], localhostCfg);
    assert.equal(hostVecs.length, 1);
    assert.equal(localMock.requests[0].headers.host, `localhost:${localPort}`);

    const hugeServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }], padding: 'P'.repeat(2_200_000) }));
    });
    await new Promise(resolve => hugeServer.listen(0, '127.0.0.1', resolve));
    trackAndCloseServer(t, hugeServer);
    const hugeCfg = resolveSemanticConfig({
      env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${hugeServer.address().port}/v1/embeddings` },
    });
    await assert.rejects(
      () => embedTexts(['database'], hugeCfg),
      err => err && err.code === 'EMBEDDING_REQUEST_FAILED' && err.message.includes('2 MiB'),
    );
  });

  it('enforces transport error redaction, IPv6 pinning, mid-body stall, DNS timeout, and retry budget', async (t) => {
    const remoteIpv6 = await resolvePinnedTargets(new URL('https://[2001:db8::1]/v1/embeddings'), true);
    assert.deepEqual(remoteIpv6, [{ host: '2001:db8::1', family: 6 }]);

    const badBodyServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{ not valid json SECRET_BODY_TOKEN');
    });
    await new Promise((resolve) => badBodyServer.listen(0, '127.0.0.1', resolve));
    trackAndCloseServer(t, badBodyServer);
    const badBodyCfg = resolveSemanticConfig({
      env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${badBodyServer.address().port}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'bad-json-model' },
    });
    await assert.rejects(
      () => embedTexts(['q'], badBodyCfg),
      (err) => err?.code === 'EMBEDDING_REQUEST_FAILED' && !String(err?.message || '').includes('SECRET_BODY_TOKEN'),
    );

    await assert.rejects(
      () => embedTexts(['q'], { enabled: true, endpoint: 'http://127.0.0.1:1/v1/embeddings?route=fetch', model: 'fetch-model', timeout_ms: 2000, allow_remote: false }, Infinity, {
        fetchImpl: async () => ({ ok: true, text: async () => '{ bad json SECRET_FETCH_TOKEN' }),
      }),
      (err) => err?.code === 'EMBEDDING_REQUEST_FAILED' && !String(err?.message || '').includes('SECRET_FETCH_TOKEN'),
    );

    const stallServer = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"data":[{"index":0');
    });
    await new Promise(resolve => stallServer.listen(0, '127.0.0.1', resolve));
    trackAndCloseServer(t, stallServer);
    const stallCfg = resolveSemanticConfig({
      env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${stallServer.address().port}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'mock-stall' },
    });
    await assert.rejects(
      () => embedTexts(['stall mid body'], stallCfg, Date.now() + 80),
      err => err && err.code === 'EMBEDDING_TIMEOUT',
    );

    const dnsStart = Date.now();
    await assert.rejects(
      () => embedTexts(
        ['dns-timeout'],
        { enabled: true, endpoint: 'http://localhost:11434/v1/embeddings', model: 'dns-model', timeout_ms: 500, allow_remote: false },
        Date.now() + 40,
        { lookupImpl: () => new Promise((resolve) => setTimeout(resolve, 5_000).unref()) },
      ),
      (err) => err?.code === 'EMBEDDING_TIMEOUT',
    );
    assert.ok(Date.now() - dnsStart < 400);

    const bhSockets = new Set();
    const blackhole = net.createServer((sock) => { bhSockets.add(sock); sock.on('close', () => bhSockets.delete(sock)); });
    await new Promise(resolve => blackhole.listen(0, '127.0.0.1', resolve));
    t.after(() => { for (const s of bhSockets) s.destroy(); blackhole.close(); });
    const bhPort = blackhole.address().port;
    const t0 = Date.now();
    await assert.rejects(
      () => embedTexts(
        ['retry-budget'],
        { enabled: true, endpoint: `http://localhost:${bhPort}/v1/embeddings`, model: 'm', timeout_ms: 5000, allow_remote: false },
        Date.now() + 60,
        { lookupImpl: async () => [{ address: '::1' }, { address: '127.0.0.1' }] },
      ),
      (err) => err?.code === 'EMBEDDING_TIMEOUT' || err?.code === 'EMBEDDING_REQUEST_FAILED',
    );
    assert.ok(Date.now() - t0 < 500);
  });

  it('forwards asymmetric input_type & truncate (NIM-style), scopes caches, reports doctor fields, and prunes stale models', async (t) => {
    clearQueryVectorCache();
    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-input-type-');
    const cid = 'conv-nim-input-type';
    writeTranscript(brainDir, cid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'How to configure WAL mode in SQLite?' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: 'Set PRAGMA journal_mode = WAL for concurrency.' },
    ]);

    const seen = [];
    const srv = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        seen.push(parsed);
        if (parsed.model === 'nim-strict' && !parsed.input_type) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'input_type is required' }));
          return;
        }
        const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
        if (inputs.some((t) => String(t).includes('REJECT_422'))) {
          res.writeHead(422, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'input rejected by content safety screening' }));
          return;
        }
        const dim = Number.isInteger(parsed.dimensions) ? parsed.dimensions : 16;
        const data = inputs.map((txt, idx) => ({
          index: idx,
          embedding: Array.from({ length: dim }, (_, d) => (d === 0 ? 1 : (txt.length % 11) * 0.01)),
        }));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data }));
      });
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    trackAndCloseServer(t, srv);

    const ep = `http://127.0.0.1:${srv.address().port}/v1/embeddings`;
    writeFileSync(join(dataDir, 'config.local.json'), JSON.stringify({
      embeddingEndpoint: ep,
      embeddingModel: 'nim-strict',
      embeddingDimensions: 16,
      embeddingQueryInputType: 'query',
      embeddingPassageInputType: 'passage',
      embeddingTruncate: 'END',
    }), 'utf8');

    const envOpts = { brainDir, dataDir, env: {} };
    const cfg = resolveSemanticConfig(envOpts);
    assert.equal(cfg.query_input_type, 'query');
    assert.equal(cfg.passage_input_type, 'passage');
    assert.equal(cfg.truncate, 'END');

    // Empty env var overrides config.local.json and omits optional keys from request body
    const strippedCfg = resolveSemanticConfig({
      brainDir,
      dataDir,
      env: {
        AGY_CONTEXT_EMBEDDING_MODEL: 'plain-openai',
        AGY_CONTEXT_EMBEDDING_QUERY_INPUT_TYPE: '',
        AGY_CONTEXT_EMBEDDING_PASSAGE_INPUT_TYPE: '',
        AGY_CONTEXT_EMBEDDING_TRUNCATE: '',
      },
    });
    await embedTexts(['plain passage'], strippedCfg);
    assert.equal(Object.hasOwn(seen.at(-1), 'input_type'), false);
    assert.equal(Object.hasOwn(seen.at(-1), 'truncate'), false);

    // Search sends input_type="query" for query and input_type="passage" for passages, both with truncate="END"
    seen.length = 0;
    const res = await searchTranscripts({ conversation_id: cid, query: 'SQLite WAL', mode: 'semantic' }, envOpts);
    assert.equal(res.ok, true);
    assert.equal(seen[0].input_type, 'query');
    assert.equal(seen[0].truncate, 'END');
    assert.equal(seen[0].input[0], 'SQLite WAL');
    assert.equal(seen[1].input_type, 'passage');
    assert.equal(seen[1].truncate, 'END');

    // Query cache key and endpoint scope isolate query_input_type / passage_input_type / truncate changes
    assert.notEqual(makeQueryCacheKey(cfg, 'SQLite WAL'), makeQueryCacheKey({ ...cfg, query_input_type: 'search_query' }, 'SQLite WAL'));
    assert.notEqual(makeQueryCacheKey(cfg, 'SQLite WAL'), makeQueryCacheKey({ ...cfg, truncate: 'NONE' }, 'SQLite WAL'));
    assert.notEqual(normalizeEndpointScope(ep, 16, cfg), normalizeEndpointScope(ep, 16, { ...cfg, passage_input_type: 'document' }));
    assert.equal(normalizeEndpointScope(ep, 16), normalizeEndpointScope(ep, 16, { passage_input_type: '', truncate: '' }));

    const qRes = await embedQueryText('SQLite WAL', { ...cfg, query_input_type: 'search_query' });
    assert.equal(qRes.fromCache, false);
    assert.equal(seen.at(-1).input_type, 'search_query');

    // Doctor surfaces input_type & truncate only when configured
    const docNim = runDoctor(envOpts);
    assert.deepEqual(docNim.semantic.input_type, { query: 'query', passage: 'passage' });
    assert.equal(docNim.semantic.truncate, 'END');
    const docPlain = runDoctor({
      brainDir,
      dataDir,
      env: { AGY_CONTEXT_EMBEDDING_QUERY_INPUT_TYPE: '', AGY_CONTEXT_EMBEDDING_PASSAGE_INPUT_TYPE: '', AGY_CONTEXT_EMBEDDING_TRUNCATE: '' },
    });
    assert.equal(docPlain.semantic.input_type, undefined);
    assert.equal(docPlain.semantic.truncate, undefined);

    // Switching models: dry-run reports stale_model_rows, pruneOtherModels cleans old rows & meta keys
    const switchedEnv = { brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_MODEL: 'nim-strict-v2' } };
    const dry = await warmupEmbeddings({ recent: 10, dryRun: true }, switchedEnv);
    assert.equal(dry.stale_model_rows, 2);
    assert.equal(dry.steps_to_embed, 2);
    const warm = await warmupEmbeddings({ recent: 10, delayMs: 0, pruneOtherModels: true }, switchedEnv);
    assert.equal(warm.ok, true);
    assert.equal(warm.pruned_other_models, 2);
    assert.equal(warm.steps_embedded, 2);
    const { db } = openIndexDb(switchedEnv);
    try {
      const models = db.prepare('SELECT DISTINCT model FROM step_embeddings').all().map((r) => r.model);
      assert.deepEqual(models, ['nim-strict-v2']);
      const metaKeys = db.prepare("SELECT key FROM meta WHERE key LIKE 'embedding_endpoint:%'").all().map((r) => r.key);
      assert.deepEqual(metaKeys, ['embedding_endpoint:nim-strict-v2']);
    } finally {
      closeDbQuietly(db);
    }

    // Warmup stops immediately on HTTP 400 (no silent multi-batch spin)
    const badWarm = await warmupEmbeddings(
      { recent: 10, batchSize: 1, delayMs: 0 },
      { brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_MODEL: 'nim-strict', AGY_CONTEXT_EMBEDDING_PASSAGE_INPUT_TYPE: '' } },
    );
    assert.equal(badWarm.ok, false);
    assert.equal(badWarm.steps_failed, 1);

    // HTTP 422 on a multi-item batch isolates only the rejected item and persists innocent siblings
    const cid422 = 'conv-nim-422-isolate';
    writeTranscript(brainDir, cid422, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Clean sibling turn kept on 422 split' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: 'Blocked REJECT_422 sample turn' },
    ]);
    const split422 = await warmupEmbeddings({ conversationId: cid422, batchSize: 8, delayMs: 0 }, switchedEnv);
    assert.equal(split422.ok, false);
    assert.equal(split422.steps_embedded, 1);
    assert.equal(split422.steps_failed, 1);

    // Online hybrid search skips HTTP 422 inline batches cleanly while still scoring cached vectors
    const hyb422 = await searchTranscripts({ conversation_id: cid422, query: 'Clean sibling turn', mode: 'hybrid' }, switchedEnv);
    assert.equal(hyb422.ok, true);
    assert.equal(hyb422.mode, 'hybrid');
    assert.equal(hyb422.match_mode, 'hybrid');
    assert.equal(Boolean(hyb422.semantic_degraded), false);
    assert.equal(hyb422.partial, true);
    assert.ok(hyb422.hits.some((h) => typeof h.semantic_score === 'number'));
  });

  it('prevents endpoint-scope delimiter collisions and aborts warmup on fatal fallback or cross-batch dim drift', async (t) => {
    assert.notEqual(
      normalizeEndpointScope('http://127.0.0.1:8080/v1/embeddings', 16, { passage_input_type: 'foo&tr=END', truncate: '' }),
      normalizeEndpointScope('http://127.0.0.1:8080/v1/embeddings', 16, { passage_input_type: 'foo', truncate: 'END' }),
    );
    assert.equal(
      normalizeEndpointScope('http://127.0.0.1:8080/v1/embeddings', 16, { passage_input_type: 'passage', truncate: 'END' }),
      normalizeEndpointScope('http://127.0.0.1:8080/v1/embeddings', 16, { passage_input_type: 'passage', truncate: 'END' }),
    );

    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-fatal-422-');
    writeTranscript(brainDir, 'conv-fatal-422', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'NEVER_CALLED third' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: 'FATAL_401 second' },
      { step_index: 2, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:02:00Z', content: 'BATCH_422_A first' },
    ]);
    const calls = [];
    const srv = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const inputs = JSON.parse(body || '{}').input || [];
        calls.push(inputs);
        if (inputs.length > 1 && inputs.some((x) => x.includes('BATCH_422_A'))) {
          res.writeHead(422, { 'content-type': 'application/json' }); res.end('{}'); return;
        }
        if (inputs.some((x) => x.includes('FATAL_401'))) {
          res.writeHead(401, { 'content-type': 'application/json' }); res.end('{}'); return;
        }
        const dim = inputs.some((x) => x.includes('DRIFT_8D')) ? 8 : 16;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: inputs.map((_, index) => ({ index, embedding: Array(dim).fill(0.5) })) }));
      });
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    trackAndCloseServer(t, srv);
    const ep = `http://127.0.0.1:${srv.address().port}/v1/embeddings`;
    const fatalRes = await warmupEmbeddings({ conversationId: 'conv-fatal-422', batchSize: 4, delayMs: 0 }, { brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: ep, AGY_CONTEXT_EMBEDDING_MODEL: 'm1' } });
    assert.equal(fatalRes.ok, false);
    assert.equal(fatalRes.steps_failed, 1);
    assert.equal(calls.some((arr) => arr.length === 1 && arr[0].includes('NEVER_CALLED')), false);
    assert.equal(calls.length, 3);
    writeTranscript(brainDir, 'conv-dim-drift', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:03:00Z', content: 'GOOD_16D turn' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:04:00Z', content: 'DRIFT_8D turn' },
    ]);
    const driftRes = await warmupEmbeddings({ conversationId: 'conv-dim-drift', batchSize: 1, delayMs: 0 }, { brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: ep, AGY_CONTEXT_EMBEDDING_MODEL: 'm2' } });
    assert.equal(driftRes.ok, false);
    assert.equal(driftRes.error, 'EMBEDDING_DIMENSION_MISMATCH');
  });
});

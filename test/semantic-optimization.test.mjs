import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { resolveRuntimeConfig } from '../src/core/config.mjs';
import { closeDbQuietly, openIndexDb } from '../src/index/db.mjs';
import { syncConversationSteps } from '../src/index/sync.mjs';
import { runDoctor } from '../src/mcp/server.mjs';
import { executeToolCall } from '../src/mcp/tools.mjs';
import { resolveDefaultSearchMs, searchTranscripts } from '../src/search/fts.mjs';
import { fuseWithRrf } from '../src/search/rank.mjs';
import { clearQueryVectorCache } from '../src/semantic/query-cache.mjs';
import { embedTexts } from '../src/semantic/provider.mjs';
import { searchSemanticCandidates } from '../src/semantic/vector.mjs';
import { inspectEmbeddingStats, warmupEmbeddings } from '../src/semantic/warmup.mjs';
import { makeSandbox, writeTranscript } from './helpers/sandbox.mjs';
import { startMockEmbeddingServer, textToVec, trackAndCloseServer } from './helpers/semantic-mock.mjs';

describe('semantic optimization, auto-hybrid, MRL, query cache & warmup contracts', () => {
  it('auto-selects hybrid when configured, respects explicit fts/defaultSearchMode, and degrades visibly on transient errors', async (t) => {
    clearQueryVectorCache();
    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-opt-auto-');
    const cid = 'conv-auto-hybrid';
    writeTranscript(brainDir, cid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'How do we configure SQLite WAL mode?' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: 'Enable PRAGMA journal_mode = WAL for concurrency.' },
    ]);

    const uncfg = await searchTranscripts({ conversation_id: cid, query: 'SQLite WAL' }, { brainDir, dataDir, env: {} });
    assert.equal(uncfg.ok, true);
    assert.equal(uncfg.mode, 'fts');

    const mock = await startMockEmbeddingServer(t, 'openai');
    const envOpts = {
      brainDir,
      dataDir,
      env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `${mock.baseUrl}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'opt-auto-model' },
    };

    const mcpRes = await executeToolCall('ctx_search', { conversation_id: cid, query: 'SQLite WAL' }, envOpts);
    assert.equal(mcpRes.isError, false);
    const parsedMcp = JSON.parse(mcpRes.content[0].text);
    assert.equal(parsedMcp.mode, 'hybrid');
    assert.equal(parsedMcp.match_mode, 'hybrid');
    assert.equal(typeof parsedMcp.hits[0].semantic_score, 'number');

    const explicitFts = await searchTranscripts({ conversation_id: cid, query: 'SQLite WAL', mode: 'fts' }, envOpts);
    assert.equal(explicitFts.mode, 'fts');
    assert.equal(explicitFts.hits[0].semantic_score, undefined);

    const optOut = await searchTranscripts(
      { conversation_id: cid, query: 'SQLite WAL' },
      { brainDir, dataDir, env: { ...envOpts.env, AGY_CONTEXT_DEFAULT_SEARCH_MODE: 'fts' } },
    );
    assert.equal(optOut.mode, 'fts');

    const srv503 = http.createServer((req, res) => { req.resume(); res.writeHead(503); res.end('down'); });
    await new Promise((resolve) => srv503.listen(0, '127.0.0.1', resolve));
    trackAndCloseServer(t, srv503);
    const degraded = await searchTranscripts(
      { conversation_id: cid, query: 'SQLite WAL' },
      { brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${srv503.address().port}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'down-model' } },
    );
    assert.equal(degraded.ok, true);
    assert.equal(degraded.mode, 'hybrid');
    assert.equal(degraded.semantic_degraded, true);
    assert.equal(degraded.semantic_error, 'EMBEDDING_REQUEST_FAILED');
    assert.ok(degraded.hits.length >= 1);

    const slowSrv = http.createServer((req, _res) => { req.resume(); });
    await new Promise((resolve) => slowSrv.listen(0, '127.0.0.1', resolve));
    trackAndCloseServer(t, slowSrv);
    const timedOut = await searchTranscripts(
      { conversation_id: cid, query: 'SQLite WAL', deadline_ms: 80 },
      { brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${slowSrv.address().port}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'slow-model', AGY_CONTEXT_EMBEDDING_TIMEOUT_MS: '100' } },
    );
    assert.equal(timedOut.ok, true);
    assert.equal(timedOut.semantic_degraded, true);
    assert.equal(timedOut.semantic_error, 'EMBEDDING_TIMEOUT');
    assert.ok(timedOut.hits.length >= 1);
  });

  it('forwards MRL dimensions, verifies returned dims, scopes cache by #dims, and formats query-only instructions', async (t) => {
    clearQueryVectorCache();
    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-opt-mrl-');
    const cid = 'conv-mrl-inst';
    writeTranscript(brainDir, cid, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: 'Database vector cache passage' },
    ]);

    const seenBodies = [];
    const srv = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        seenBodies.push(parsed);
        const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
        const dim = Number.isInteger(parsed.dimensions) ? parsed.dimensions : 4;
        const data = inputs.map((txt, idx) => ({ index: idx, embedding: Array.from({ length: dim }, (_, d) => (d === 0 ? 1 : (txt.length % 7) * 0.01)) }));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data }));
      });
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    trackAndCloseServer(t, srv);

    const ep = `http://127.0.0.1:${srv.address().port}/v1/embeddings`;
    const envOpts = {
      brainDir,
      dataDir,
      env: {
        AGY_CONTEXT_EMBEDDING_ENDPOINT: ep,
        AGY_CONTEXT_EMBEDDING_MODEL: 'qwen-mrl',
        AGY_CONTEXT_EMBEDDING_DIMENSIONS: '64',
        AGY_CONTEXT_EMBEDDING_QUERY_INSTRUCTION: 'Retrieve relevant turns',
      },
    };

    const res = await searchTranscripts({ conversation_id: cid, query: 'vector cache', mode: 'semantic' }, envOpts);
    assert.equal(res.ok, true);
    assert.equal(seenBodies[0].dimensions, 64);
    assert.equal(seenBodies[0].input[0], 'Instruct: Retrieve relevant turns\nQuery:vector cache');
    assert.equal(seenBodies[1].dimensions, 64);
    assert.equal(seenBodies[1].input[0], 'Database vector cache passage');

    // Second identical query hits LRU query cache (no new query embedding request), and step vector is cached in SQLite
    const callsBefore = seenBodies.length;
    const resCached = await searchTranscripts({ conversation_id: cid, query: 'vector cache', mode: 'semantic' }, envOpts);
    assert.equal(resCached.ok, true);
    assert.equal(seenBodies.length, callsBefore);

    const { db } = openIndexDb(envOpts);
    try {
      const expectedScope = createHash('sha256').update(`${ep}#dims=64`).digest('hex');
      assert.equal(db.prepare('SELECT value FROM meta WHERE key = ?').get('embedding_endpoint:qwen-mrl')?.value, expectedScope);
      assert.equal(db.prepare('SELECT dims FROM step_embeddings WHERE model = ?').get('qwen-mrl')?.dims, 64);
    } finally {
      closeDbQuietly(db);
    }

    // Switching dimensions invalidates previous dimension cache cleanly
    const res128 = await searchTranscripts(
      { conversation_id: cid, query: 'vector cache', mode: 'semantic' },
      { ...envOpts, env: { ...envOpts.env, AGY_CONTEXT_EMBEDDING_DIMENSIONS: '128' } },
    );
    assert.equal(res128.ok, true);
    const { db: db2 } = openIndexDb(envOpts);
    try {
      assert.equal(db2.prepare('SELECT dims FROM step_embeddings WHERE model = ?').get('qwen-mrl')?.dims, 128);
    } finally {
      closeDbQuietly(db2);
    }

    const mixedSrv = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
        const data = inputs.map((_, idx) => ({ index: idx, embedding: new Array(idx === 0 ? 32 : 64).fill(0.1) }));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data }));
      });
    });
    await new Promise((resolve) => mixedSrv.listen(0, '127.0.0.1', resolve));
    trackAndCloseServer(t, mixedSrv);
    const mixedCid = 'conv-mrl-mixed-batch';
    writeTranscript(brainDir, mixedCid, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: 'First mixed batch step' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: 'Second mixed batch step' },
    ]);
    await assert.rejects(
      () => searchTranscripts(
        { conversation_id: mixedCid, query: 'mixed batch', mode: 'hybrid' },
        { brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${mixedSrv.address().port}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'mixed-mrl', AGY_CONTEXT_EMBEDDING_DIMENSIONS: '32' } },
      ),
      (err) => err?.code === 'EMBEDDING_DIMENSION_MISMATCH',
    );
  });

  it('enforces minScore floor, QMD top-rank RRF bonus, hybrid GENERIC skip, inline batch cap, and config.local.json cacheMaxMb', async (t) => {
    clearQueryVectorCache();
    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-opt-hybrid-');
    writeFileSync(join(dataDir, 'config.local.json'), JSON.stringify({ cacheMaxMb: 512, embeddingMinScore: 0.5 }), 'utf8');
    const cfg = resolveRuntimeConfig({ brainDir, dataDir, env: {} });
    assert.equal(cfg.cache_max_mb, 512);
    assert.equal(cfg.embedding_min_score, 0.5);

    const fused = fuseWithRrf(
      [{ step_index: 10, type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', snippet: 'top-fts', files: [], chars: 10 }],
      [{ step_index: 20, type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', snippet: 'top-sem', files: [], chars: 10, semantic_score: 0.91 }],
      60,
    );
    assert.ok(fused[0].score > 1 / 61 + 0.04);
    assert.equal(fused.find(h => h.step_index === 20)?.semantic_score, 0.91);

    const cid = 'conv-hybrid-skip';
    const rows = [
      { step_index: 0, source: 'TOOL', type: 'GENERIC', created_at: '2026-12-01T10:00:00Z', content: 'Tool output generic payload database' },
      ...Array.from({ length: 20 }, (_, i) => ({
        step_index: i + 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: `2026-12-01T10:${String(i + 1).padStart(2, '0')}:00Z`,
        content: `Planner response turn ${i} database schema`,
      })),
    ];
    writeTranscript(brainDir, cid, rows);

    const embeddedInputs = [];
    const srv = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
        embeddedInputs.push(...inputs);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: inputs.map((txt, idx) => ({ index: idx, embedding: textToVec(txt) })) }));
      });
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    trackAndCloseServer(t, srv);

    const envOpts = {
      brainDir,
      dataDir,
      env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${srv.address().port}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'cap-model' },
    };
    const { db } = openIndexDb(envOpts);
    try {
      syncConversationSteps(db, cid, envOpts);
      const semRes = await searchSemanticCandidates(db, [cid], 'database network', { hybridMode: true, maxInlineBatches: 1, minScore: 0.99 }, envOpts);
      assert.equal(semRes.partial, true);
      assert.ok(semRes.newly_embedded <= 16);
      assert.ok(semRes.uncached_skipped >= 1);
      assert.equal(embeddedInputs.some(txt => txt.includes('Tool output generic payload')), false);
      assert.equal(semRes.candidates.length, 0);

      const callsBeforeKept = embeddedInputs.length;
      const keptRes = await searchSemanticCandidates(db, [cid], 'database network', { hybridMode: true, maxInlineBatches: 0, minScore: 0.5 }, envOpts);
      assert.equal(embeddedInputs.length, callsBeforeKept);
      assert.ok(keptRes.candidates.length > 0);
    } finally {
      closeDbQuietly(db);
    }
  });

  it('supports warmupEmbeddings dry-run, incremental caching, prune-stale-dims, 429 retry, and doctor vector stats', async (t) => {
    clearQueryVectorCache();
    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-opt-warm-');
    const cid = 'conv-warmup';
    writeTranscript(brainDir, cid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'First core user question' },
      { step_index: 1, source: 'TOOL', type: 'GENERIC', created_at: '2026-12-01T10:01:00Z', content: 'Noisy tool output skipped by default' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:02:00Z', content: 'Second core assistant answer' },
    ]);

    let reqs = 0;
    const srv = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        reqs += 1;
        if (reqs === 1) { res.writeHead(429); res.end('rate limited'); return; }
        const parsed = JSON.parse(body || '{}');
        const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
        const dim = parsed.dimensions ?? 32;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: inputs.map((txt, idx) => ({ index: idx, embedding: Array.from({ length: dim }, (_, k) => (k === 0 ? 1 : (txt.length % 5) * 0.01)) })) }));
      });
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    trackAndCloseServer(t, srv);

    const envOpts = {
      brainDir,
      dataDir,
      env: {
        AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${srv.address().port}/v1/embeddings`,
        AGY_CONTEXT_EMBEDDING_MODEL: 'warm-model',
        AGY_CONTEXT_EMBEDDING_DIMENSIONS: '32',
        AGY_CONTEXT_EMBEDDING_QUERY_INSTRUCTION: 'Find turns',
      },
    };

    const dry = await warmupEmbeddings({ recent: 10, dryRun: true }, envOpts);
    assert.equal(dry.ok, true);
    assert.equal(dry.dry_run, true);
    assert.equal(dry.steps_to_embed, 2);
    assert.equal(reqs, 0);

    const run1 = await warmupEmbeddings({ recent: 10, delayMs: 10, maxRetries: 2 }, envOpts);
    assert.equal(run1.ok, true);
    assert.equal(run1.steps_embedded, 2);
    assert.equal(run1.dims, 32);

    const run2 = await warmupEmbeddings({ recent: 10, delayMs: 0 }, envOpts);
    assert.equal(run2.ok, true);
    assert.equal(run2.steps_already_cached, 2);
    assert.equal(run2.steps_embedded, 0);

    const doc = runDoctor(envOpts);
    assert.equal(doc.ok, true);
    assert.equal(doc.semantic.default_mode, 'hybrid');
    assert.equal(doc.semantic.dimensions, 32);
    assert.equal(doc.semantic.query_instruction_set, true);
    assert.equal(doc.databases.index_sqlite.embedding_count, 2);

    const stats = inspectEmbeddingStats(envOpts);
    assert.equal(stats.ok, true);
    assert.equal(stats.core_turns, 2);
    assert.equal(stats.cached_embeddings, 2);
    assert.equal(stats.by_model_dims[0]?.dims, 32);
    assert.equal(stats.by_model_dims[0]?.count, 2);

    const pruneDry = await warmupEmbeddings(
      { recent: 10, dryRun: true },
      { ...envOpts, env: { ...envOpts.env, AGY_CONTEXT_EMBEDDING_DIMENSIONS: '64' } },
    );
    assert.equal(pruneDry.stale_dim_rows, 2);

    const switchRes = await warmupEmbeddings(
      { recent: 10, delayMs: 0 },
      { ...envOpts, env: { ...envOpts.env, AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${srv.address().port}/v1/embeddings?v=2` } },
    );
    assert.equal(switchRes.ok, true);
    assert.equal(switchRes.steps_already_cached, 0);
    assert.equal(switchRes.steps_embedded, 2);
  });

  it('scales default search deadline with embeddingTimeoutMs for hybrid/semantic while keeping fts/regex caps', () => {
    assert.equal(resolveDefaultSearchMs('hybrid', 'single', { timeout_ms: 15000 }), 16000);
    assert.equal(resolveDefaultSearchMs('semantic', 'wildcard', { timeout_ms: 12000 }), 13000);
    assert.equal(resolveDefaultSearchMs('hybrid', 'single', { timeout_ms: 4000 }), 5000);
    assert.equal(resolveDefaultSearchMs('fts', 'single', { timeout_ms: 15000 }), 5000);
    assert.equal(resolveDefaultSearchMs('regex', 'single', { timeout_ms: 15000 }), 1500);
    assert.equal(resolveDefaultSearchMs('regex', 'wildcard', { timeout_ms: 15000 }), 2000);
  });

  it('prunes stale/other models safely after FTS5 >2^53 rowid and flags unset-dim intra-batch mismatch', async (t) => {
    clearQueryVectorCache();
    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-opt-prune-');
    const cid = 'conv-prune-bigrowid';
    writeTranscript(brainDir, cid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Alpha prune check' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: 'Beta prune check' },
    ]);
    const srv = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
        const dim = parsed.dimensions ?? 8;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: inputs.map((_, i) => ({ index: i, embedding: new Array(dim).fill(0.25) })) }));
      });
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    trackAndCloseServer(t, srv);
    const ep = `http://127.0.0.1:${srv.address().port}/v1/embeddings`;
    const baseEnv = { AGY_CONTEXT_EMBEDDING_ENDPOINT: ep, AGY_CONTEXT_EMBEDDING_MODEL: 'old-model', AGY_CONTEXT_EMBEDDING_DIMENSIONS: '8' };
    await warmupEmbeddings({ recent: 5, delayMs: 0 }, { brainDir, dataDir, env: baseEnv });
    const { db } = openIndexDb({ brainDir, dataDir, env: baseEnv });
    try {
      const row = db.prepare('SELECT id FROM steps WHERE conversation_id = ? LIMIT 1').get(cid);
      db.exec('BEGIN IMMEDIATE;');
      db.prepare('DELETE FROM steps_fts WHERE rowid = ?').run(row.id);
      db.exec('COMMIT;');
      assert.ok(db.prepare('SELECT last_insert_rowid() AS r').get().r >= 0);
    } finally { closeDbQuietly(db); }
    const pruned = await warmupEmbeddings(
      { recent: 5, delayMs: 0, pruneOtherModels: true, pruneStaleDims: true },
      { brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: ep, AGY_CONTEXT_EMBEDDING_MODEL: 'new-model', AGY_CONTEXT_EMBEDDING_DIMENSIONS: '8' } },
    );
    assert.equal(pruned.ok, true);
    assert.equal(pruned.pruned_other_models, 2);
    await assert.rejects(
      () => embedTexts(['a', 'b'], { enabled: true, endpoint: ep, model: 'm', allow_remote: false, timeout_ms: 2000 }, Infinity, {
        fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ data: [{ index: 0, embedding: new Array(8).fill(0.1) }, { index: 1, embedding: new Array(16).fill(0.1) }] }) }),
      }),
      (err) => err?.code === 'EMBEDDING_DIMENSION_MISMATCH',
    );
  });
});

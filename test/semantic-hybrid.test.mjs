import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { closeDbQuietly, openIndexDb } from '../src/index/db.mjs';
import { syncConversationSteps } from '../src/index/sync.mjs';
import { searchTranscripts } from '../src/search/fts.mjs';
import { fuseWithRrf } from '../src/search/rank.mjs';
import { embedTexts, resolveSemanticConfig } from '../src/semantic/provider.mjs';
import { cosineSimilarity, decodeVectorBlob, encodeVectorBlob, searchSemanticCandidates } from '../src/semantic/vector.mjs';
import { makeDualSandbox, makeSandbox, writeTranscript } from './helpers/sandbox.mjs';
import { startConstVecServer, startMockEmbeddingServer, textToVec, trackAndCloseServer } from './helpers/semantic-mock.mjs';

describe('semantic & hybrid RRF end-to-end contracts', () => {
  it('throws SEMANTIC_NOT_CONFIGURED in strict mode="semantic" and falls back cleanly in mode="hybrid"', async (t) => {
    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-sem-uncfg-');
    const convId = 'conv-sem-unconfigured';
    writeTranscript(brainDir, convId, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Verify SQLite fallback needle' },
    ]);

    const envOpts = { brainDir, dataDir, env: {} };
    await assert.rejects(
      () => searchTranscripts({ conversation_id: convId, query: 'fallback needle', mode: 'semantic' }, envOpts),
      err => err && err.code === 'SEMANTIC_NOT_CONFIGURED',
    );

    const hybridFallback = await searchTranscripts(
      { conversation_id: convId, query: 'fallback needle', mode: 'hybrid' },
      envOpts,
    );
    assert.equal(hybridFallback.ok, true);
    assert.deepEqual(hybridFallback.hits.map(h => h.step_index), [0]);
  });

  it('persists Float32Array BLOBs and runs OpenAI + Ollama loopback embeddings and hybrid RRF fusion', async (t) => {
    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-sem-live-');
    const convId = 'conv-sem-live';
    writeTranscript(brainDir, convId, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: 'Configured database SQLite schema index' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: 'Adjusted network socket retry policy' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:02:00Z', content: 'Updated UI color palette' },
    ]);

    const blob = encodeVectorBlob([0.5, 0.25, -0.75]);
    const decoded = decodeVectorBlob(blob);
    assert.equal(decoded instanceof Float32Array, true);
    assert.equal(decoded.length, 3);
    assert.ok(Math.abs(cosineSimilarity([1, 0, 0], [1, 0, 0]) - 1) < 1e-6);

    const openAiMock = await startMockEmbeddingServer(t, 'openai');
    const ollamaMock = await startMockEmbeddingServer(t, 'ollama');

    const ollamaCfg = resolveSemanticConfig({
      env: {
        AGY_CONTEXT_EMBEDDING_ENDPOINT: `${ollamaMock.baseUrl}/api/embeddings`,
        AGY_CONTEXT_EMBEDDING_MODEL: 'nomic-embed-text',
      },
    });
    const ollamaVecs = await embedTexts(['database schema'], ollamaCfg);
    assert.equal(ollamaVecs.length, 1);
    assert.ok(ollamaVecs[0][0] > 0.9);

    const envOpts = {
      brainDir,
      dataDir,
      env: {
        AGY_CONTEXT_EMBEDDING_ENDPOINT: `${openAiMock.baseUrl}/v1/embeddings`,
        AGY_CONTEXT_EMBEDDING_MODEL: 'mock-embed',
        AGY_CONTEXT_EMBEDDING_API_KEY: 'local-test-token',
      },
    };

    const { db } = openIndexDb(envOpts);
    try {
      syncConversationSteps(db, convId, envOpts);
      const semRes = await searchSemanticCandidates(
        db,
        [convId],
        'database schema',
        { limit: 3, deadlineAt: Date.now() + 10_000 },
        envOpts,
      );
      assert.equal(semRes.candidates[0].step_index, 0);
      const cachedCount = db.prepare('SELECT COUNT(*) AS cnt FROM step_embeddings').get().cnt;
      assert.equal(cachedCount, 3);
    } finally {
      closeDbQuietly(db);
    }

    const semRes = await searchTranscripts(
      { conversation_id: convId, query: 'network socket retry', mode: 'semantic', limit: 3 },
      envOpts,
    );
    assert.equal(semRes.mode, 'semantic');
    assert.equal(semRes.hits[0].step_index, 1);

    const hybridRes = await searchTranscripts(
      { conversation_id: convId, query: 'database SQLite', mode: 'hybrid', limit: 3 },
      envOpts,
    );
    assert.equal(hybridRes.mode, 'hybrid');
    assert.equal(hybridRes.hits[0].step_index, 0);

    const fused = fuseWithRrf(
      [
        { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', snippet: 'a', files: [], chars: 10 },
        { step_index: 0, type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', snippet: 'b', files: [], chars: 10 },
      ],
      [
        { step_index: 0, type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', snippet: 'b', files: [], chars: 10 },
      ],
      60,
    );
    assert.equal(fused[0].step_index, 0);
  });

  it('rejects dimension mismatches and invalidates cache on endpoint, query route, and concurrent race switches', async (t) => {
    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-sem-dim-');
    const cid = 'conv-r13-dim-mismatch';
    writeTranscript(brainDir, cid, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: 'database connection pool' },
    ]);

    let reqCount = 0;
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        reqCount += 1;
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        const vec = reqCount % 2 === 1 ? [1, 0] : [1, 0, 0];
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: inputs.map((_, index) => ({ index, embedding: vec })) }));
      });
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    trackAndCloseServer(t, srv);
    const envOpts = {
      brainDir,
      dataDir,
      env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${srv.address().port}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'dim-mismatch-model' },
    };

    const { db } = openIndexDb(envOpts);
    try {
      syncConversationSteps(db, cid, envOpts);
      await assert.rejects(
        () => searchSemanticCandidates(db, [cid], 'database', {}, envOpts),
        (err) => err?.code === 'EMBEDDING_DIMENSION_MISMATCH',
      );
    } finally {
      closeDbQuietly(db);
    }

    await assert.rejects(
      () => searchTranscripts({ conversation_id: cid, mode: 'hybrid', query: 'database' }, envOpts),
      (err) => err?.code === 'EMBEDDING_DIMENSION_MISMATCH',
    );

    const epCid = 'conv-r17-endpoint-switch';
    writeTranscript(brainDir, epCid, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: 'endpoint vector payload' },
    ]);
    const ep1 = await startConstVecServer(t, [1, 0, 0]);
    const ep2 = await startConstVecServer(t, [0, 1, 0]);
    const { db: dbEp } = openIndexDb(envOpts);
    try {
      syncConversationSteps(dbEp, epCid, envOpts);
      const r1 = await searchSemanticCandidates(dbEp, [epCid], 'q', {}, { brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: ep1, AGY_CONTEXT_EMBEDDING_MODEL: 'shared-model' } });
      assert.equal(r1.total_matches, 1);
      const r2 = await searchSemanticCandidates(dbEp, [epCid], 'q', {}, { brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: ep2, AGY_CONTEXT_EMBEDDING_MODEL: 'shared-model' } });
      assert.equal(r2.total_matches, 1);

      const routeServer = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const inputs = Array.isArray(body.input) ? body.input : [body.input];
          const vec = req.url?.includes('route=b') ? [0, 1, 0] : [1, 0, 0];
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: inputs.map((_, index) => ({ index, embedding: vec })) }));
        });
      });
      await new Promise((resolve) => routeServer.listen(0, '127.0.0.1', resolve));
      trackAndCloseServer(t, routeServer);
      const routeBase = `http://127.0.0.1:${routeServer.address().port}/v1/embeddings`;
      const qA = await searchSemanticCandidates(dbEp, [epCid], 'q', {}, { brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `${routeBase}?route=a`, AGY_CONTEXT_EMBEDDING_MODEL: 'route-model' } });
      assert.equal(qA.total_matches, 1);
      const qB = await searchSemanticCandidates(dbEp, [epCid], 'q', {}, { brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `${routeBase}?route=b`, AGY_CONTEXT_EMBEDDING_MODEL: 'route-model' } });
      assert.equal(qB.total_matches, 1);

      let slowACalls = 0;
      let markBatchStarted;
      const batchStarted = new Promise((resolve) => { markBatchStarted = resolve; });
      let unblockBatchA;
      const batchGate = new Promise((resolve) => { unblockBatchA = resolve; });
      const raceServer = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', async () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const inputs = Array.isArray(body.input) ? body.input : [body.input];
          if (req.url?.startsWith('/slow-a')) {
            slowACalls += 1;
            const callIdx = slowACalls;
            if (callIdx >= 2) { markBatchStarted(); await batchGate; }
            const vec = callIdx === 1 ? [1, 0, 0] : [0.99, 0.01, 0];
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: inputs.map((_, index) => ({ index, embedding: vec })) }));
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: inputs.map((_, index) => ({ index, embedding: [0, 1, 0] })) }));
        });
      });
      await new Promise((resolve) => raceServer.listen(0, '127.0.0.1', resolve));
      trackAndCloseServer(t, raceServer);
      const raceBase = `http://127.0.0.1:${raceServer.address().port}`;
      const envSlowA = { brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `${raceBase}/slow-a`, AGY_CONTEXT_EMBEDDING_MODEL: 'race-model' } };
      const envFastB = { brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `${raceBase}/fast-b`, AGY_CONTEXT_EMBEDDING_MODEL: 'race-model' } };

      const promiseA = searchSemanticCandidates(dbEp, [epCid], 'qA', {}, envSlowA);
      await batchStarted;
      const resB = await searchSemanticCandidates(dbEp, [epCid], 'qB', {}, envFastB);
      assert.equal(resB.total_matches, 1);
      unblockBatchA();
      const resA = await promiseA;
      assert.equal(resA.partial, true);
      const expectedScopeB = createHash('sha256').update(`${raceBase}/fast-b`).digest('hex');
      assert.equal(dbEp.prepare('SELECT value FROM meta WHERE key = ?').get('embedding_endpoint:race-model')?.value, expectedScopeB);
      const storedRow = dbEp.prepare('SELECT dims, vec FROM step_embeddings WHERE model = ?').get('race-model');
      assert.ok(storedRow);
      const storedVec = new Float32Array(storedRow.vec.buffer, storedRow.vec.byteOffset, storedRow.dims);
      assert.ok(Math.abs(storedVec[1] - 1) < 1e-6 && Math.abs(storedVec[0]) < 1e-6);
      const resBAgain = await searchSemanticCandidates(dbEp, [epCid], 'qB', {}, envFastB);
      assert.equal(resBAgain.total_matches, 1);

      const qCred = await searchSemanticCandidates(dbEp, [epCid], 'q', {}, {
        brainDir,
        dataDir,
        env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `${routeBase}?route=b&api_key=SECRET_TOKEN_XYZ`, AGY_CONTEXT_EMBEDDING_MODEL: 'cred-model' },
      });
      assert.equal(qCred.total_matches, 1);
      const credMetaVal = dbEp.prepare('SELECT value FROM meta WHERE key = ?').get('embedding_endpoint:cred-model')?.value ?? '';
      assert.equal(credMetaVal.includes('SECRET_TOKEN_XYZ'), false);
      assert.equal(/^[0-9a-f]{64}$/.test(credMetaVal), true);
    } finally {
      closeDbQuietly(dbEp);
    }
  });

  it('enforces R25 snippet mutation race withholding and R26 pre-embed source switch isolation', async (t) => {
    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-sem-snip-');
    const snipCid = 'r25-snip-race';
    writeTranscript(brainDir, snipCid, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T15:00:00Z', content: 'Database concept initial alpha' },
    ]);
    const { db } = openIndexDb({ brainDir, dataDir });
    try {
      syncConversationSteps(db, snipCid, { brainDir, dataDir });
      const seedMock = await startMockEmbeddingServer(t, 'openai');
      const snipCfg = { brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `${seedMock.baseUrl}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'snip-race-model' } };
      const seededHit = await searchSemanticCandidates(db, [snipCid], 'database', { limit: 5 }, snipCfg);
      assert.equal(seededHit.candidates.length, 1);

      const dbRaceWriter = new DatabaseSync(join(dataDir, 'index.sqlite'));
      const origExecRace = db.exec.bind(db);
      let raceBeginCount = 0;
      let mutatedAfterScore = false;
      try {
        db.exec = (sql) => {
          if (String(sql).trim() === 'BEGIN;') {
            raceBeginCount += 1;
            if (raceBeginCount === 2 && !mutatedAfterScore) {
              mutatedAfterScore = true;
              dbRaceWriter.exec('BEGIN IMMEDIATE;');
              dbRaceWriter.prepare('UPDATE steps SET raw_text = ?, fts_text = ? WHERE conversation_id = ? AND step_index = 0').run('Unrelated brand new text omega', 'Unrelated brand new text omega', snipCid);
              dbRaceWriter.prepare('DELETE FROM step_embeddings WHERE step_id IN (SELECT id FROM steps WHERE conversation_id = ?)').run(snipCid);
              dbRaceWriter.exec('COMMIT;');
            }
          }
          return origExecRace(sql);
        };
        const raced = await searchSemanticCandidates(db, [snipCid], 'database', { limit: 5 }, snipCfg);
        assert.equal(mutatedAfterScore, true);
        assert.equal(raced.candidates.length, 0);
        assert.equal(raced.partial, true);
      } finally {
        db.exec = origExecRace;
        closeDbQuietly(dbRaceWriter);
      }
    } finally {
      closeDbQuietly(db);
    }

    const { desktopRoot: swDesktop, cliRoot: swCli, dataDir: swData, brainRoots } = makeDualSandbox(t, 'agy-ctx-r26-sw-');
    const swEnv = { brainRoots, dataDir: swData };
    const swCid = 'r26-pre-embed-switch';
    writeTranscript(swDesktop, swCid, [{ step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: 'Desktop alpha step' }]);
    writeTranscript(swCli, swCid, [{ step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T11:00:00Z', content: 'CLI TOP_SECRET_LEAK_OMEGA' }]);

    const seenInputs = [];
    let swFlipped = false;
    const { db: dbSw } = openIndexDb(swEnv);
    try {
      const swServer = http.createServer((req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', c => { body += c; });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          const inputs = Array.isArray(parsed.input) ? parsed.input : [String(parsed.input || '')];
          seenInputs.push(...inputs);
          if (!swFlipped) {
            swFlipped = true;
            syncConversationSteps(dbSw, swCid, { ...swEnv, source: 'cli' });
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: inputs.map((txt, idx) => ({ index: idx, embedding: textToVec(txt) })) }));
        });
      });
      await new Promise(resolve => swServer.listen(0, '127.0.0.1', resolve));
      trackAndCloseServer(t, swServer);

      const swRes = await searchTranscripts(
        { conversation_id: swCid, source: 'all', mode: 'semantic', query: 'Desktop' },
        { ...swEnv, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${swServer.address().port}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'r26-sw' } },
      );
      assert.equal(swFlipped, true);
      assert.deepEqual(seenInputs, ['Desktop']);
      assert.equal(swRes.ok, false);
      assert.equal(swRes.reason, 'TIMED_OUT');
      assert.equal(swRes.sessions_searched, 0);
    } finally {
      closeDbQuietly(dbSw);
    }
  });
});

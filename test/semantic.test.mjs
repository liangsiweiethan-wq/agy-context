import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { closeDbQuietly, openIndexDb } from '../src/index/db.mjs';
import { syncConversationSteps } from '../src/index/sync.mjs';
import { searchTranscripts } from '../src/search/fts.mjs';
import { fuseWithRrf } from '../src/search/rank.mjs';
import { embedTexts, resolvePinnedTargets, resolveSemanticConfig } from '../src/semantic/provider.mjs';
import {
  cosineSimilarity,
  decodeVectorBlob,
  encodeVectorBlob,
  loadScopedCandidates,
  searchSemanticCandidates,
} from '../src/semantic/vector.mjs';

function makeSandbox(t, prefix = 'agy-ctx-sem-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const brainDir = join(root, 'brain');
  const dataDir = join(root, 'plugin_data');
  mkdirSync(brainDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return { root, brainDir, dataDir };
}

function trackAndCloseServer(t, server) {
  const sockets = new Set();
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  t.after(() => {
    for (const s of sockets) s.destroy();
    server.closeAllConnections?.();
    server.closeIdleConnections?.();
    return new Promise((resolve) => server.close(() => resolve()));
  });
}

function writeTranscript(brainDir, convId, records) {
  const logsDir = join(brainDir, convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const filePath = join(logsDir, 'transcript_full.jsonl');
  writeFileSync(filePath, `${records.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  return filePath;
}

function textToVec(text) {
  const lower = String(text || '').toLowerCase();
  return [
    lower.includes('database') || lower.includes('sqlite') || lower.includes('schema') ? 1 : 0,
    lower.includes('network') || lower.includes('retry') || lower.includes('socket') ? 1 : 0,
    lower.includes('ui') || lower.includes('theme') || lower.includes('color') ? 1 : 0,
  ];
}

async function startMockEmbeddingServer(t, mode = 'openai') {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      body += chunk;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      requests.push({ url: req.url, headers: req.headers, body: parsed });

      res.writeHead(200, { 'content-type': 'application/json' });
      if (mode === 'ollama') {
        const input = Array.isArray(parsed.input) ? parsed.input : [parsed.prompt || parsed.input || ''];
        if (req.url?.includes('/api/embed')) {
          res.end(JSON.stringify({ embeddings: input.map(textToVec) }));
        } else {
          res.end(JSON.stringify({ embedding: textToVec(input[0]) }));
        }
      } else {
        const inputs = Array.isArray(parsed.input) ? parsed.input : [String(parsed.input || '')];
        res.end(
          JSON.stringify({
            data: inputs.map((txt, index) => ({ index, embedding: textToVec(txt) })),
          }),
        );
      }
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  trackAndCloseServer(t, server);
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
  };
}

describe('semantic loopback SSRF guard, vector cache & hybrid RRF contracts', () => {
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

  it('blocks HTTP 302/307 redirects without connecting to redirect target and skips stale step_ids deleted mid-embed', async (t) => {
    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-sem-ssrf-');
    const convId = 'conv-sem-race';
    writeTranscript(brainDir, convId, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: 'Database schema anchor' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: 'Database stale step deleted mid-flight' },
    ]);

    // 1. Redirect SSRF guard (302 & 307 must abort before hitting redirect destination)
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

    // 2. Concurrent step pruning during async embedTexts must skip stale step_id cleanly without FK error
    const { db } = openIndexDb({ brainDir, dataDir });
    try {
      syncConversationSteps(db, convId, { brainDir, dataDir });
      let deletedStep1 = false;
      const raceServer = http.createServer((req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', c => { body += c; });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          const inputs = Array.isArray(parsed.input) ? parsed.input : [String(parsed.input || '')];
          if (!deletedStep1 && inputs.some(txt => txt.includes('stale step deleted'))) {
            deletedStep1 = true;
            db.prepare('DELETE FROM steps WHERE conversation_id = ? AND step_index = 1').run(convId);
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: inputs.map((txt, idx) => ({ index: idx, embedding: textToVec(txt) })) }));
        });
      });
      await new Promise(resolve => raceServer.listen(0, '127.0.0.1', resolve));
      trackAndCloseServer(t, raceServer);

      const envOpts = {
        brainDir,
        dataDir,
        env: {
          AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${raceServer.address().port}/v1/embeddings`,
          AGY_CONTEXT_EMBEDDING_MODEL: 'mock-race',
        },
      };
      const semRes = await searchSemanticCandidates(db, [convId], 'database schema', { limit: 5 }, envOpts);
      assert.equal(deletedStep1, true);
      assert.deepEqual(semRes.candidates.map(c => c.step_index), [0]);
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM step_embeddings').get().cnt, 1);
    } finally {
      closeDbQuietly(db);
    }
  });

  it('throws SEMANTIC_NOT_CONFIGURED in strict mode="semantic" and falls back cleanly in mode="hybrid"', async (t) => {
    const { brainDir, dataDir } = makeSandbox(t);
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
    const { brainDir, dataDir } = makeSandbox(t);
    const convId = 'conv-sem-live';
    writeTranscript(brainDir, convId, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: 'Configured database SQLite schema index' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: 'Adjusted network socket retry policy' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:02:00Z', content: 'Updated UI color palette' },
    ]);

    // Vector math & Float32Array BLOB roundtrip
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

      // Cached in step_embeddings as Float32Array BLOB
      const cachedCount = db.prepare('SELECT COUNT(*) AS cnt FROM step_embeddings').get().cnt;
      assert.equal(cachedCount, 3);
    } finally {
      closeDbQuietly(db);
    }

    // End-to-end searchTranscripts mode='semantic' and mode='hybrid' (RRF)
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

    // Pure RRF fusion prioritizes overlapping top hits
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

  it('enforces Gate 2 REMOTE_HTTPS_REQUIRED, 2 MiB cap, direct loopback Host pinning, and raw_text SHA-256 race invalidation', async (t) => {
    // 1. Remote http:// rejected even when AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING='1'
    assert.throws(
      () => resolveSemanticConfig({
        env: {
          AGY_CONTEXT_EMBEDDING_ENDPOINT: 'http://remote.example.com/v1/embeddings',
          AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING: '1',
        },
      }),
      err => err && err.code === 'REMOTE_HTTPS_REQUIRED',
    );

    // 2. Direct loopback connect preserves Host header ('localhost:<port>')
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

    // 3. >2 MiB response body rejected cleanly without unbounded buffering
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

    // 4. In-flight steps.raw_text mutation triggers text_sha256 invalidation (not persisted/scored)
    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-sem-sha-');
    const convId = 'conv-sem-rawsha';
    writeTranscript(brainDir, convId, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: 'Database anchor untouched' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: 'Database stale-text candidate' },
    ]);

    const { db } = openIndexDb({ brainDir, dataDir });
    try {
      syncConversationSteps(db, convId, { brainDir, dataDir });
      let mutatedStep1 = false;
      const raceShaServer = http.createServer((req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', c => { body += c; });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          const inputs = Array.isArray(parsed.input) ? parsed.input : [String(parsed.input || '')];
          if (!mutatedStep1 && inputs.some(txt => txt.includes('stale-text candidate'))) {
            mutatedStep1 = true;
            db.prepare('UPDATE steps SET raw_text = ? WHERE conversation_id = ? AND step_index = 1').run(
              'Database mutated while embedding in flight',
              convId,
            );
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: inputs.map((txt, idx) => ({ index: idx, embedding: textToVec(txt) })) }));
        });
      });
      await new Promise(resolve => raceShaServer.listen(0, '127.0.0.1', resolve));
      trackAndCloseServer(t, raceShaServer);

      const envOpts = {
        brainDir,
        dataDir,
        env: {
          AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${raceShaServer.address().port}/v1/embeddings`,
          AGY_CONTEXT_EMBEDDING_MODEL: 'mock-sha-race',
        },
      };
      const semRes = await searchSemanticCandidates(db, [convId], 'database anchor', { limit: 5 }, envOpts);
      assert.equal(mutatedStep1, true);
      assert.deepEqual(semRes.candidates.map(c => c.step_index), [0]);
      const embRows = db.prepare(
        'SELECT st.step_index FROM step_embeddings se JOIN steps st ON st.id = se.step_id ORDER BY st.step_index',
      ).all();
      assert.deepEqual(embRows.map(r => r.step_index), [0]);
    } finally {
      closeDbQuietly(db);
    }
  });

  it('enforces R3 source isolation across mid-embed switch, bounded scan chars, and mid-body stream EMBEDDING_TIMEOUT', async (t) => {
    const dualRoot = mkdtempSync(join(tmpdir(), 'agy-ctx-sem-r3-'));
    t.after(() => rmSync(dualRoot, { recursive: true, force: true }));
    const desktopRoot = join(dualRoot, 'desktop-brain');
    const cliRoot = join(dualRoot, 'cli-brain');
    const dataDir = join(dualRoot, 'plugin_data');
    mkdirSync(desktopRoot, { recursive: true });
    mkdirSync(cliRoot, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const brainRoots = [
      { kind: 'desktop', dir: desktopRoot },
      { kind: 'cli', dir: cliRoot },
    ];
    const sharedCid = 'shared-sem-r3';
    writeTranscript(desktopRoot, sharedCid, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: 'Database desktop semantic target' },
    ]);
    writeTranscript(cliRoot, sharedCid, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T11:00:00Z', content: 'Database cli semantic target' },
    ]);

    const { db } = openIndexDb({ brainRoots, dataDir });
    try {
      // 1. Sync desktop session, then verify source='cli' never reads desktop steps
      syncConversationSteps(db, sharedCid, { brainRoots, dataDir, source: 'desktop' });
      const okMock = await startMockEmbeddingServer(t, 'openai');
      const cliEnv = {
        brainRoots,
        dataDir,
        env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `${okMock.baseUrl}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'mock-r3' },
      };
      const emptyCli = await searchSemanticCandidates(db, [sharedCid], 'database', { source: 'cli', limit: 5 }, cliEnv);
      assert.deepEqual(emptyCli.candidates, []);

      // 2. Mid-embed source_root switch in SQLite invalidates embedding persistence & scoring for source='desktop'
      let switched = false;
      const switchServer = http.createServer((req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', c => { body += c; });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}');
          const inputs = Array.isArray(parsed.input) ? parsed.input : [String(parsed.input || '')];
          if (!switched && inputs.some(txt => txt.includes('desktop semantic target'))) {
            switched = true;
            db.prepare("UPDATE sessions SET source_root = 'cli' WHERE conversation_id = ?").run(sharedCid);
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: inputs.map((txt, idx) => ({ index: idx, embedding: textToVec(txt) })) }));
        });
      });
      await new Promise(resolve => switchServer.listen(0, '127.0.0.1', resolve));
      trackAndCloseServer(t, switchServer);

      const switchedRes = await searchSemanticCandidates(
        db,
        [sharedCid],
        'database',
        { source: 'desktop', limit: 5 },
        {
          brainRoots,
          dataDir,
          env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `${switchServer.address().port ? `http://127.0.0.1:${switchServer.address().port}/v1/embeddings` : ''}`, AGY_CONTEXT_EMBEDDING_MODEL: 'mock-switch' },
        },
      );
      assert.equal(switched, true);
      assert.deepEqual(switchedRes.candidates, []);
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM step_embeddings').get().cnt, 0);

      // 3. Bounded streaming scan caps at MAX_SEMANTIC_SCAN_CHARS (2,000,000) and flags partial: true
      const bigCid = 'conv-sem-bounded';
      const bigRows = Array.from({ length: 140 }, (_, i) => ({
        step_index: i,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T12:00:00Z',
        content: `Database chunk ${i} ${'X'.repeat(15_500)}`,
      }));
      writeTranscript(desktopRoot, bigCid, bigRows);
      syncConversationSteps(db, bigCid, { brainRoots, dataDir, source: 'desktop' });
      const cachedStepIds = db.prepare('SELECT id FROM steps WHERE conversation_id = ?').all(bigCid);
      const fakeBlob = encodeVectorBlob([1, 0, 0]);
      const insEmb = db.prepare("INSERT INTO step_embeddings(step_id, model, dims, vec) VALUES (?, 'mock-r3', 3, ?)");
      for (const r of cachedStepIds) insEmb.run(r.id, fakeBlob);

      const boundedRes = await searchSemanticCandidates(db, [bigCid], 'database', { source: 'desktop', limit: 5 }, cliEnv);
      assert.equal(boundedRes.partial, true);
      assert.ok(boundedRes.total_matches < 140);

      // 4. Mid-body stalled HTTP response raises EMBEDDING_TIMEOUT and causes searchSemanticCandidates partial: true
      const stallCid = 'cli-stall-cid';
      writeTranscript(cliRoot, stallCid, [
        { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T13:00:00Z', content: 'Database cli uncached stall step' },
      ]);
      syncConversationSteps(db, stallCid, { brainRoots, dataDir, source: 'cli' });

      let reqNo = 0;
      const stallServer = http.createServer((req, res) => {
        let body = '';
        req.setEncoding('utf8');
        req.on('data', c => { body += c; });
        req.on('end', () => {
          reqNo += 1;
          if (reqNo === 1) {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }] }));
          } else {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.write('{"data":[{"index":0');
          }
        });
      });
      await new Promise(resolve => stallServer.listen(0, '127.0.0.1', resolve));
      trackAndCloseServer(t, stallServer);

      const stallCfg = resolveSemanticConfig({
        env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${stallServer.address().port}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'mock-stall' },
      });
      const partialRes = await searchSemanticCandidates(
        db,
        [stallCid],
        'database',
        { source: 'cli', deadlineAt: Date.now() + 80 },
        {
          brainRoots,
          dataDir,
          env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: stallCfg.endpoint, AGY_CONTEXT_EMBEDDING_MODEL: 'mock-stall' },
        },
      );
      assert.equal(partialRes.partial, true);

      // Direct embedTexts call hitting mid-body stall (#3) rejects specifically with EMBEDDING_TIMEOUT
      await assert.rejects(
        () => embedTexts(['stall mid body'], stallCfg, Date.now() + 80),
        err => err && err.code === 'EMBEDDING_TIMEOUT',
      );

      // 5. R4 embedded NUL (\0) bytes in raw_text still trigger MAX_SEMANTIC_SCAN_CHARS (2,000,000) budget
      const nulCid = 'conv-sem-nul-budget';
      writeTranscript(cliRoot, nulCid, [
        { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T14:00:00Z', content: 'placeholder 0' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T14:01:00Z', content: 'placeholder 1' },
        { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T14:02:00Z', content: 'placeholder 2' },
      ]);
      syncConversationSteps(db, nulCid, { brainRoots, dataDir, source: 'cli' });
      const nulPayload = `database \0${'N'.repeat(800_000)}`;
      const updNul = db.prepare('UPDATE steps SET raw_text = ?, fts_text = NULL WHERE conversation_id = ? AND step_index = ?');
      const nulBlob = encodeVectorBlob([1, 0, 0]);
      const insNulEmb = db.prepare("INSERT OR REPLACE INTO step_embeddings(step_id, model, dims, vec) VALUES (?, 'mock-r3', 3, ?)");
      for (const idx of [0, 1, 2]) {
        updNul.run(nulPayload, nulCid, idx);
        const stepRow = db.prepare('SELECT id FROM steps WHERE conversation_id = ? AND step_index = ?').get(nulCid, idx);
        insNulEmb.run(stepRow.id, nulBlob);
      }
      const nulRes = await searchSemanticCandidates(db, [nulCid], 'database', { source: 'cli', limit: 5 }, cliEnv);
      assert.equal(nulRes.partial, true);
      assert.equal(nulRes.total_matches, 2);

      // 6. R5 oversized single first row (>2,000,000 chars with embedded \0) returns partial: true with 0 candidates (no first-row exemption)
      const giantSemCid = 'conv-r5-sem-giant-first';
      writeTranscript(cliRoot, giantSemCid, [
        { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T15:00:00Z', content: 'placeholder' },
      ]);
      syncConversationSteps(db, giantSemCid, { brainRoots, dataDir, source: 'cli' });
      const giantPayload = `database giantneedle \0${'G'.repeat(2_200_000)}`;
      db.prepare('UPDATE steps SET raw_text = ?, fts_text = NULL WHERE conversation_id = ? AND step_index = 0').run(giantPayload, giantSemCid);
      const gId = db.prepare('SELECT id FROM steps WHERE conversation_id = ? AND step_index = 0').get(giantSemCid).id;
      insNulEmb.run(gId, nulBlob);

      const giantSemRes = await searchSemanticCandidates(db, [giantSemCid], 'database giantneedle', { source: 'cli', limit: 5 }, cliEnv);
      assert.equal(giantSemRes.partial, true);
      assert.equal(giantSemRes.total_matches, 0);
      assert.deepEqual(giantSemRes.candidates, []);
    } finally {
      closeDbQuietly(db);
    }
  });

  it('rejects cross-request vector dimension mismatches explicitly with EMBEDDING_DIMENSION_MISMATCH', async (t) => {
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
    const addr = srv.address();
    const envOpts = {
      brainDir,
      dataDir,
      env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${addr.port}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'dim-mismatch-model' },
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

    const remoteIpv6 = await resolvePinnedTargets(new URL('https://[2001:db8::1]/v1/embeddings'), true);
    assert.deepEqual(remoteIpv6, [{ host: '2001:db8::1', family: 6 }]);

    // GPT R17 P2-3: switching AGY_CONTEXT_EMBEDDING_ENDPOINT with identical model name & dims invalidates cached endpoint vectors
    const epCid = 'conv-r17-endpoint-switch';
    writeTranscript(brainDir, epCid, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: 'endpoint vector payload' },
    ]);
    const mkVecServer = async (vec) => {
      const s = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const inputs = Array.isArray(body.input) ? body.input : [body.input];
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: inputs.map((_, index) => ({ index, embedding: vec })) }));
        });
      });
      await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
      trackAndCloseServer(t, s);
      return `http://127.0.0.1:${s.address().port}/v1/embeddings`;
    };
    const ep1 = await mkVecServer([1, 0, 0]);
    const ep2 = await mkVecServer([0, 1, 0]);
    const { db: dbEp } = openIndexDb(envOpts);
    try {
      syncConversationSteps(dbEp, epCid, envOpts);
      const r1 = await searchSemanticCandidates(dbEp, [epCid], 'q', {}, { brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: ep1, AGY_CONTEXT_EMBEDDING_MODEL: 'shared-model' } });
      assert.equal(r1.total_matches, 1);
      const r2 = await searchSemanticCandidates(dbEp, [epCid], 'q', {}, { brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: ep2, AGY_CONTEXT_EMBEDDING_MODEL: 'shared-model' } });
      assert.equal(r2.total_matches, 1);

      // R18: query string route change invalidates cached embeddings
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

      // R18: concurrent slow-A vs fast-B race never lets A overwrite B's vectors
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
            if (callIdx >= 2) {
              markBatchStarted();
              await batchGate;
            }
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

      // R19: endpoint query credentials must not persist in plaintext meta, and read snapshot rejects scope mismatch
      const qCred = await searchSemanticCandidates(dbEp, [epCid], 'q', {}, {
        brainDir,
        dataDir,
        env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `${routeBase}?route=b&api_key=SECRET_TOKEN_XYZ`, AGY_CONTEXT_EMBEDDING_MODEL: 'cred-model' },
      });
      assert.equal(qCred.total_matches, 1);
      const credMetaVal = dbEp.prepare('SELECT value FROM meta WHERE key = ?').get('embedding_endpoint:cred-model')?.value ?? '';
      assert.equal(credMetaVal.includes('SECRET_TOKEN_XYZ'), false);
      assert.equal(/^[0-9a-f]{64}$/.test(credMetaVal), true);

      const staleSnapshot = loadScopedCandidates(
        dbEp,
        [epCid],
        { role: 'all', source: 'all', includeSystem: false, afterStep: null, beforeStep: null },
        'race-model',
        3,
        createHash('sha256').update(`${raceBase}/slow-a`).digest('hex'),
      );
      assert.equal(staleSnapshot.scopeChanged, true);
      assert.equal(staleSnapshot.partial, true);
      assert.equal(staleSnapshot.metaRows.length, 0);
      assert.equal(staleSnapshot.vectorByStepId.size, 0);

      // R20: malformed non-JSON embedding body must never echo credentials, and two-connection WAL snapshots stay isolated
      const badBodyServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{ not valid json SECRET_BODY_TOKEN');
      });
      await new Promise((resolve) => badBodyServer.listen(0, '127.0.0.1', resolve));
      trackAndCloseServer(t, badBodyServer);
      await assert.rejects(
        () => searchSemanticCandidates(dbEp, [epCid], 'q', {}, {
          brainDir,
          dataDir,
          env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${badBodyServer.address().port}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'bad-json-model' },
        }),
        (err) => err?.code === 'EMBEDDING_REQUEST_FAILED' && !String(err?.message || '').includes('SECRET_BODY_TOKEN'),
      );

      const scopeWalA = createHash('sha256').update(`${routeBase}?route=wal-a`).digest('hex');
      const scopeWalB = createHash('sha256').update(`${routeBase}?route=wal-b`).digest('hex');
      const walStepId = dbEp.prepare('SELECT id FROM steps WHERE conversation_id = ? LIMIT 1').get(epCid)?.id;
      assert.ok(walStepId);
      dbEp.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('embedding_endpoint:wal-model', scopeWalA);
      dbEp.prepare('INSERT OR REPLACE INTO step_embeddings(step_id, model, dims, vec) VALUES (?, ?, ?, ?)').run(walStepId, 'wal-model', 3, encodeVectorBlob([1, 0, 0]));

      const dbWriter = new DatabaseSync(join(dataDir, 'index.sqlite'));
      try {
        dbEp.exec('BEGIN;');
        const snapScopeBefore = dbEp.prepare('SELECT value FROM meta WHERE key = ?').get('embedding_endpoint:wal-model')?.value;
        assert.equal(snapScopeBefore, scopeWalA);

        dbWriter.exec('BEGIN IMMEDIATE;');
        dbWriter.prepare('DELETE FROM step_embeddings WHERE model = ?').run('wal-model');
        dbWriter.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('embedding_endpoint:wal-model', scopeWalB);
        dbWriter.prepare('INSERT INTO step_embeddings(step_id, model, dims, vec) VALUES (?, ?, ?, ?)').run(walStepId, 'wal-model', 3, encodeVectorBlob([0, 1, 0]));
        dbWriter.exec('COMMIT;');

        const pinnedRow = dbEp.prepare('SELECT dims, vec FROM step_embeddings WHERE step_id = ? AND model = ?').get(walStepId, 'wal-model');
        const pinnedVec = new Float32Array(pinnedRow.vec.buffer, pinnedRow.vec.byteOffset, pinnedRow.dims);
        assert.ok(Math.abs(pinnedVec[0] - 1) < 1e-6);
        dbEp.exec('COMMIT;');
      } finally {
        closeDbQuietly(dbWriter);
      }

      const afterCommitA = loadScopedCandidates(dbEp, [epCid], { role: 'all', source: 'all', includeSystem: false, afterStep: null, beforeStep: null }, 'wal-model', 3, scopeWalA);
      assert.equal(afterCommitA.scopeChanged, true);
      assert.equal(afterCommitA.metaRows.length, 0);
      assert.equal(afterCommitA.vectorByStepId.size, 0);
      const afterCommitB = loadScopedCandidates(dbEp, [epCid], { role: 'all', source: 'all', includeSystem: false, afterStep: null, beforeStep: null }, 'wal-model', 3, scopeWalB);
      assert.equal(afterCommitB.scopeChanged, false);
      assert.equal(afterCommitB.vectorByStepId.size, 1);

      // R21: fetchImpl bad-JSON path never echoes body secrets, and mid-loadScopedCandidates WAL writer commit cannot leak into pinned snapshot
      await assert.rejects(
        () => embedTexts(['q'], { enabled: true, endpoint: `${routeBase}?route=fetch`, model: 'fetch-model', timeout_ms: 2000, allow_remote: false }, Infinity, {
          fetchImpl: async () => ({ ok: true, text: async () => '{ bad json SECRET_FETCH_TOKEN' }),
        }),
        (err) => err?.code === 'EMBEDDING_REQUEST_FAILED' && !String(err?.message || '').includes('SECRET_FETCH_TOKEN'),
      );

      dbEp.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('embedding_endpoint:wal-mid', scopeWalA);
      dbEp.prepare('INSERT OR REPLACE INTO step_embeddings(step_id, model, dims, vec) VALUES (?, ?, ?, ?)').run(walStepId, 'wal-mid', 3, encodeVectorBlob([1, 0, 0]));
      const dbMidWriter = new DatabaseSync(join(dataDir, 'index.sqlite'));
      const origPrepare = dbEp.prepare.bind(dbEp);
      let midCommitted = false;
      try {
        dbEp.prepare = (sql) => {
          if (!midCommitted && String(sql).includes('LEFT JOIN step_embeddings')) {
            midCommitted = true;
            dbMidWriter.exec('BEGIN IMMEDIATE;');
            dbMidWriter.prepare('DELETE FROM step_embeddings WHERE model = ?').run('wal-mid');
            dbMidWriter.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('embedding_endpoint:wal-mid', scopeWalB);
            dbMidWriter.prepare('INSERT OR REPLACE INTO step_embeddings(step_id, model, dims, vec) VALUES (?, ?, ?, ?)').run(walStepId, 'wal-mid', 3, encodeVectorBlob([0, 1, 0]));
            dbMidWriter.exec('COMMIT;');
          }
          return origPrepare(sql);
        };
        const midSnap = loadScopedCandidates(dbEp, [epCid], { role: 'all', source: 'all', includeSystem: false, afterStep: null, beforeStep: null }, 'wal-mid', 3, scopeWalA);
        assert.equal(midCommitted, true);
        assert.equal(midSnap.scopeChanged, false);
        const snapVec = midSnap.vectorByStepId.get(walStepId);
        assert.ok(snapVec && Math.abs(snapVec[0] - 1) < 1e-6 && Math.abs(snapVec[1]) < 1e-6);
      } finally {
        dbEp.prepare = origPrepare;
        closeDbQuietly(dbMidWriter);
      }

      // R25: slow DNS resolution obeys request deadlineAt, and snippet verification drops rows mutated/re-embedded after scoring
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

      const snipCid = 'r25-snip-race';
      writeTranscript(brainDir, snipCid, [
        { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T15:00:00Z', content: 'Database concept initial alpha' },
      ]);
      syncConversationSteps(dbEp, snipCid, { brainDir, dataDir });
      const seedMock = await startMockEmbeddingServer(t, 'openai');
      const snipCfg = { brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `${seedMock.baseUrl}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'snip-race-model' } };
      const seededHit = await searchSemanticCandidates(dbEp, [snipCid], 'database', { limit: 5 }, snipCfg);
      assert.equal(seededHit.candidates.length, 1);

      const dbRaceWriter = new DatabaseSync(join(dataDir, 'index.sqlite'));
      const origExecRace = dbEp.exec.bind(dbEp);
      let raceBeginCount = 0;
      let mutatedAfterScore = false;
      try {
        dbEp.exec = (sql) => {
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
        const raced = await searchSemanticCandidates(dbEp, [snipCid], 'database', { limit: 5 }, snipCfg);
        assert.equal(mutatedAfterScore, true);
        assert.equal(raced.candidates.length, 0);
        assert.equal(raced.partial, true);
      } finally {
        dbEp.exec = origExecRace;
        closeDbQuietly(dbRaceWriter);
      }

      // R26: pre-embed source switch during query embedding never sends switched CLI text to embedding endpoint & withholds search
      const { root: swRoot } = makeSandbox(t, 'agy-ctx-r26-sw-');
      const swDesktop = join(swRoot, 'r26-desktop');
      const swCli = join(swRoot, 'r26-cli');
      const swData = join(swRoot, 'r26-data');
      mkdirSync(swDesktop, { recursive: true });
      mkdirSync(swCli, { recursive: true });
      mkdirSync(swData, { recursive: true });
      const swEnv = { brainRoots: [{ kind: 'desktop', dir: swDesktop }, { kind: 'cli', dir: swCli }], dataDir: swData };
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

      // R26: ECONNREFUSED multi-target retry respects remaining absolute deadlineAt
      const net = await import('node:net');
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
    } finally {
      closeDbQuietly(dbEp);
    }
  });
});

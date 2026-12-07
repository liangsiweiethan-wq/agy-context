import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { closeDbQuietly, openIndexDb } from '../src/index/db.mjs';
import { syncConversationSteps } from '../src/index/sync.mjs';
import { encodeVectorBlob, loadScopedCandidates, searchSemanticCandidates } from '../src/semantic/vector.mjs';
import { makeDualSandbox, makeSandbox, writeTranscript } from './helpers/sandbox.mjs';
import { startMockEmbeddingServer, textToVec, trackAndCloseServer } from './helpers/semantic-mock.mjs';

describe('semantic vector cache, race invalidation & scan budget contracts', () => {
  it('skips stale step_ids deleted mid-embed and invalidates on raw_text SHA-256 race', async (t) => {
    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-sem-race-');
    const convId = 'conv-sem-race';
    writeTranscript(brainDir, convId, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: 'Database schema anchor' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: 'Database stale step deleted mid-flight' },
    ]);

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
        env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${raceServer.address().port}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'mock-race' },
      };
      const semRes = await searchSemanticCandidates(db, [convId], 'database schema', { limit: 5 }, envOpts);
      assert.equal(deletedStep1, true);
      assert.deepEqual(semRes.candidates.map(c => c.step_index), [0]);
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM step_embeddings').get().cnt, 1);
    } finally {
      closeDbQuietly(db);
    }

    const shaConv = 'conv-sem-rawsha';
    writeTranscript(brainDir, shaConv, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: 'Database anchor untouched' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: 'Database stale-text candidate' },
    ]);
    const { db: dbSha } = openIndexDb({ brainDir, dataDir });
    try {
      syncConversationSteps(dbSha, shaConv, { brainDir, dataDir });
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
            dbSha.prepare('UPDATE steps SET raw_text = ? WHERE conversation_id = ? AND step_index = 1').run(
              'Database mutated while embedding in flight',
              shaConv,
            );
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: inputs.map((txt, idx) => ({ index: idx, embedding: textToVec(txt) })) }));
        });
      });
      await new Promise(resolve => raceShaServer.listen(0, '127.0.0.1', resolve));
      trackAndCloseServer(t, raceShaServer);

      const semRes = await searchSemanticCandidates(dbSha, [shaConv], 'database anchor', { limit: 5 }, {
        brainDir,
        dataDir,
        env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${raceShaServer.address().port}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'mock-sha-race' },
      });
      assert.equal(mutatedStep1, true);
      assert.deepEqual(semRes.candidates.map(c => c.step_index), [0]);
      const embRows = dbSha.prepare(
        'SELECT st.step_index FROM step_embeddings se JOIN steps st ON st.id = se.step_id WHERE st.conversation_id = ? ORDER BY st.step_index',
      ).all(shaConv);
      assert.deepEqual(embRows.map(r => r.step_index), [0]);
    } finally {
      closeDbQuietly(dbSha);
    }
  });

  it('enforces R3 source isolation across mid-embed switch, bounded scan chars, NUL budget, and mid-body stall partial', async (t) => {
    const { desktopRoot, cliRoot, dataDir, brainRoots } = makeDualSandbox(t, 'agy-ctx-sem-r3-');
    const sharedCid = 'shared-sem-r3';
    writeTranscript(desktopRoot, sharedCid, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: 'Database desktop semantic target' },
    ]);
    writeTranscript(cliRoot, sharedCid, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T11:00:00Z', content: 'Database cli semantic target' },
    ]);

    const { db } = openIndexDb({ brainRoots, dataDir });
    try {
      syncConversationSteps(db, sharedCid, { brainRoots, dataDir, source: 'desktop' });
      const okMock = await startMockEmbeddingServer(t, 'openai');
      const cliEnv = {
        brainRoots,
        dataDir,
        env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `${okMock.baseUrl}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'mock-r3' },
      };
      const emptyCli = await searchSemanticCandidates(db, [sharedCid], 'database', { source: 'cli', limit: 5 }, cliEnv);
      assert.deepEqual(emptyCli.candidates, []);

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
          env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${switchServer.address().port}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'mock-switch' },
        },
      );
      assert.equal(switched, true);
      assert.deepEqual(switchedRes.candidates, []);
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM step_embeddings').get().cnt, 0);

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

      const stallCid = 'cli-stall-cid';
      writeTranscript(cliRoot, stallCid, [
        { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T13:00:00Z', content: 'Database cli uncached stall step' },
      ]);
      syncConversationSteps(db, stallCid, { brainRoots, dataDir, source: 'cli' });
      let reqNo = 0;
      const stallServer = http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          reqNo += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          if (reqNo === 1) res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }] }));
          else res.write('{"data":[{"index":0');
        });
      });
      await new Promise(resolve => stallServer.listen(0, '127.0.0.1', resolve));
      trackAndCloseServer(t, stallServer);

      const partialRes = await searchSemanticCandidates(
        db,
        [stallCid],
        'database',
        { source: 'cli', deadlineAt: Date.now() + 80 },
        { brainRoots, dataDir, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${stallServer.address().port}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'mock-stall' } },
      );
      assert.equal(partialRes.partial, true);

      const nulCid = 'conv-sem-nul-budget';
      writeTranscript(cliRoot, nulCid, [
        { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T14:00:00Z', content: 'placeholder 0' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T14:01:00Z', content: 'placeholder 1' },
        { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T14:02:00Z', content: 'placeholder 2' },
      ]);
      syncConversationSteps(db, nulCid, { brainRoots, dataDir, source: 'cli' });
      const nulPayload = `database \0${'N'.repeat(800_000)}`;
      const updNul = db.prepare('UPDATE steps SET raw_text = ?, fts_text = NULL WHERE conversation_id = ? AND step_index = ?');
      const insNulEmb = db.prepare("INSERT OR REPLACE INTO step_embeddings(step_id, model, dims, vec) VALUES (?, 'mock-r3', 3, ?)");
      for (const idx of [0, 1, 2]) {
        updNul.run(nulPayload, nulCid, idx);
        const stepRow = db.prepare('SELECT id FROM steps WHERE conversation_id = ? AND step_index = ?').get(nulCid, idx);
        insNulEmb.run(stepRow.id, fakeBlob);
      }
      const nulRes = await searchSemanticCandidates(db, [nulCid], 'database', { source: 'cli', limit: 5 }, cliEnv);
      assert.equal(nulRes.partial, true);
      assert.equal(nulRes.total_matches, 2);

      const giantSemCid = 'conv-r5-sem-giant-first';
      writeTranscript(cliRoot, giantSemCid, [
        { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T15:00:00Z', content: 'placeholder' },
      ]);
      syncConversationSteps(db, giantSemCid, { brainRoots, dataDir, source: 'cli' });
      const giantPayload = `database giantneedle \0${'G'.repeat(2_200_000)}`;
      db.prepare('UPDATE steps SET raw_text = ?, fts_text = NULL WHERE conversation_id = ? AND step_index = 0').run(giantPayload, giantSemCid);
      const gId = db.prepare('SELECT id FROM steps WHERE conversation_id = ? AND step_index = 0').get(giantSemCid).id;
      insNulEmb.run(gId, fakeBlob);

      const giantSemRes = await searchSemanticCandidates(db, [giantSemCid], 'database giantneedle', { source: 'cli', limit: 5 }, cliEnv);
      assert.equal(giantSemRes.partial, true);
      assert.equal(giantSemRes.total_matches, 0);
      assert.deepEqual(giantSemRes.candidates, []);
    } finally {
      closeDbQuietly(db);
    }
  });

  it('enforces R19-R21 read snapshot scope pinning and two-connection WAL snapshot isolation', (t) => {
    const { brainDir, dataDir, envOpts } = makeSandbox(t, 'agy-ctx-sem-wal-');
    const epCid = 'conv-wal-snap';
    writeTranscript(brainDir, epCid, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: 'endpoint vector payload' },
    ]);

    const { db: dbEp } = openIndexDb(envOpts);
    try {
      syncConversationSteps(dbEp, epCid, envOpts);
      const walStepId = dbEp.prepare('SELECT id FROM steps WHERE conversation_id = ? LIMIT 1').get(epCid)?.id;
      assert.ok(walStepId);

      const scopeWalA = createHash('sha256').update('http://127.0.0.1:1/v1/embeddings?route=wal-a').digest('hex');
      const scopeWalB = createHash('sha256').update('http://127.0.0.1:1/v1/embeddings?route=wal-b').digest('hex');
      dbEp.prepare('INSERT OR REPLACE INTO meta(key, value) VALUES (?, ?)').run('embedding_endpoint:wal-model', scopeWalA);
      dbEp.prepare('INSERT OR REPLACE INTO step_embeddings(step_id, model, dims, vec) VALUES (?, ?, ?, ?)').run(walStepId, 'wal-model', 3, encodeVectorBlob([1, 0, 0]));

      const staleSnapshot = loadScopedCandidates(
        dbEp,
        [epCid],
        { role: 'all', source: 'all', includeSystem: false, afterStep: null, beforeStep: null },
        'wal-model',
        3,
        scopeWalB,
      );
      assert.equal(staleSnapshot.scopeChanged, true);
      assert.equal(staleSnapshot.partial, true);
      assert.equal(staleSnapshot.metaRows.length, 0);
      assert.equal(staleSnapshot.vectorByStepId.size, 0);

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
    } finally {
      closeDbQuietly(dbEp);
    }
  });
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, statSync, utimesSync } from 'node:fs';
import { describe, it } from 'node:test';

import { listSessions, refreshSessionCatalog } from '../src/index/catalog.mjs';
import { closeDbQuietly, openIndexDb, pruneIndexedStepsIfNeeded, touchSessionAccess } from '../src/index/db.mjs';
import { syncConversationSteps } from '../src/index/sync.mjs';
import { makeDualSandbox, writeTranscriptFile } from './helpers/sandbox.mjs';

describe('incremental sync edge cases: bad-tail timeout, subagent promotion & oversized skips', () => {
  it('enforces R5 timed-out bad-tail hash parity across trailing malformed lines', (t) => {
    const { desktopRoot, envOpts } = makeDualSandbox(t, 'agy-ctx-r5-tail-');
    const rec0 = JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T12:00:00Z', content: 'Valid head before malformed tail' });
    const rec1 = JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T12:01:00Z', content: 'Pending record committed on timeout' });
    const rec2 = JSON.stringify({ step_index: 2, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T12:02:00Z', content: 'Appended after timeout' });
    const badLine = '{"step_index":99,"bad":\n';
    const cidBigBad = 'conv-r5-hash-invariant';
    const tpBigBad = writeTranscriptFile(desktopRoot, cidBigBad, 'transcript_full.jsonl', `${rec0}\n`);
    const rec0Bytes = Buffer.byteLength(`${rec0}\n`, 'utf8');
    const rec1Bytes = Buffer.byteLength(`${rec1}\n`, 'utf8');

    const openedTimeout = openIndexDb(envOpts);
    try {
      assert.equal(syncConversationSteps(openedTimeout.db, cidBigBad, envOpts).total_steps, 1);

      appendFileSync(tpBigBad, `${rec1}\n${badLine.repeat(10)}`, 'utf8');
      let nowCalls = 0;
      const resTimed = syncConversationSteps(openedTimeout.db, cidBigBad, {
        ...envOpts,
        batchSize: 10,
        deadlineAt: 100,
        now: () => {
          nowCalls += 1;
          return nowCalls <= 6 ? 0 : 101;
        },
      });
      assert.equal(resTimed.timed_out, true);
      const rowAfter = openedTimeout.db.prepare('SELECT indexed_offset, prefix_sha256 FROM sessions WHERE conversation_id = ?').get(cidBigBad);
      assert.equal(rowAfter.indexed_offset, rec0Bytes + rec1Bytes);
      assert.equal(
        rowAfter.prefix_sha256,
        createHash('sha256').update(readFileSync(tpBigBad).subarray(0, rowAfter.indexed_offset)).digest('hex'),
      );

      appendFileSync(tpBigBad, `${rec2}\n`, 'utf8');
      const resResume = syncConversationSteps(openedTimeout.db, cidBigBad, envOpts);
      assert.equal(resResume.rebuilt, false);
      assert.equal(resResume.total_steps, 3);
    } finally {
      closeDbQuietly(openedTimeout.db);
    }
  });

  it('incremental syncConversationSteps promotes previously promptless SYSTEM_MESSAGE subagent when USER_INPUT appends', (t) => {
    const { desktopRoot, envOpts } = makeDualSandbox(t, 'agy-ctx-r13-promote-');
    const cid = 'promote-subagent-to-user';
    const filePath = writeTranscriptFile(desktopRoot, cid, 'transcript_full.jsonl', [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '2026-12-01T10:00:00Z', content: 'Worker boot' },
    ]);

    const { db: seedDb } = openIndexDb(envOpts);
    try {
      const seedSync = syncConversationSteps(seedDb, cid, envOpts);
      assert.equal(seedSync.total_steps, 1);
      assert.equal(seedDb.prepare('SELECT is_subagent, first_prompt FROM sessions WHERE conversation_id = ?').get(cid)?.is_subagent, 1);
    } finally {
      closeDbQuietly(seedDb);
    }

    const firstList = listSessions({}, envOpts);
    assert.equal(firstList.sessions.some((s) => s.conversation_id === cid), false);
    assert.equal(listSessions({ include_subagents: true }, envOpts).sessions.some((s) => s.conversation_id === cid), true);

    appendFileSync(
      filePath,
      `${JSON.stringify({ step_index: 1, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:05:00Z', metadata: { workspace: '/work/promoted-app' }, content: '<USER_REQUEST>\nPromote subagent session\n</USER_REQUEST>' })}\n`,
      'utf8',
    );
    const { db } = openIndexDb(envOpts);
    try {
      const syncRes = syncConversationSteps(db, cid, envOpts);
      assert.equal(syncRes.rebuilt, false);
      assert.equal(syncRes.added_steps, 1);
      const row = db.prepare('SELECT is_subagent, first_prompt, workspaces_json FROM sessions WHERE conversation_id = ?').get(cid);
      assert.equal(row.is_subagent, 0);
      assert.ok(row.first_prompt.includes('Promote subagent session'));
      assert.ok(JSON.parse(row.workspaces_json).includes('/work/promoted-app'));
    } finally {
      closeDbQuietly(db);
    }

    const secondList = listSessions({}, envOpts);
    const promoted = secondList.sessions.find((s) => s.conversation_id === cid);
    assert.ok(promoted);
    assert.equal(promoted.is_subagent, undefined);
    assert.ok(promoted.first_prompt.includes('Promote subagent session'));
    assert.ok(promoted.workspaces.includes('/work/promoted-app'));
  });

  it('enforces R25 same-size mtime-preserving rewrite detection and R26 oversized record skip', (t) => {
    const { desktopRoot, envOpts } = makeDualSandbox(t, 'agy-ctx-r25-sync-');
    const fixedSec = 1_764_700_000;
    const sameMtimeCid = 'r25-same-size-mtime';
    const sameMtimePath = writeTranscriptFile(desktopRoot, sameMtimeCid, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'SAME_MTIME_OLD_ALPHA' },
    ], fixedSec);

    const { db } = openIndexDb(envOpts);
    try {
      assert.equal(syncConversationSteps(db, sameMtimeCid, envOpts).total_steps, 1);
      const stBefore = statSync(sameMtimePath);

      writeTranscriptFile(desktopRoot, sameMtimeCid, 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'SAME_MTIME_NEW_OMEGA' },
      ], fixedSec);
      utimesSync(sameMtimePath, stBefore.atime, stBefore.mtime);
      assert.equal(statSync(sameMtimePath).size, stBefore.size);

      const resync = syncConversationSteps(db, sameMtimeCid, envOpts);
      assert.equal(resync.rebuilt, true);
      assert.equal(resync.did_write, true);
      assert.equal(db.prepare('SELECT raw_text FROM steps WHERE conversation_id = ? AND step_index = 0').get(sameMtimeCid)?.raw_text, 'SAME_MTIME_NEW_OMEGA');

      const ovCid = 'r26-oversized-record';
      writeTranscriptFile(desktopRoot, ovCid, 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T09:00:00Z', content: 'Normal step zero' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T09:01:00Z', content: `HUGE_SKIP_RECORD ${'X'.repeat(900)}` },
        { step_index: 2, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T09:02:00Z', content: 'Normal step two' },
      ], fixedSec + 5);
      const ovRes = syncConversationSteps(db, ovCid, { ...envOpts, maxRecordBytes: 512 });
      assert.equal(ovRes.ok, true);
      assert.equal(ovRes.partial, true);
      assert.ok(ovRes.skipped_lines >= 1);
      assert.equal(ovRes.total_steps, 2);
      const keptSteps = db.prepare('SELECT step_index FROM steps WHERE conversation_id = ? ORDER BY step_index ASC').all(ovCid).map(r => r.step_index);
      assert.deepEqual(keptSteps, [0, 2]);
      const warmupRes = syncConversationSteps(db, ovCid, { ...envOpts, maxRecordBytes: 512 });
      assert.equal(warmupRes.ok, true);
      assert.equal(warmupRes.rebuilt, false);
      assert.equal(warmupRes.did_write, false);
    } finally {
      closeDbQuietly(db);
    }
  });

  it('survives >MAX_SAFE_INTEGER last_insert_rowid and skips tombstones on brand-new step inserts', (t) => {
    const { desktopRoot, envOpts } = makeDualSandbox(t, 'agy-ctx-bigint-fts-');
    const cidA = 'bigint-fts-alpha';
    const cidB = 'bigint-fts-beta';
    writeTranscriptFile(desktopRoot, cidA, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'OldAlphaToken before overwrite' },
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:01:00Z', content: 'FreshAlphaToken after overwrite' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:02:00Z', content: 'SecondBrandNewStep content' },
    ]);

    const { db, db_path } = openIndexDb(envOpts);
    try {
      db.exec('CREATE TEMP TABLE _high_rowid_probe (id INTEGER PRIMARY KEY)');
      const bump = db.prepare('INSERT INTO _high_rowid_probe(id) VALUES (?)');
      bump.setReadBigInts(true);
      bump.run(9_011_047_545_438_208n);

      const syncRes = syncConversationSteps(db, cidA, envOpts);
      assert.equal(syncRes.ok, true);
      assert.equal(syncRes.total_steps, 2);

      const oldHits = db.prepare("SELECT rowid FROM steps_fts WHERE steps_fts MATCH 'OldAlphaToken'").all();
      const newHits = db.prepare("SELECT rowid FROM steps_fts WHERE steps_fts MATCH 'FreshAlphaToken'").all();
      assert.equal(oldHits.length, 0);
      assert.equal(newHits.length, 1);

      bump.run(9_011_047_545_438_209n);
      writeTranscriptFile(desktopRoot, cidB, 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T11:00:00Z', content: 'BetaCatalogEntry content' },
      ]);
      const cat = refreshSessionCatalog(db, envOpts);
      assert.equal(cat.added >= 1, true);
      touchSessionAccess(db, [cidA, cidB]);
      bump.run(9_011_047_545_438_210n);
      syncConversationSteps(db, cidB, envOpts);
      bump.run(9_011_047_545_438_211n);
      const pruned = pruneIndexedStepsIfNeeded(db, db_path, { ...envOpts, maxCacheBytes: 1, targetBytes: 1, protectedIds: [cidB] });
      assert.equal(pruned.pruned_sessions, 1);
    } finally {
      closeDbQuietly(db);
    }
  });
});

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { refreshSessionCatalog } from '../src/index/catalog.mjs';
import {
  EMPTY_SHA256,
  closeDbQuietly,
  openIndexDb,
  pruneIndexedStepsIfNeeded,
  touchSessionAccess,
} from '../src/index/db.mjs';
import { syncConversationSteps } from '../src/index/sync.mjs';
import { makeDualSandbox, writeTranscriptFile } from './helpers/sandbox.mjs';

describe('incremental sync, LRU pruning & prefix SHA-256 contracts', () => {
  it('syncs in 200-step batches, holds back partial trailing JSONL, and rebuilds on truncation/same-size rewrite', (t) => {
    const { desktopRoot, envOpts } = makeDualSandbox(t, 'agy-ctx-sync-');
    const convId = 'conv-sync-flow';

    const batchRows = Array.from({ length: 450 }, (_, i) => ({
      step_index: i,
      source: i % 2 === 0 ? 'USER' : 'MODEL',
      type: i % 2 === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE',
      created_at: '2026-12-01T12:00:00Z',
      content: `Batch step ${i} payload token_${i}`,
    }));

    const tpath = writeTranscriptFile(desktopRoot, convId, 'transcript_full.jsonl', batchRows, 1_764_600_100);
    const partialTail = '{"step_index":450,"source":"USER","type":"USER_INPUT","content":"incomplete';
    appendFileSync(tpath, partialTail, 'utf8');
    const beforeMtimeMs = statSync(tpath).mtimeMs;

    const { db } = openIndexDb(envOpts);
    try {
      const s1 = syncConversationSteps(db, convId, envOpts);
      assert.equal(s1.ok, true);
      assert.equal(s1.found, true);
      assert.equal(s1.added_steps, 450);
      assert.equal(s1.total_steps, 450);
      assert.equal(s1.max_step_index, 449);
      assert.equal(s1.byte_offset, statSync(tpath).size - Buffer.byteLength(partialTail, 'utf8'));
      assert.equal(statSync(tpath).mtimeMs, beforeMtimeMs);

      appendFileSync(tpath, ' completed_tail"}\n', 'utf8');
      const s2 = syncConversationSteps(db, convId, envOpts);
      assert.equal(s2.rebuilt, false);
      assert.equal(s2.added_steps, 1);
      assert.equal(s2.total_steps, 451);

      writeTranscriptFile(
        desktopRoot,
        convId,
        'transcript_full.jsonl',
        [{ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T12:10:00Z', content: 'shrunk_v1' }],
        1_764_600_200,
      );
      const s3 = syncConversationSteps(db, convId, envOpts);
      assert.equal(s3.rebuilt, true);
      assert.equal(s3.total_steps, 1);

      const lineA = `${JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T12:10:00Z', content: 'AAAA_1111' })}\n`;
      const lineB = `${JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T12:10:00Z', content: 'BBBB_2222' })}\n`;
      assert.equal(Buffer.byteLength(lineA, 'utf8'), Buffer.byteLength(lineB, 'utf8'));
      writeTranscriptFile(desktopRoot, convId, 'transcript_full.jsonl', lineA, 1_764_600_300);
      syncConversationSteps(db, convId, envOpts);

      writeTranscriptFile(desktopRoot, convId, 'transcript_full.jsonl', lineB, 1_764_600_350);
      const s4 = syncConversationSteps(db, convId, envOpts);
      assert.equal(s4.rebuilt, true);
      assert.equal(db.prepare('SELECT raw_text FROM steps WHERE conversation_id = ?').get(convId).raw_text, 'BBBB_2222');

      const upId = 'conv-upgrade-full';
      writeTranscriptFile(desktopRoot, upId, 'transcript.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T12:00:00Z', content: 'compact only' },
      ], 1_764_600_400);
      const u1 = syncConversationSteps(db, upId, envOpts);
      assert.equal(u1.source_file, 'transcript.jsonl');

      writeTranscriptFile(desktopRoot, upId, 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T12:00:00Z', content: 'full upgraded step 0' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T12:00:05Z', content: 'full upgraded step 1' },
      ], 1_764_600_410);
      const u2 = syncConversationSteps(db, upId, envOpts);
      assert.equal(u2.rebuilt, true);
      assert.equal(u2.source_file, 'transcript_full.jsonl');
      assert.equal(u2.total_steps, 2);

      writeTranscriptFile(desktopRoot, 'conv-timeout-sync', 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T12:00:00Z', content: 'timeout check' },
      ], 1_764_600_420);
      const timedOutSync = syncConversationSteps(db, 'conv-timeout-sync', { ...envOpts, deadlineAt: Date.now() - 1 });
      assert.equal(timedOutSync.timed_out, true);
      assert.equal(timedOutSync.partial, true);
    } finally {
      closeDbQuietly(db);
    }
  });

  it('prunes LRU steps with incremental_vacuum while keeping sessions catalog rows and stops on WAL busy', (t) => {
    const { desktopRoot, envOpts } = makeDualSandbox(t, 'agy-ctx-lru-');
    const pad = 'lru_step_payload_'.repeat(300);

    for (const cid of ['conv-lru-old', 'conv-lru-mid', 'conv-lru-protected']) {
      writeTranscriptFile(desktopRoot, cid, 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: `${cid} ${pad}` },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: `${cid} reply ${pad}` },
      ]);
    }

    const { db, db_path } = openIndexDb(envOpts);
    try {
      refreshSessionCatalog(db, envOpts);
      syncConversationSteps(db, 'conv-lru-old', envOpts);
      syncConversationSteps(db, 'conv-lru-mid', envOpts);
      syncConversationSteps(db, 'conv-lru-protected', envOpts);

      db.prepare('UPDATE sessions SET last_accessed_ms = ? WHERE conversation_id = ?').run(100, 'conv-lru-old');
      db.prepare('UPDATE sessions SET last_accessed_ms = ? WHERE conversation_id = ?').run(200, 'conv-lru-mid');
      touchSessionAccess(db, ['conv-lru-protected']);

      const pruneRes = pruneIndexedStepsIfNeeded(db, db_path, {
        ...envOpts,
        maxCacheBytes: 1024,
        protectedIds: ['conv-lru-protected'],
      });
      assert.ok(pruneRes);
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM sessions').get().cnt, 3);
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE conversation_id = ?').get('conv-lru-old').cnt, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE conversation_id = ?').get('conv-lru-protected').cnt, 2);
      assert.equal(db.prepare('SELECT indexed_steps FROM sessions WHERE conversation_id = ?').get('conv-lru-old').indexed_steps, 0);

      const reader = new DatabaseSync(db_path);
      try {
        reader.exec('BEGIN; SELECT COUNT(*) FROM sessions;');
        writeTranscriptFile(desktopRoot, 'conv-wal-pin', 'transcript_full.jsonl', [
          { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:02:00Z', content: 'wal pin payload '.repeat(200) },
        ]);
        syncConversationSteps(db, 'conv-wal-pin', envOpts);

        db.exec('PRAGMA busy_timeout = 50;');
        const pruneBusy = pruneIndexedStepsIfNeeded(db, db_path, { ...envOpts, maxCacheBytes: 1024 });
        assert.equal(pruneBusy.skipped, true);
        assert.equal(pruneBusy.pruned_sessions, 0);
        assert.equal(db.prepare('SELECT COUNT(*) AS c FROM steps WHERE conversation_id = ?').get('conv-lru-protected').c, 2);
      } finally {
        try { reader.exec('ROLLBACK;'); } catch {}
        reader.close();
      }
    } finally {
      closeDbQuietly(db);
    }
  });

  it('detects mid-file rewrites, preserves hash on resume timeout, and enforces EMPTY_SHA256 / BOM+CRLF / tail invariants', (t) => {
    const { desktopRoot, cliRoot, envOpts } = makeDualSandbox(t, 'agy-ctx-sha-');
    const { db } = openIndexDb(envOpts);
    try {
      const prefixRows = Array.from({ length: 60 }, (_, i) => ({
        step_index: i,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:00:00Z',
        content: `Step_${String(i).padStart(3, '0')}_` + 'A'.repeat(180),
      }));
      writeTranscriptFile(desktopRoot, 'conv-mid-hash', 'transcript_full.jsonl', prefixRows, 1_764_600_500);
      assert.equal(syncConversationSteps(db, 'conv-mid-hash', envOpts).total_steps, 60);

      const mutatedRows = prefixRows.map((r, idx) => (idx === 30 ? { ...r, content: `Step_030_` + 'B'.repeat(180) } : r));
      mutatedRows.push({ step_index: 60, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:01:00Z', content: 'appended trigger' });
      writeTranscriptFile(desktopRoot, 'conv-mid-hash', 'transcript_full.jsonl', mutatedRows, 1_764_600_510);
      const s2 = syncConversationSteps(db, 'conv-mid-hash', envOpts);
      assert.equal(s2.rebuilt, true);
      assert.ok(db.prepare('SELECT raw_text FROM steps WHERE conversation_id = ? AND step_index = 30').get('conv-mid-hash').raw_text.includes('BBBB'));

      const resumeCid = 'conv-resume-timeout';
      const baseRecords = Array.from({ length: 10 }, (_, i) => ({
        step_index: i,
        source: i % 2 === 0 ? 'USER' : 'MODEL',
        type: i % 2 === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:00:00Z',
        content: `Resume check step ${i}`,
      }));
      const resumePath = writeTranscriptFile(desktopRoot, resumeCid, 'transcript_full.jsonl', baseRecords, 1_764_600_600);
      assert.equal(syncConversationSteps(db, resumeCid, envOpts).total_steps, 10);
      const beforeRow = db.prepare('SELECT indexed_offset, prefix_sha256 FROM sessions WHERE conversation_id = ?').get(resumeCid);
      assert.equal(beforeRow.prefix_sha256.length, 64);

      appendFileSync(
        resumePath,
        `${JSON.stringify({ step_index: 10, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:01:00Z', content: 'Appended after pause' })}\n`,
        'utf8',
      );
      const timedOutSync = syncConversationSteps(db, resumeCid, { ...envOpts, deadlineAt: 0 });
      assert.equal(timedOutSync.found, true);
      assert.equal(timedOutSync.partial, true);
      assert.equal(timedOutSync.timed_out, true);
      assert.equal(timedOutSync.did_write, false);
      const afterTimeoutRow = db.prepare('SELECT indexed_offset, prefix_sha256 FROM sessions WHERE conversation_id = ?').get(resumeCid);
      assert.equal(afterTimeoutRow.indexed_offset, beforeRow.indexed_offset);
      assert.equal(afterTimeoutRow.prefix_sha256, beforeRow.prefix_sha256);

      const recoveredSync = syncConversationSteps(db, resumeCid, envOpts);
      assert.equal(recoveredSync.rebuilt, false);
      assert.equal(recoveredSync.timed_out, false);
      assert.equal(recoveredSync.total_steps, 11);

      writeTranscriptFile(desktopRoot, 'conv-empty-sha', 'transcript_full.jsonl', '');
      assert.equal(syncConversationSteps(db, 'conv-empty-sha', envOpts).total_steps, 0);
      const emptyRow = db.prepare('SELECT indexed_offset, prefix_sha256 FROM sessions WHERE conversation_id = ?').get('conv-empty-sha');
      assert.equal(emptyRow.indexed_offset, 0);
      assert.equal(emptyRow.prefix_sha256, EMPTY_SHA256);
      assert.notEqual(emptyRow.prefix_sha256, 'EMPTY');

      const crlfPayload = `\ufeff${JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'BOM CRLF' })}\r\n${JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:01Z', content: 'tail without nl' })}`;
      const crlfPath = writeTranscriptFile(desktopRoot, 'conv-crlf-hash', 'transcript_full.jsonl', crlfPayload);
      assert.equal(syncConversationSteps(db, 'conv-crlf-hash', envOpts).total_steps, 2);
      const crlfRow = db.prepare('SELECT indexed_offset, prefix_sha256 FROM sessions WHERE conversation_id = ?').get('conv-crlf-hash');
      assert.equal(crlfRow.prefix_sha256, createHash('sha256').update(readFileSync(crlfPath).subarray(0, crlfRow.indexed_offset)).digest('hex'));

      writeTranscriptFile(desktopRoot, 'conv-partial-meta', 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Should not insert partial meta' },
      ]);
      const partialRes = syncConversationSteps(db, 'conv-partial-meta', { ...envOpts, deadlineAt: 0 });
      assert.equal(partialRes.partial, true);
      assert.equal(partialRes.timed_out, true);
      assert.equal(db.prepare('SELECT conversation_id FROM sessions WHERE conversation_id = ?').get('conv-partial-meta'), undefined);

      const rec0 = JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'First line' });
      const rec1 = JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:05Z', content: 'Second line' });
      for (const [cid, suffix] of [['conv-blank-tail', '\n'], ['conv-bad-tail', '{bad json}\n']]) {
        const tp = writeTranscriptFile(desktopRoot, cid, 'transcript_full.jsonl', `${rec0}\n${suffix}`);
        assert.equal(syncConversationSteps(db, cid, envOpts).total_steps, 1);
        const row1 = db.prepare('SELECT indexed_offset, prefix_sha256 FROM sessions WHERE conversation_id = ?').get(cid);
        assert.equal(row1.prefix_sha256, createHash('sha256').update(readFileSync(tp).subarray(0, row1.indexed_offset)).digest('hex'));
        appendFileSync(tp, `${rec1}\n`, 'utf8');
        const tailResume = syncConversationSteps(db, cid, envOpts);
        assert.equal(tailResume.rebuilt, false);
        assert.equal(tailResume.total_steps, 2);
      }

      writeTranscriptFile(cliRoot, 'shared-meta-r4', 'transcript.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T09:00:00Z', content: '<USER_REQUEST>\nCLI prompt alpha /srv/cli-proj/a.mjs\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T09:01:00Z', tool_calls: [{ name: 'edit_file', args: { Path: '/srv/cli-proj/a.mjs' } }] },
        { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T09:02:00Z', content: 'cli step 2' },
      ]);
      writeTranscriptFile(desktopRoot, 'shared-meta-r4', 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>\nDesktop prompt beta /srv/desk-proj/b.mjs\n</USER_REQUEST>' },
      ]);

      syncConversationSteps(db, 'shared-meta-r4', { ...envOpts, source: 'cli' });
      const metaCli = db.prepare('SELECT source_root, first_prompt, workspaces_json, approx_steps FROM sessions WHERE conversation_id = ?').get('shared-meta-r4');
      assert.equal(metaCli.source_root, 'cli');
      assert.ok(metaCli.first_prompt.includes('CLI prompt alpha'));
      assert.ok(metaCli.workspaces_json.includes('/srv/cli-proj'));
      assert.equal(metaCli.approx_steps, 3);

      syncConversationSteps(db, 'shared-meta-r4', { ...envOpts, source: 'desktop' });
      const metaDesk = db.prepare('SELECT source_root, first_prompt, workspaces_json, approx_steps FROM sessions WHERE conversation_id = ?').get('shared-meta-r4');
      assert.equal(metaDesk.source_root, 'desktop');
      assert.ok(metaDesk.first_prompt.includes('Desktop prompt beta'));
      assert.equal(metaDesk.first_prompt.includes('CLI prompt alpha'), false);
      assert.ok(metaDesk.workspaces_json.includes('/srv/desk-proj'));
      assert.equal(metaDesk.workspaces_json.includes('/srv/cli-proj'), false);
      assert.equal(metaDesk.approx_steps, 1);

      syncConversationSteps(db, 'shared-meta-r4', { ...envOpts, source: 'cli' });
      const metaBack = db.prepare('SELECT source_root, first_prompt, approx_steps FROM sessions WHERE conversation_id = ?').get('shared-meta-r4');
      assert.equal(metaBack.source_root, 'cli');
      assert.ok(metaBack.first_prompt.includes('CLI prompt alpha'));
      assert.equal(metaBack.approx_steps, 3);
    } finally {
      closeDbQuietly(db);
    }
  });
});

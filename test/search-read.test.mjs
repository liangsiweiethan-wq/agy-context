import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { fitPayloadToByteLimit } from '../src/core/budget.mjs';
import { MAX_RESPONSE_BYTES } from '../src/core/config.mjs';
import { searchTranscripts } from '../src/search/fts.mjs';
import { getTranscriptTimeline, readTranscriptSteps } from '../src/search/read.mjs';
import { makeDualSandbox, makeSandbox, writeTranscript } from './helpers/sandbox.mjs';

describe('batch ctx_read, ctx_timeline & snapshot consistency contracts', () => {
  it('supports batch ctx_read modes, role/clean_user/include_system filters, ctx_timeline kinds, and <=4096B byte cap', async (t) => {
    const { brainDir, envOpts } = makeSandbox(t, 'agy-ctx-sr-');
    const convId = 'conv-read-timeline';
    const bigCjk = '中文超长预算验证片段内容'.repeat(300);

    writeTranscript(brainDir, convId, [
      {
        step_index: 0,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:00:00Z',
        content: `<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>\n<USER_REQUEST>\nFirst clean prompt\n</USER_REQUEST>`,
      },
      {
        step_index: 1,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-01T10:01:00Z',
        content: 'System banner noise',
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:02:00Z',
        content: `Edited files ${bigCjk}`,
        tool_calls: [{ name: 'edit_file', args: { TargetFile: 'src/core/paths.mjs' } }],
      },
      {
        step_index: 3,
        source: 'SYSTEM',
        type: 'CHECKPOINT',
        created_at: '2026-12-01T10:03:00Z',
        content: 'Compaction checkpoint 1',
      },
      {
        step_index: 4,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:04:00Z',
        content: '<USER_REQUEST>\nFinal follow-up\n</USER_REQUEST>',
      },
    ]);

    const readStepsClean = await readTranscriptSteps(
      { conversation_id: convId, steps: [0, 4], clean_user: true },
      envOpts,
    );
    assert.equal(readStepsClean.steps[0].content, 'First clean prompt');
    assert.equal(readStepsClean.steps[1].content, 'Final follow-up');

    const readStepsRaw = await readTranscriptSteps(
      { conversation_id: convId, steps: [0], clean_user: false },
      envOpts,
    );
    assert.ok(readStepsRaw.steps[0].content.includes('<ADDITIONAL_METADATA>'));

    const readRanges = await readTranscriptSteps(
      {
        conversation_id: convId,
        ranges: [
          { start_step: 0, end_step: 1 },
          { start_step: 3, end_step: 4 },
        ],
        include_system: false,
      },
      envOpts,
    );
    assert.deepEqual(readRanges.steps.map(s => s.step_index), [0, 4]);

    const readAround = await readTranscriptSteps(
      { conversation_id: convId, around_step: 2, window: 1, role: 'assistant' },
      envOpts,
    );
    assert.deepEqual(readAround.steps.map(s => s.step_index), [2]);

    assert.throws(
      () => readTranscriptSteps({ conversation_id: convId, start_step: 0, end_step: 1, around_step: 1 }, envOpts),
      err => err && err.code === 'INVALID_ARGUMENT',
    );

    const bigConv = 'conv-read-55';
    writeTranscript(
      brainDir,
      bigConv,
      Array.from({ length: 55 }, (_, i) => ({
        step_index: i,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:00:00Z',
        content: `Paginated step ${i}`,
      })),
    );
    const page1 = await readTranscriptSteps({ conversation_id: bigConv, start_step: 0, end_step: 54 }, envOpts);
    assert.equal(page1.steps.length, 50);
    assert.equal(page1.truncated, true);
    assert.equal(page1.next_step, 50);
    const page2 = await readTranscriptSteps({ conversation_id: bigConv, start_step: page1.next_step, end_step: 54 }, envOpts);
    assert.equal(page2.steps.length, 5);

    const tlCheckpoints = await getTranscriptTimeline(
      { conversation_id: convId, kind: 'checkpoints' },
      envOpts,
    );
    assert.deepEqual(tlCheckpoints.entries.map(e => e.step_index), [3]);

    const tlFiles = await getTranscriptTimeline(
      { conversation_id: convId, kind: 'files' },
      envOpts,
    );
    assert.deepEqual(tlFiles.entries.map(e => e.step_index), [2]);
    assert.ok(tlFiles.entries[0].files.includes('src/core/paths.mjs'));

    const tlUser = await getTranscriptTimeline(
      { conversation_id: convId, kind: 'user' },
      envOpts,
    );
    assert.deepEqual(tlUser.entries.map(e => e.step_index), [4, 0]);

    const tlAll = await getTranscriptTimeline(
      { conversation_id: convId, kind: 'all', include_system: true },
      envOpts,
    );
    assert.equal(tlAll.entries.length, 5);

    const packed = fitPayloadToByteLimit(
      {
        ok: true,
        steps: readAround.steps.map(s => ({ ...s, content: bigCjk })),
      },
      MAX_RESPONSE_BYTES,
    );
    assert.ok(packed.bytes <= MAX_RESPONSE_BYTES);
    assert.equal(Buffer.byteLength(packed.text, 'utf8'), packed.bytes);
    assert.doesNotThrow(() => JSON.parse(packed.text));
  });

  it('propagates partial, timed_out, and skipped_large flags and isolates source filters in ctx_read and ctx_timeline', async (t) => {
    const { desktopRoot, cliRoot, envOpts: dualOpts } = makeDualSandbox(t, 'agy-ctx-sr-dual-');

    const sharedCid = 'shared-source-cid';
    writeTranscript(desktopRoot, sharedCid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>\nDesktop exclusive turn\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: 'Desktop response body' },
    ]);
    writeTranscript(cliRoot, sharedCid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T11:00:00Z', content: '<USER_REQUEST>\nCLI exclusive turn\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T11:01:00Z', content: 'CLI response body' },
    ]);

    const deskRead = await readTranscriptSteps({ conversation_id: sharedCid, source: 'desktop', start_step: 0, end_step: 1 }, dualOpts);
    assert.equal(deskRead.partial, false);
    assert.equal(deskRead.timed_out, false);
    assert.equal(deskRead.skipped_large, false);
    assert.ok(deskRead.steps[0].content.includes('Desktop exclusive turn'));

    const cliTimedOutRead = await readTranscriptSteps(
      { conversation_id: sharedCid, source: 'cli', start_step: 0, end_step: 1 },
      { ...dualOpts, deadlineAt: 0 },
    );
    assert.equal(cliTimedOutRead.partial, true);
    assert.equal(cliTimedOutRead.timed_out, true);
    assert.equal(cliTimedOutRead.skipped_large, false);
    assert.deepEqual(cliTimedOutRead.steps, []);

    const cliTimedOutTl = await getTranscriptTimeline(
      { conversation_id: sharedCid, source: 'cli', kind: 'user' },
      { ...dualOpts, deadlineAt: 0 },
    );
    assert.equal(cliTimedOutTl.partial, true);
    assert.equal(cliTimedOutTl.timed_out, true);
    assert.equal(cliTimedOutTl.skipped_large, false);
    assert.deepEqual(cliTimedOutTl.entries, []);

    const cliRead = await readTranscriptSteps({ conversation_id: sharedCid, source: 'cli', start_step: 0, end_step: 1 }, dualOpts);
    assert.equal(cliRead.partial, false);
    assert.ok(cliRead.steps[0].content.includes('CLI exclusive turn'));
    const cliTl = await getTranscriptTimeline({ conversation_id: sharedCid, source: 'cli', kind: 'user' }, dualOpts);
    assert.equal(cliTl.entries.length, 1);
    assert.ok(cliTl.entries[0].summary.includes('CLI exclusive turn'));

    const largeCid = 'conv-skipped-large';
    writeTranscript(desktopRoot, largeCid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T12:00:00Z', content: `<USER_REQUEST>\n${'L'.repeat(400)}\n</USER_REQUEST>` },
    ]);
    const readLarge = await readTranscriptSteps(
      { conversation_id: largeCid, source: 'desktop', start_step: 0, end_step: 0 },
      { ...dualOpts, maxColdBytes: 64 },
    );
    assert.equal(readLarge.partial, true);
    assert.equal(readLarge.timed_out, false);
    assert.equal(readLarge.skipped_large, true);
    assert.deepEqual(readLarge.steps, []);

    const tlLarge = await getTranscriptTimeline(
      { conversation_id: largeCid, source: 'desktop', kind: 'all' },
      { ...dualOpts, maxColdBytes: 64 },
    );
    assert.equal(tlLarge.partial, true);
    assert.equal(tlLarge.timed_out, false);
    assert.equal(tlLarge.skipped_large, true);
    assert.deepEqual(tlLarge.entries, []);

    const switchCid = 'conv-switch-stale-cli';
    writeTranscript(cliRoot, switchCid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T08:00:00Z', content: '<USER_REQUEST>\nStale CLI secret marker\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T08:01:00Z', content: 'Stale CLI planner answer' },
    ]);
    const seededCli = await readTranscriptSteps({ conversation_id: switchCid, source: 'all', start_step: 0, end_step: 1 }, dualOpts);
    assert.equal(seededCli.steps.length, 2);

    writeTranscript(desktopRoot, switchCid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-02T09:00:00Z', content: '<USER_REQUEST>\nNew Desktop turn payload ' + 'D'.repeat(200) + '\n</USER_REQUEST>' },
    ]);
    const staleTimeoutRead = await readTranscriptSteps({ conversation_id: switchCid, start_step: 0, end_step: 1 }, { ...dualOpts, deadlineAt: 0 });
    assert.equal(staleTimeoutRead.ok, false);
    assert.equal(staleTimeoutRead.partial, true);
    assert.equal(staleTimeoutRead.timed_out, true);
    assert.deepEqual(staleTimeoutRead.steps, []);

    const staleTimeoutTl = await getTranscriptTimeline({ conversation_id: switchCid, kind: 'all' }, { ...dualOpts, deadlineAt: 0 });
    assert.equal(staleTimeoutTl.ok, false);
    assert.equal(staleTimeoutTl.partial, true);
    assert.equal(staleTimeoutTl.timed_out, true);
    assert.deepEqual(staleTimeoutTl.entries, []);

    const staleTimeoutSearch = await searchTranscripts({ conversation_id: switchCid, query: 'Stale CLI' }, { ...dualOpts, deadlineAt: 0 });
    assert.equal(staleTimeoutSearch.ok, false);
    assert.equal(staleTimeoutSearch.reason, 'TIMED_OUT');
    assert.equal(staleTimeoutSearch.partial, true);
    assert.equal(staleTimeoutSearch.sessions_searched, 0);
    assert.deepEqual(staleTimeoutSearch.hits, []);

    const staleLargeRead = await readTranscriptSteps({ conversation_id: switchCid, start_step: 0, end_step: 1 }, { ...dualOpts, maxColdBytes: 64 });
    assert.equal(staleLargeRead.ok, false);
    assert.equal(staleLargeRead.skipped_large, true);
    assert.deepEqual(staleLargeRead.steps, []);

    const rewriteCid = 'conv-rewrite-grow-timeout';
    writeTranscript(desktopRoot, rewriteCid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-02T10:00:00Z', content: '<USER_REQUEST>\nOld prefix marker alpha\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-02T10:01:00Z', content: 'Old prefix answer alpha' },
    ]);
    const seededRewrite = await readTranscriptSteps({ conversation_id: rewriteCid, start_step: 0, end_step: 1 }, dualOpts);
    assert.equal(seededRewrite.steps.length, 2);

    writeTranscript(desktopRoot, rewriteCid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-02T11:00:00Z', content: `<USER_REQUEST>\nRewritten payload ${'R'.repeat(400)}\n</USER_REQUEST>` },
    ]);
    const rwTimeoutRead = await readTranscriptSteps({ conversation_id: rewriteCid, start_step: 0, end_step: 1 }, { ...dualOpts, deadlineAt: 0 });
    assert.equal(rwTimeoutRead.ok, false);
    assert.equal(rwTimeoutRead.partial, true);
    assert.equal(rwTimeoutRead.timed_out, true);
    assert.deepEqual(rwTimeoutRead.steps, []);

    const rwTimeoutTl = await getTranscriptTimeline({ conversation_id: rewriteCid, kind: 'all' }, { ...dualOpts, deadlineAt: 0 });
    assert.equal(rwTimeoutTl.ok, false);
    assert.equal(rwTimeoutTl.partial, true);
    assert.equal(rwTimeoutTl.timed_out, true);
    assert.deepEqual(rwTimeoutTl.entries, []);

    const rwTimeoutSearch = await searchTranscripts({ conversation_id: rewriteCid, query: 'Old prefix' }, { ...dualOpts, deadlineAt: 0 });
    assert.equal(rwTimeoutSearch.ok, false);
    assert.equal(rwTimeoutSearch.reason, 'TIMED_OUT');
    assert.equal(rwTimeoutSearch.partial, true);
    assert.equal(rwTimeoutSearch.sessions_searched, 0);
    assert.deepEqual(rwTimeoutSearch.hits, []);
  });

  it('enforces snapshot consistency across source=all reads when steps are pruned mid-read', (t) => {
    const { desktopRoot, cliRoot, envOpts: dualOpts } = makeDualSandbox(t, 'agy-ctx-r25-snap-');
    const snapCid = 'r25-snapshot-pair';
    writeTranscript(desktopRoot, snapCid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T09:00:00Z', content: 'Desktop snapshot turn 0' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T09:01:00Z', content: 'Desktop snapshot answer 1' },
    ]);
    writeTranscript(cliRoot, snapCid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'CLI snapshot turn 0' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: 'CLI snapshot answer 1' },
      { step_index: 2, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:02:00Z', content: 'CLI snapshot extra 2' },
    ]);
    const readRes = readTranscriptSteps({ conversation_id: snapCid, source: 'all', start_step: 0, end_step: 5 }, dualOpts);
    assert.equal(readRes.ok, true);
    assert.equal(readRes.total_steps, 2);
    assert.equal(readRes.max_step_index, 1);
    assert.ok(readRes.steps.every(s => s.content.includes('Desktop snapshot')));

    const origExec = DatabaseSync.prototype.exec;
    let trippedPruneReset = false;
    DatabaseSync.prototype.exec = function hookedExec(sql) {
      if (!trippedPruneReset && String(sql).trim() === 'BEGIN;') {
        trippedPruneReset = true;
        this.prepare('DELETE FROM steps WHERE conversation_id = ?').run(snapCid);
        this.prepare("UPDATE sessions SET indexed_steps = 0, max_step = -1, indexed_offset = 0, prefix_sha256 = '' WHERE conversation_id = ?").run(snapCid);
      }
      return origExec.call(this, sql);
    };
    try {
      const recoveredRead = readTranscriptSteps({ conversation_id: snapCid, source: 'all', start_step: 0, end_step: 5 }, dualOpts);
      assert.equal(trippedPruneReset, true);
      assert.equal(recoveredRead.ok, true);
      assert.equal(recoveredRead.total_steps, 2);
      assert.equal(recoveredRead.steps.length, 2);
    } finally {
      DatabaseSync.prototype.exec = origExec;
    }
  });
});

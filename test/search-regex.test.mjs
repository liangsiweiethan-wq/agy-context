import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { closeDbQuietly, openIndexDb } from '../src/index/db.mjs';
import { searchTranscripts } from '../src/search/fts.mjs';
import { getTranscriptTimeline, readTranscriptSteps } from '../src/search/read.mjs';
import { compileSafeRegex, resetRegexWorkerForTests, runRegexScanOffThread } from '../src/search/regex-guard.mjs';
import { makeDualSandbox, makeSandbox, writeTranscript } from './helpers/sandbox.mjs';

describe('regex preemption, source isolation & scan budget contracts', () => {
  it('rejects ReDoS patterns statically and preempts backtracking safely in Worker via injectable deadline_ms', async (t) => {
    const { brainDir, envOpts } = makeSandbox(t, 'agy-ctx-sr-', () => resetRegexWorkerForTests?.());
    const convId = 'conv-regex-redos';

    for (const bad of ['', 'a'.repeat(201), '(a+)+', '(a|a)+', '(?=foo)bar', '([a-z])\\1', 'foo\0bar']) {
      assert.throws(
        () => compileSafeRegex(bad),
        err => err && err.code === 'INVALID_REGEX',
        `Expected INVALID_REGEX for ${JSON.stringify(bad)}`,
      );
    }

    const validRe = compileSafeRegex('ERR_[A-Z]+');
    assert.equal(validRe.test('err_timeout'), true);

    const rows = Array.from({ length: 120 }, (_, i) => ({
      step_index: i,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T10:00:00Z',
      content: `${'x'.repeat(800)} REGEX_MARKER_${i}`,
    }));
    writeTranscript(brainDir, convId, rows);

    const normalRegex = await searchTranscripts(
      { conversation_id: convId, query: 'REGEX_MARKER_119', mode: 'regex', deadline_ms: 10_000 },
      envOpts,
    );
    assert.equal(normalRegex.mode, 'regex');
    assert.deepEqual(normalRegex.hits.map(h => h.step_index), [119]);

    const preempted = await searchTranscripts(
      { conversation_id: convId, query: 'REGEX_MARKER_\\d+', mode: 'regex', deadline_ms: 1 },
      envOpts,
    );
    assert.ok(preempted.ok === true || preempted.reason === 'TIMED_OUT');
    assert.equal(preempted.partial, true);

    const sparseRows = Array.from({ length: 35 }, (_, i) => ({
      id: 1000 + i,
      step_index: 500 + i,
      text: i === 30 ? 'SPARSE_NEEDLE_TARGET' : `filler row ${i}`,
    }));
    const directRes = runRegexScanOffThread(sparseRows, 'SPARSE_NEEDLE_TARGET', Date.now() + 10_000);
    assert.equal(directRes.timed_out, false);
    assert.deepEqual(directRes.matches.map(m => ({ id: m.id, step_index: m.step_index })), [{ id: 1030, step_index: 530 }]);

    resetRegexWorkerForTests();
    const coldPreempt = runRegexScanOffThread(sparseRows, 'SPARSE_NEEDLE_TARGET', Date.now() + 1);
    assert.equal(coldPreempt.timed_out, true);
  });

  it('enforces R3 source isolation in ctx_search (FTS + regex) and rejects empty character classes in compileSafeRegex', async (t) => {
    for (const badClass of ['[]', '[^]', '[^](a+)+$', '[](a+)+$']) {
      assert.throws(
        () => compileSafeRegex(badClass),
        err => err && err.code === 'INVALID_REGEX',
        `Expected INVALID_REGEX for ${badClass}`,
      );
    }

    const { desktopRoot, cliRoot, envOpts: dualOpts } = makeDualSandbox(t, 'agy-ctx-sr-r3-');
    const sharedCid = 'shared-search-r3';
    writeTranscript(desktopRoot, sharedCid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Desktop unique alpha_token' },
    ]);
    writeTranscript(cliRoot, sharedCid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T11:00:00Z', content: 'CLI unique beta_token' },
    ]);

    const deskFts = await searchTranscripts({ conversation_id: sharedCid, source: 'desktop', query: 'alpha_token', mode: 'fts' }, dualOpts);
    assert.equal(deskFts.hits.length, 1);

    const cliFts = await searchTranscripts({ conversation_id: sharedCid, source: 'cli', query: 'alpha_token', mode: 'fts' }, dualOpts);
    assert.equal(cliFts.hits.length, 0);
    const cliRegex = await searchTranscripts({ conversation_ids: [sharedCid], source: 'cli', query: 'alpha_token', mode: 'regex' }, dualOpts);
    assert.equal(cliRegex.hits.length, 0);
    const cliRegexHit = await searchTranscripts({ conversation_id: '*', source: 'cli', query: 'beta_token', mode: 'regex' }, dualOpts);
    assert.equal(cliRegexHit.hits.length, 1);
    assert.ok(cliRegexHit.hits[0].snippet.includes('beta_token'));
  });

  it('enforces R4 MAX_REGEX_SCAN_ROWS (2000) and MAX_REGEX_SCAN_CHARS (2000000) partial caps cleanly', async (t) => {
    const { brainDir, envOpts } = makeSandbox(t, 'agy-ctx-r4-regexcap-', () => resetRegexWorkerForTests?.());

    const cidRowsOk = 'conv-regex-2000';
    writeTranscript(
      brainDir,
      cidRowsOk,
      Array.from({ length: 2000 }, (_, i) => ({
        step_index: i,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:00:00Z',
        content: i === 1999 ? 'ROW_CAP_NEEDLE_OK' : `row ${i}`,
      })),
    );
    const res2000 = await searchTranscripts({ conversation_id: cidRowsOk, mode: 'regex', query: 'ROW_CAP_NEEDLE_OK', deadline_ms: 10_000 }, envOpts);
    assert.equal(res2000.partial, false);
    assert.equal(res2000.hits.length, 1);

    const cidRowsCap = 'conv-regex-2005';
    writeTranscript(
      brainDir,
      cidRowsCap,
      Array.from({ length: 2005 }, (_, i) => ({
        step_index: i,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:00:00Z',
        content: `row ${i} needle_${i}`,
      })),
    );
    const res2005 = await searchTranscripts({ conversation_id: cidRowsCap, mode: 'regex', query: 'needle_\\d+', deadline_ms: 10_000 }, envOpts);
    assert.equal(res2005.partial, true);

    const cidCharsCap = 'conv-regex-chars-cap';
    writeTranscript(
      brainDir,
      cidCharsCap,
      Array.from({ length: 135 }, (_, i) => ({
        step_index: i,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T11:00:00Z',
        content: `CHAR_NEEDLE_${i} ` + 'Z'.repeat(15_500),
      })),
    );
    const resCharsCap = await searchTranscripts({ conversation_id: cidCharsCap, mode: 'regex', query: 'CHAR_NEEDLE_\\d+', deadline_ms: 10_000 }, envOpts);
    assert.equal(resCharsCap.partial, true);

    const nulStepCid = 'conv-r5-nul-oversized';
    writeTranscript(brainDir, nulStepCid, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T12:00:00Z', content: 'TINY_NUL_ANCHOR' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T12:01:00Z', content: 'GIANT_ANCHOR' },
    ]);
    await searchTranscripts({ conversation_id: nulStepCid, query: 'TINY_NUL_ANCHOR', mode: 'fts' }, envOpts);

    const { db } = openIndexDb(envOpts);
    try {
      const tinyNulText = `TINY_NUL_ANCHOR \0${'N'.repeat(500)}`;
      db.prepare('UPDATE steps SET raw_text = ?, fts_text = ? WHERE conversation_id = ? AND step_index = 0').run(tinyNulText, tinyNulText, nulStepCid);
      const r0Id = db.prepare('SELECT id FROM steps WHERE conversation_id = ? AND step_index = 0').get(nulStepCid).id;
      db.prepare('DELETE FROM steps_fts WHERE rowid = ?').run(r0Id);
      db.prepare('INSERT INTO steps_fts(rowid, raw_text, cjk_bigrams) VALUES (?, ?, ?)').run(r0Id, 'TINY_NUL_ANCHOR', '');

      const giantFirstText = `GIANT_NEEDLE \0${'G'.repeat(2_200_000)}`;
      db.prepare('UPDATE steps SET raw_text = ?, fts_text = NULL WHERE conversation_id = ? AND step_index = 1').run(giantFirstText, nulStepCid);
    } finally {
      closeDbQuietly(db);
    }

    const giantRegexRes = await searchTranscripts({ conversation_id: nulStepCid, mode: 'regex', query: 'GIANT_NEEDLE', deadline_ms: 10_000 }, envOpts);
    assert.equal(giantRegexRes.partial, true);
    assert.equal(giantRegexRes.hits.length, 0);

    const tinyNulFts = await searchTranscripts({ conversation_id: nulStepCid, mode: 'fts', query: 'TINY_NUL_ANCHOR' }, envOpts);
    assert.equal(tinyNulFts.hits.length, 1);
    assert.equal(tinyNulFts.hits[0].chars, 517);

    for (const badPat of ['((a|a))*$', '(?:(?:a|a))*$', '((a|b)?)+$']) {
      assert.throws(() => compileSafeRegex(badPat), (err) => err?.code === 'INVALID_REGEX');
    }
    const nulTimelineCid = 'conv-r13-nul-chars';
    writeTranscript(brainDir, nulTimelineCid, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T13:00:00Z', content: 'ab\0cd' },
    ]);
    const readNul = readTranscriptSteps({ conversation_id: nulTimelineCid, start_step: 0, end_step: 0, clean_user: false }, envOpts);
    const tlNul = getTranscriptTimeline({ conversation_id: nulTimelineCid, limit: 5 }, envOpts);
    assert.equal(readNul.steps[0].chars, 5);
    assert.equal(tlNul.entries[0].chars, 5);
  });
});

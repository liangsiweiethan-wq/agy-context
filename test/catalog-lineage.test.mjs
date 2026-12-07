import assert from 'node:assert/strict';
import { appendFileSync, closeSync, openSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { parseJsonlBuffer } from '../src/core/jsonl.mjs';
import { probeHeadTailMeta } from '../src/core/probe.mjs';
import {
  listSessions,
  lookupForkParentFromCatalog,
  refreshSessionCatalog,
} from '../src/index/catalog.mjs';
import { closeDbQuietly, openIndexDb, openIndexDbReadOnly } from '../src/index/db.mjs';
import { syncConversationSteps } from '../src/index/sync.mjs';
import { makeDualSandbox, writeTranscriptFile } from './helpers/sandbox.mjs';

describe('catalog fork lineage, head/tail probe & multi-batch workspace metadata', () => {
  it('resolves fork lineage via read-only index.sqlite catalog lookup (<4 hops)', (t) => {
    const { desktopRoot, envOpts, brainRoots } = makeDualSandbox(t, 'agy-ctx-fork-');
    writeTranscriptFile(desktopRoot, 'parent-fork', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Origin prompt' },
      { step_index: 49, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:05:00Z', content: 'Last parent turn' },
    ]);
    writeTranscriptFile(desktopRoot, 'child-fork', 'transcript_full.jsonl', [
      { step_index: 50, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:05:05Z', content: 'Forked prompt' },
    ]);

    const { db } = openIndexDb(envOpts);
    try {
      refreshSessionCatalog(db, envOpts);
    } finally {
      closeDbQuietly(db);
    }

    const openedRo = openIndexDbReadOnly(envOpts);
    assert.ok(openedRo);
    try {
      const ancestors = lookupForkParentFromCatalog(
        openedRo.db,
        'child-fork',
        50,
        Date.parse('2026-12-01T10:05:05Z'),
        brainRoots,
      );
      assert.ok(Array.isArray(ancestors));
      assert.equal(ancestors.length, 1);
      assert.equal(ancestors[0].cid, 'parent-fork');
      assert.equal(ancestors[0].min_step, 0);
      assert.equal(ancestors[0].max_step, 49);
    } finally {
      closeDbQuietly(openedRo.db);
    }
  });

  it('rejects disjoint workspaces and future boundary step epochs in heuristic lookupForkParentFromCatalog', (t) => {
    const { desktopRoot, envOpts, brainRoots } = makeDualSandbox(t, 'agy-ctx-r8-fork-');
    writeTranscriptFile(desktopRoot, 'p-other-ws', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', metadata: { workspace: '/work/repo-b' }, content: 'Other repo' },
      { step_index: 49, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:04:00Z', content: 'End other' },
    ]);
    writeTranscriptFile(desktopRoot, 'p-future-step', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', metadata: { workspace: '/work/repo-a' }, content: 'Started early' },
      { step_index: 49, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T12:00:00Z', content: 'Too late' },
    ]);
    writeTranscriptFile(desktopRoot, 'p-valid-ws', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', metadata: { workspace: '/work/repo-a' }, content: 'Right repo' },
      { step_index: 49, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:04:30Z', content: 'Valid boundary' },
    ]);
    writeTranscriptFile(desktopRoot, 'child-ws', 'transcript_full.jsonl', [
      { step_index: 50, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:05:00Z', metadata: { workspace: '/work/repo-a' }, content: 'Branched turn' },
    ]);

    const { db } = openIndexDb(envOpts);
    try {
      refreshSessionCatalog(db, envOpts);
      for (const id of ['p-other-ws', 'p-future-step', 'p-valid-ws', 'child-ws']) syncConversationSteps(db, id, envOpts);
      const matched = lookupForkParentFromCatalog(db, 'child-ws', 50, Date.parse('2026-12-01T10:05:00Z'), brainRoots, { childWorkspaces: ['/work/repo-a'] });
      assert.equal(matched?.length, 1);
      assert.equal(matched[0].cid, 'p-valid-ws');
      assert.equal(lookupForkParentFromCatalog(db, 'child-ws', 50, Date.parse('2026-12-01T10:05:00Z'), brainRoots, { childWorkspaces: ['/work/repo-c'] }), null);
    } finally { closeDbQuietly(db); }
  });

  it('rejects missing max_step and multi-hop backward epoch violations in heuristic lookupForkParentFromCatalog', (t) => {
    const { desktopRoot, envOpts, brainRoots } = makeDualSandbox(t, 'agy-ctx-r8-hops-');
    const row = (step, at, ws) => ({
      step_index: step, source: ws ? 'USER' : 'MODEL', type: ws ? 'USER_INPUT' : 'PLANNER_RESPONSE',
      created_at: at, ...(ws ? { metadata: { workspace: ws } } : {}), content: `step ${step}`,
    });
    const childEpoch = Date.parse('2026-12-01T10:05:05Z');
    writeTranscriptFile(desktopRoot, 'child-hops', 'transcript_full.jsonl', [row(50, '2026-12-01T10:05:05Z', '/work/repo-a')]);
    writeTranscriptFile(desktopRoot, 'p-missing-max', 'transcript_full.jsonl', [row(0, '2026-12-01T10:00:00Z', '/work/repo-a'), row(30, '2026-12-01T10:03:00Z')]);

    const lookup = (childWorkspaces) => {
      const { db } = openIndexDb(envOpts);
      try {
        refreshSessionCatalog(db, envOpts);
        return lookupForkParentFromCatalog(db, 'child-hops', 50, childEpoch, brainRoots, { childWorkspaces });
      } finally { closeDbQuietly(db); }
    };
    assert.equal(lookup(['/work/repo-a']), null);

    writeTranscriptFile(desktopRoot, 'p-mid', 'transcript_full.jsonl', [row(20, '2026-12-01T10:01:00Z', '/work/repo-a'), row(49, '2026-12-01T10:05:00Z')]);
    writeTranscriptFile(desktopRoot, 'gp-future', 'transcript_full.jsonl', [row(0, '2026-12-01T10:20:00Z', '/work/repo-a'), row(19, '2026-12-01T10:21:00Z')]);
    writeTranscriptFile(desktopRoot, 'gp-good', 'transcript_full.jsonl', [row(0, '2026-12-01T09:50:00Z', '/work/repo-a'), row(19, '2026-12-01T10:00:30Z')]);

    const chain = lookup(['/work/repo-a']);
    assert.deepEqual(chain?.map((a) => a.cid), ['gp-good', 'p-mid']);
    assert.deepEqual(chain.map((a) => [a.min_step, a.max_step]), [[0, 19], [20, 49]]);
    assert.equal(chain.some((a) => a.cid === 'p-missing-max' || a.cid === 'gp-future'), false);
  });

  it('preserves middle-batch workspaces, updated_at across trailing blank lines, and handles >1 MiB tail probes & short reads', (t) => {
    const { desktopRoot, dataDir, envOpts } = makeDualSandbox(t, 'agy-ctx-r14-batch-');
    const midCid = 'multi-batch-mid-ws';
    const midPath = writeTranscriptFile(desktopRoot, midCid, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: `Head pad ${'H'.repeat(70_000)}` },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', metadata: { workspace: '/work/middle-batch-ws' }, content: 'Middle batch declares workspace' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:02:00Z', content: `Tail pad ${'T'.repeat(20_000)}` },
    ]);
    const { db } = openIndexDb(envOpts);
    try {
      const resMid = syncConversationSteps(db, midCid, { ...envOpts, batchSize: 1 });
      assert.equal(resMid.rebuilt, true);
      assert.equal(resMid.total_steps, 3);
      const wsRow = JSON.parse(db.prepare('SELECT workspaces_json FROM sessions WHERE conversation_id = ?').get(midCid).workspaces_json);
      assert.ok(wsRow.includes('/work/middle-batch-ws'));
    } finally {
      closeDbQuietly(db);
    }
    assert.equal(listSessions({ workspace: '/work/middle-batch-ws' }, envOpts).sessions.some((s) => s.conversation_id === midCid), true);
    appendFileSync(
      midPath,
      `${JSON.stringify({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:03:00Z', content: 'Appended record without workspace' })}\n`,
      'utf8',
    );
    assert.equal(listSessions({ workspace: '/work/middle-batch-ws' }, envOpts).sessions.some((s) => s.conversation_id === midCid), true);

    const blankCid = 'blank-tail-updated-at';
    const blankPath = writeTranscriptFile(desktopRoot, blankCid, 'transcript_full.jsonl', [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '2026-12-01T10:00:00Z', content: 'Subagent start' },
    ]);
    const { db: db2 } = openIndexDb(envOpts);
    try {
      syncConversationSteps(db2, blankCid, { ...envOpts, batchSize: 1 });
      appendFileSync(
        blankPath,
        `${JSON.stringify({ step_index: 1, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:05:00Z', content: '<USER_REQUEST>\nPromoted\n</USER_REQUEST>' })}\n`,
        'utf8',
      );
      syncConversationSteps(db2, blankCid, { ...envOpts, batchSize: 1 });
      appendFileSync(blankPath, '\n'.repeat(20_000), 'utf8');
      const futureSec = Math.floor(Date.parse('2026-12-05T00:00:00Z') / 1000);
      utimesSync(blankPath, futureSec, futureSec);
    } finally {
      closeDbQuietly(db2);
    }
    assert.equal(listSessions({}, envOpts).sessions.find((s) => s.conversation_id === blankCid)?.updated_at, '2026-12-01T10:05:00Z');
    const { db: db3 } = openIndexDb(envOpts);
    try {
      syncConversationSteps(db3, blankCid, { ...envOpts, batchSize: 1 });
      const row = db3.prepare('SELECT updated_at, is_subagent FROM sessions WHERE conversation_id = ?').get(blankCid);
      assert.equal(row.is_subagent, 0);
      assert.equal(row.updated_at, '2026-12-01T10:05:00Z');
    } finally {
      closeDbQuietly(db3);
    }
    assert.equal(listSessions({}, envOpts).sessions.find((s) => s.conversation_id === blankCid)?.updated_at, '2026-12-01T10:05:00Z');

    const longTailCid = 'long-tail-no-head-regress';
    const longTailPath = writeTranscriptFile(desktopRoot, longTailCid, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Early turn 0' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: 'Early turn 1' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:02:00Z', content: 'Early turn 2' },
      { step_index: 500, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T11:00:00Z', content: `Huge final line ${'Z'.repeat(80_000)}` },
    ]);
    const t11 = Math.floor(Date.parse('2026-12-01T11:00:00Z') / 1000);
    utimesSync(longTailPath, t11, t11);
    const freshListed = listSessions({}, envOpts).sessions.find((s) => s.conversation_id === longTailCid);
    assert.equal(freshListed?.updated_at, '2026-12-01T11:00:00Z');
    assert.equal(freshListed?.approx_steps, 501);

    const { db: dbLong } = openIndexDb(envOpts);
    try { syncConversationSteps(dbLong, longTailCid, envOpts); } finally { closeDbQuietly(dbLong); }
    appendFileSync(longTailPath, '\n'.repeat(20_000), 'utf8');
    const tDec05 = Math.floor(Date.parse('2026-12-05T00:00:00Z') / 1000);
    utimesSync(longTailPath, tDec05, tDec05);
    const blankLongListed = listSessions({}, envOpts).sessions.find((s) => s.conversation_id === longTailCid);
    assert.equal(blankLongListed?.updated_at, '2026-12-01T11:00:00Z');
    assert.equal(blankLongListed?.approx_steps, 501);

    appendFileSync(
      longTailPath,
      `${JSON.stringify({ step_index: 501, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-02T12:00:00Z', content: `Huge appended ${'W'.repeat(25_000)}` })}\n`,
      'utf8',
    );
    const t12 = Math.floor(Date.parse('2026-12-02T12:00:00Z') / 1000);
    utimesSync(longTailPath, t12, t12);
    const appendedLongListed = listSessions({}, envOpts).sessions.find((s) => s.conversation_id === longTailCid);
    assert.equal(appendedLongListed?.updated_at, '2026-12-02T12:00:00Z');
    assert.equal(appendedLongListed?.approx_steps, 502);

    const tail20kCid = 'tail-66k-head-20k-tail';
    const tail20kPath = writeTranscriptFile(desktopRoot, tail20kCid, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: `Head ${'H'.repeat(66 * 1024)}` },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:30:00Z', content: `Tail ${'T'.repeat(20 * 1024)}` },
    ]);
    const tTail20k = Math.floor(Date.parse('2026-12-01T10:35:00Z') / 1000);
    utimesSync(tail20kPath, tTail20k, tTail20k);
    const tail20kListed = listSessions({}, envOpts).sessions.find((s) => s.conversation_id === tail20kCid);
    assert.ok(tail20kListed);
    assert.equal(tail20kListed.approx_steps, 2);
    assert.equal(tail20kListed.updated_at, '2026-12-01T10:30:00Z');

    const blankOverflowCid = 'tail-blank-overflow-gt16k';
    const blankOverflowPath = writeTranscriptFile(desktopRoot, blankOverflowCid, 'transcript_full.jsonl', [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T08:00:00Z', content: `Chunk0 ${'A'.repeat(25 * 1024)}` },
      { step_index: 1, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T09:00:00Z', content: `Chunk1 ${'B'.repeat(25 * 1024)}` },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:45:00Z', content: `Chunk2 ${'C'.repeat(25 * 1024)}` },
    ]);
    appendFileSync(blankOverflowPath, '\n'.repeat(20_000), 'utf8');
    const tFutureOverflow = Math.floor(Date.parse('2026-12-06T00:00:00Z') / 1000);
    utimesSync(blankOverflowPath, tFutureOverflow, tFutureOverflow);
    const blankOverflowListed = listSessions({}, envOpts).sessions.find((s) => s.conversation_id === blankOverflowCid);
    assert.ok(blankOverflowListed);
    assert.equal(blankOverflowListed.approx_steps, 3);
    assert.equal(blankOverflowListed.updated_at, '2026-12-01T10:45:00Z');

    const bigTailCid = 'tail-over-1mib-with-marker';
    const bigPadding = 'P'.repeat(16 * 1024);
    const bigSteps = [];
    for (let i = 0; i < 72; i += 1) {
      bigSteps.push({ step_index: i, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T12:00:00Z', content: `Pad ${i} ${bigPadding}` });
    }
    bigSteps.push({ step_index: 900, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-03T15:00:00Z', content: 'short real final step' });
    for (let m = 0; m < 10; m += 1) {
      bigSteps.push({ marker: 'eof', seq: m, pad: 'M'.repeat(4096) });
    }
    const bigTailPath = writeTranscriptFile(desktopRoot, bigTailCid, 'transcript_full.jsonl', bigSteps);
    const tFutureBig = Math.floor(Date.parse('2026-12-08T00:00:00Z') / 1000);
    utimesSync(bigTailPath, tFutureBig, tFutureBig);
    const bigTailListed = listSessions({}, envOpts).sessions.find((s) => s.conversation_id === bigTailCid);
    assert.ok(bigTailListed);
    assert.equal(bigTailListed.approx_steps, 901);
    assert.equal(bigTailListed.updated_at, '2026-12-03T15:00:00Z');

    const shortPath = join(dataDir, 'short-probe.jsonl');
    writeFileSync(shortPath, '{"step_index":0,"type":"USER_INPUT","content":"hi"}\n', 'utf8');
    const shortFd = openSync(shortPath, 'r');
    try {
      const probeRes = probeHeadTailMeta(shortFd, 500, 0n, Infinity, parseJsonlBuffer);
      assert.equal(probeRes.short_read, true);
      assert.equal(probeRes.partial, true);
    } finally {
      closeSync(shortFd);
    }
  });
});

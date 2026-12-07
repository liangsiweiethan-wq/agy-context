import assert from 'node:assert/strict';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { refreshSessionCatalog } from '../src/index/catalog.mjs';
import { closeDbQuietly, openIndexDb } from '../src/index/db.mjs';
import { runGuardHook } from '../src/guard/cli.mjs';
import { buildLeanRehydration, resolveForkAncestors } from '../src/guard/rehydrate.mjs';
import { createNotifySpy } from './helpers/guard-fixtures.mjs';
import { makeTempDir, writeJsonl } from './helpers/sandbox.mjs';

describe('guard heuristic fork lineage stitching contracts', () => {
  it('6. Fork lineage stitching recovers parent origin via index.sqlite and directory-scan fallback', (t) => {
    const tmp = makeTempDir(t, 'agy-ctx-guard-');
    const brainDir = join(tmp, 'brain');
    const parentPath = join(brainDir, 'parent-cid', '.system_generated', 'logs', 'transcript_full.jsonl');
    const childPath = join(brainDir, 'child-cid', '.system_generated', 'logs', 'transcript.jsonl');
    const dataDir = join(tmp, 'plugin_data');
    const spy = createNotifySpy();

    writeJsonl(parentPath, [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-12-05T06:00:00Z', content: '<USER_REQUEST>\nParent origin goal\n</USER_REQUEST>' },
      { step_index: 49, type: 'PLANNER_RESPONSE', created_at: '2026-12-05T06:10:00Z', input_tokens: 1000 },
    ]);
    writeJsonl(childPath, [
      { step_index: 50, type: 'USER_INPUT', created_at: '2026-12-05T06:10:05Z', content: '<USER_REQUEST>\nChild follow-up\n</USER_REQUEST>' },
      { step_index: 51, type: 'CHECKPOINT', created_at: '2026-12-05T06:11:00Z', content: 'cp' },
    ]);

    const { db } = openIndexDb({ brainDir, dataDir });
    try {
      refreshSessionCatalog(db, { brainDir, dataDir });
    } finally {
      closeDbQuietly(db);
    }

    const outCatalog = runGuardHook(
      JSON.stringify({ conversationId: 'child-cid', transcriptPath: childPath }),
      { ...process.env, AGY_CONTEXT_BRAIN_DIR: brainDir, AGY_CONTEXT_DATA_DIR: dataDir, AGY_CONTEXT_NO_NOTIFY: '1' },
      spy.deps,
    );
    assert.equal(outCatalog.injectSteps.length, 1);
    const msgCatalog = outCatalog.injectSteps[0].systemMessage.systemMessage;
    assert.ok(msgCatalog.includes('Parent origin goal'));
    assert.ok(msgCatalog.includes('Child follow-up'));

    const coldDataDir = join(tmp, 'cold_data');
    const outFallback = runGuardHook(
      JSON.stringify({ conversationId: 'child-cid', transcriptPath: childPath }),
      { ...process.env, AGY_CONTEXT_BRAIN_DIR: brainDir, AGY_CONTEXT_DATA_DIR: coldDataDir, AGY_CONTEXT_NO_NOTIFY: '1' },
      spy.deps,
    );
    assert.equal(outFallback.injectSteps.length, 1);
    assert.ok(outFallback.injectSteps[0].systemMessage.systemMessage.includes('Parent origin goal'));
  });

  it('verifies fd step-epoch and workspace affinity for heuristic fork candidates and labels Section 1 ancestor turns', (t) => {
    const tmp = makeTempDir(t, 'agy-ctx-r8-rehyd-');
    const brainDir = join(tmp, 'brain');
    const dataDir = join(tmp, 'data');
    const envOpts = { env: {}, brainDir, dataDir, deadlineAt: Date.now() + 5000 };
    const putConv = (cid, rows) => {
      const p = join(brainDir, cid, '.system_generated', 'logs', 'transcript_full.jsonl');
      writeJsonl(p, rows);
      return p;
    };

    const badWsPath = putConv('p-disjoint-ws', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', metadata: { workspace: '/work/proj-other' }, content: 'Wrong project' },
      { step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:04:00Z', content: 'Done' },
    ]);
    const badEpochPath = putConv('p-future-epoch', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', metadata: { workspace: '/work/proj-main' }, content: 'Same project' },
      { step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:15:00Z', content: 'After child forked' },
    ]);
    const missingStepPath = putConv('p-missing-step', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', metadata: { workspace: '/work/proj-main' }, content: 'Too short' },
    ]);
    const childPath = putConv('child-r8-fork', [
      { step_index: 10, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:05:00Z', metadata: { workspace: '/work/proj-main' }, content: 'Continue branch task' },
      { step_index: 11, source: 'USER', type: 'CHECKPOINT', created_at: '2026-12-01T10:06:00Z', content: 'Compacted' },
    ]);

    for (const [cid, p] of [['p-disjoint-ws', badWsPath], ['p-future-epoch', badEpochPath], ['p-missing-step', missingStepPath]]) {
      assert.deepEqual(resolveForkAncestors(childPath, [{ cid, path: p, min_step: 0, max_step: 9 }], envOpts), []);
    }
    const validParentPath = putConv('p-valid-fork', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', metadata: { workspace: '/work/proj-main' }, content: 'Valid ancestor prompt' },
      { step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:04:50Z', content: 'Valid pre-branch end' },
    ]);
    const valid = resolveForkAncestors(childPath, [{ cid: 'p-disjoint-ws', path: badWsPath, min_step: 0, max_step: 9 }], envOpts);
    assert.deepEqual(valid.map((a) => a.cid), ['p-valid-fork']);
    const validCached = resolveForkAncestors(childPath, [{ cid: 'p-valid-fork', path: validParentPath, min_step: 0, max_step: 9 }], envOpts);
    assert.deepEqual(validCached.map((a) => a.cid), ['p-valid-fork']);
    const rehyd = buildLeanRehydration(childPath, 11, valid, envOpts);
    assert.ok(rehyd.message.includes('heuristic pre-branch'));
    assert.ok(rehyd.message.includes('Valid ancestor prompt'));

    const nonForkPath = putConv('non-fork-r8', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Normal session turn' },
      { step_index: 1, source: 'USER', type: 'CHECKPOINT', created_at: '2026-12-01T10:01:00Z', content: 'Compacted' },
    ]);
    assert.equal(buildLeanRehydration(nonForkPath, 1, [], envOpts).message.includes('heuristic pre-branch'), false);

    const childNonAdj = putConv('child-nonadj-r9', [
      { step_index: 40, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:10:00Z', metadata: { workspace: '/work/proj-main' }, content: 'Non-adjacent check' },
    ]);
    assert.deepEqual(resolveForkAncestors(childNonAdj, [{ cid: 'p-valid-fork', path: validParentPath, min_step: 0, max_step: 9 }], envOpts), []);
    putConv('gp-good-r9', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T09:50:00Z', metadata: { workspace: '/work/proj-a' }, content: 'Grandparent ok' },
      { step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T09:59:00Z', content: 'GP end' },
    ]);
    const gpOther = putConv('gp-other-r9', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T09:50:00Z', metadata: { workspace: '/work/proj-b' }, content: 'Wrong GP workspace' },
      { step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T09:59:30Z', content: 'GP other' },
    ]);
    const gpFuture = putConv('gp-future-r9', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T09:50:00Z', metadata: { workspace: '/work/proj-a' }, content: 'GP early start' },
      { step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:30:00Z', content: 'GP step after child fork' },
    ]);
    const midUndated = putConv('mid-undated-r9', [
      { step_index: 10, source: 'USER', type: 'USER_INPUT', metadata: { workspace: '/work/proj-a' }, content: 'Mid undated start' },
      { step_index: 19, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:04:00Z', content: 'Mid end' },
    ]);
    const childNoWs = putConv('child-nows-r9', [
      { step_index: 20, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:05:00Z', content: 'Child without workspace' },
    ]);
    assert.deepEqual(
      resolveForkAncestors(childNoWs, [
        { cid: 'gp-other-r9', path: gpOther, min_step: 0, max_step: 9 },
        { cid: 'mid-undated-r9', path: midUndated, min_step: 10, max_step: 19 },
      ], envOpts).map((a) => a.cid),
      ['gp-good-r9', 'mid-undated-r9'],
    );
    assert.deepEqual(
      resolveForkAncestors(childNoWs, [
        { cid: 'gp-future-r9', path: gpFuture, min_step: 0, max_step: 9 },
        { cid: 'mid-undated-r9', path: midUndated, min_step: 10, max_step: 19 },
      ], envOpts).map((a) => a.cid),
      ['gp-good-r9', 'mid-undated-r9'],
    );
    const badMinRes = resolveForkAncestors(childPath, [{ cid: 'p-valid-fork', path: validParentPath, min_step: 5, max_step: 9 }], envOpts);
    assert.equal(badMinRes[0]?.min_step, 0);
  });
});

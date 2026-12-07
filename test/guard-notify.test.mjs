import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { runGuardHook } from '../src/guard/cli.mjs';
import {
  COMPACTION_NEW_SESSION_THRESHOLD,
  WATERMARK_TIERS,
  sendDesktopNotice,
} from '../src/guard/notify.mjs';
import {
  assertNoMetadata,
  createNotifySpy,
  readPersistedGuardState,
} from './helpers/guard-fixtures.mjs';
import { appendJsonl, makeTempDir, writeJsonl } from './helpers/sandbox.mjs';

describe('guard watermark notices, multi-compaction alerts & legacy state migration', () => {
  it('3. Watermark alerts fire once per tier (150k/280k/400k), inject once at >=150k before compaction, and reset on CHECKPOINT', (t) => {
    assert.deepEqual(WATERMARK_TIERS.map(tier => tier.threshold), [150_000, 280_000, 400_000]);
    const tmp = makeTempDir(t, 'agy-ctx-guard-');
    const brainDir = join(tmp, 'brain');
    const tpath = join(brainDir, 'cid-3', '.system_generated', 'logs', 'transcript.jsonl');
    const dataDir = join(tmp, 'plugin_data');
    const env = {
      ...process.env,
      AGY_CONTEXT_BRAIN_DIR: brainDir,
      AGY_CONTEXT_DATA_DIR: dataDir,
      AGY_CONTEXT_NO_NOTIFY: '1',
    };
    const spy = createNotifySpy();
    const payload = JSON.stringify({ conversationId: 'cid-3', transcriptPath: tpath });

    writeJsonl(tpath, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nstart\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 4000, cache_read_tokens: 145000 },
    ]);
    assert.deepEqual(runGuardHook(payload, env, spy.deps), {});
    assert.equal(spy.notices.length, 0);

    appendJsonl(tpath, [{ step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 150000 }]);
    const first150k = runGuardHook(payload, env, spy.deps);
    assert.equal(first150k.injectSteps?.length, 1);
    assertNoMetadata(first150k);
    assert.ok(first150k.injectSteps[0].systemMessage.systemMessage.includes('150k+'));
    assert.ok(first150k.injectSteps[0].systemMessage.systemMessage.includes('仅当当前任务允许写入时落盘'));
    assert.ok(first150k.injectSteps[0].systemMessage.systemMessage.includes('/compact'));
    assert.equal(spy.notices.length, 1);
    assert.ok(spy.notices[0].subtitle.includes('155k'));

    appendJsonl(tpath, [{ step_index: 3, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 195000 }]);
    assert.deepEqual(runGuardHook(payload, env, spy.deps), {});
    assert.equal(spy.notices.length, 1);

    appendJsonl(tpath, [{ step_index: 4, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 280000 }]);
    assert.deepEqual(runGuardHook(payload, env, spy.deps), {});
    assert.equal(spy.notices.length, 2);
    assert.ok(spy.notices[1].subtitle.includes('285k'));

    appendJsonl(tpath, [{ step_index: 5, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 400000 }]);
    assert.deepEqual(runGuardHook(payload, env, spy.deps), {});
    assert.equal(spy.notices.length, 3);
    assert.ok(spy.notices[2].subtitle.includes('405k'));

    appendJsonl(tpath, [{ step_index: 6, type: 'CHECKPOINT', input_tokens: 495000, content: 'cp' }]);
    const rehyd = runGuardHook(payload, env, spy.deps);
    assert.equal(rehyd.injectSteps.length, 1);
    assertNoMetadata(rehyd);
    assert.equal(spy.notices.length, 4);
    assert.equal(readPersistedGuardState(dataDir, 'cid-3').warned_tier, 0);

    appendJsonl(tpath, [{ step_index: 7, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 150000 }]);
    assert.deepEqual(runGuardHook(payload, env, spy.deps), {});
    assert.equal(spy.notices.length, 5);
    assert.ok(spy.notices[4].subtitle.includes('155k'));

    // Truncate/rewrite transcript after CHECKPOINT (no CHECKPOINT in rewritten file):
    // lifetime latch must still prevent repeating the 150k stop prompt, while desktop notices still work.
    writeFileSync(tpath, '', 'utf8');
    assert.deepEqual(runGuardHook(payload, env, spy.deps), {});
    writeJsonl(tpath, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\npost-cp wipe\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 160000 },
    ]);
    assert.deepEqual(runGuardHook(payload, env, spy.deps), {});
    assert.equal(spy.notices.length, 6);
    assert.ok(spy.notices[5].subtitle.includes('165k'));

    const tDirect = join(brainDir, 'cid-direct280k', '.system_generated', 'logs', 'transcript.jsonl');
    const payloadDirect = JSON.stringify({ conversationId: 'cid-direct280k', transcriptPath: tDirect });
    writeJsonl(tDirect, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\njump direct\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 280000 },
    ]);
    const directOut = runGuardHook(payloadDirect, env, spy.deps);
    assert.equal(directOut.injectSteps?.length, 1);
    assertNoMetadata(directOut);
    appendJsonl(tDirect, [{ step_index: 2, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 400000 }]);
    assert.deepEqual(runGuardHook(payloadDirect, env, spy.deps), {});

    // Rewrite prefix while still uncompacted preserves warned_tier so 150k prompt never repeats,
    // even across an intermediate empty (0-byte) or USER_INPUT-only rewrite with active_tokens=0.
    writeFileSync(tDirect, '', 'utf8');
    assert.deepEqual(runGuardHook(payloadDirect, env, spy.deps), {});
    writeJsonl(tDirect, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nrewritten start\n</USER_REQUEST>' },
    ]);
    assert.deepEqual(runGuardHook(payloadDirect, env, spy.deps), {});
    appendJsonl(tDirect, [
      { step_index: 1, type: 'PLANNER_RESPONSE', input_tokens: 5000, cache_read_tokens: 160000 },
    ]);
    assert.deepEqual(runGuardHook(payloadDirect, env, spy.deps), {});

    // Upgrade continuity: existing [AGY-AUTO-COMPACT REHYDRATE marker marks checkpoint handled.
    const tAc = join(brainDir, 'cid-ac-marked', '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(tAc, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nac task\n</USER_REQUEST>' },
      { step_index: 1, type: 'CHECKPOINT', content: 'cp' },
      { step_index: 2, type: 'SYSTEM_MESSAGE', content: '[AGY-AUTO-COMPACT REHYDRATE v2 | checkpoint=1 | compactions=1]' },
    ]);
    assert.deepEqual(runGuardHook(JSON.stringify({ conversationId: 'cid-ac-marked', transcriptPath: tAc }), env, spy.deps), {});
  });

  it('4. Multi-compaction >=2 triggers alert, slimming, and one-time legacy state JSON migration', (t) => {
    assert.equal(COMPACTION_NEW_SESSION_THRESHOLD, 2);
    const tmp = makeTempDir(t, 'agy-ctx-guard-');
    const brainDir = join(tmp, 'brain');
    const tpath = join(brainDir, 'cid-multi', '.system_generated', 'logs', 'transcript.jsonl');
    const dataDir = join(tmp, 'plugin_data');
    const env = {
      ...process.env,
      AGY_CONTEXT_BRAIN_DIR: brainDir,
      AGY_CONTEXT_DATA_DIR: dataDir,
      AGY_CONTEXT_NO_NOTIFY: '1',
    };
    const spy = createNotifySpy();
    const payload = JSON.stringify({ conversationId: 'cid-multi', transcriptPath: tpath });

    const rows = [];
    let step = 0;
    for (let i = 1; i <= 10; i += 1) {
      rows.push({
        step_index: step++,
        type: 'USER_INPUT',
        content: `<USER_REQUEST>\nEarly request #${i}: ${i === 1 ? 'origin anchor spec' : `mid check ${i}`}\n</USER_REQUEST>`,
      });
    }
    rows.push({
      step_index: step++,
      type: 'PLANNER_RESPONSE',
      input_tokens: 1200,
      cache_read_tokens: 45000,
      tool_calls: [
        {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'agy-fast_fast',
            ToolName: 'apply_edits',
            Arguments: JSON.stringify({ cwd: '/srv/projects/app', edits: [{ path: 'src/lazy_edited.mjs' }] }),
          },
        },
      ],
    });
    rows.push({ step_index: step++, type: 'CHECKPOINT', content: 'cp1' });
    writeJsonl(tpath, rows);

    const cp1Out = runGuardHook(payload, env, spy.deps);
    assert.equal(cp1Out.injectSteps.length, 1);
    assertNoMetadata(cp1Out);
    assert.equal(cp1Out.injectSteps[0].systemMessage.systemMessage.includes('Multi-Compaction Alert'), false);

    appendJsonl(tpath, [
      { step_index: step++, type: 'USER_INPUT', content: '<USER_REQUEST>\nEpoch 2 req 1\n</USER_REQUEST>' },
      { step_index: step++, type: 'USER_INPUT', content: '<USER_REQUEST>\nEpoch 2 req 2\n</USER_REQUEST>' },
      { step_index: step++, type: 'USER_INPUT', content: '<USER_REQUEST>\nEpoch 2 req 3\n</USER_REQUEST>' },
      { step_index: step++, type: 'CHECKPOINT', content: 'cp2' },
    ]);
    const cp2Out = runGuardHook(payload, env, spy.deps);
    assert.equal(cp2Out.injectSteps.length, 1);
    assertNoMetadata(cp2Out);
    const msg2 = cp2Out.injectSteps[0].systemMessage.systemMessage;
    assert.ok(msg2.includes('compactions=2]'));
    assert.ok(msg2.includes('Multi-Compaction Alert'));
    assert.ok(msg2.includes('Early request #1: origin anchor spec'));
    assert.ok(msg2.includes('earlier pre-checkpoint requests archived'));
    assert.equal(msg2.includes('Early request #4:'), false);
    assert.ok(msg2.includes('Epoch 2 req 3'));
    assert.ok(msg2.includes('/srv/projects/app/src/lazy_edited.mjs'));

    const legacyTpath = join(tmp, 'brain', 'cid-legacy', '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(legacyTpath, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nlegacy task\n</USER_REQUEST>' },
      { step_index: 10, type: 'CHECKPOINT', content: 'legacy cp1' },
    ]);
    const legacyStatePath = join(dataDir, 'state', 'cid-legacy.json');
    mkdirSync(join(dataDir, 'state'), { recursive: true });
    writeFileSync(
      legacyStatePath,
      JSON.stringify({
        last_rehydrated_checkpoint: 10,
        checked_offset: Buffer.byteLength(`${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nlegacy task\n</USER_REQUEST>' })}\n${JSON.stringify({ step_index: 10, type: 'CHECKPOINT', content: 'legacy cp1' })}\n`, 'utf8'),
        active_tokens: 100000,
        warned_tier: 0,
        fork_ancestors: [],
      }),
      'utf8',
    );
    appendJsonl(legacyTpath, [{ step_index: 20, type: 'CHECKPOINT', content: 'legacy cp2' }]);
    const legacySpy = createNotifySpy();
    const legacyOut = runGuardHook(
      JSON.stringify({ conversationId: 'cid-legacy', transcriptPath: legacyTpath }),
      env,
      legacySpy.deps,
    );
    assert.equal(legacyOut.injectSteps.length, 1);
    assert.ok(legacyOut.injectSteps[0].systemMessage.systemMessage.includes('compactions=2]'));
    assert.equal(readPersistedGuardState(dataDir, 'cid-legacy').compaction_count, 2);
  });

  it('sendDesktopNotice enforces suppression guardrails and attaches child error listener before unref', () => {
    assert.equal(sendDesktopNotice('t', 's', 'b', { AGY_CONTEXT_NO_NOTIFY: '1' }), false);
    assert.equal(sendDesktopNotice('t', 's', 'b', { NODE_TEST_CONTEXT: 'child' }), false);
    assert.equal(
      sendDesktopNotice('t', 's', 'b', {}, { transcript_path: '/tmp/antigravity-cli/brain/cid/transcript.jsonl' }),
      false,
    );
    assert.equal(sendDesktopNotice('t', 's', 'b', {}, { transcriptPath: '/tmp/Antigravity-CLI/brain/c1/transcript.jsonl' }), false);
    assert.equal(sendDesktopNotice('t', 's', 'b', {}, { transcriptPath: ['C:', 'Users', 'u', '.gemini', 'Antigravity-CLI', 'brain', 'c1', 'transcript.jsonl'].join('\\') }), false);

    if (process.platform === 'darwin') {
      const fakeChild = new EventEmitter();
      fakeChild.unref = () => {};
      const okNotice = sendDesktopNotice('t', 's', 'b', {}, { spawnImpl: () => fakeChild });
      assert.equal(okNotice, true);
      assert.ok(fakeChild.listenerCount('error') >= 1);
      fakeChild.emit('error', new Error('ENOENT'));
    }
  });
});

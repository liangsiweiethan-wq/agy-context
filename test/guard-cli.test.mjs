import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { runGuardHook } from '../src/guard/cli.mjs';
import { buildLeanRehydration, scanTranscript } from '../src/guard/rehydrate.mjs';
import {
  claimGuardCheckpoint,
  closeGuardDbQuietly,
  getGuardState,
  openGuardDb,
} from '../src/guard/state.mjs';
import {
  GUARD_CLI_PATH,
  assertNoMetadata,
  createNotifySpy,
  readPersistedGuardState,
  spawnGuardCliAsync,
} from './helpers/guard-fixtures.mjs';
import { appendJsonl, makeTempDir, writeJsonl } from './helpers/sandbox.mjs';

describe('guard CLI entrypoint, concurrency race, fail-open deadline & lag deferrals', () => {
  it('7. Fail-open CLI subprocess exits 0 with {} on empty, malformed, or nonexistent payloads', () => {
    const env = { ...process.env, AGY_CONTEXT_NO_NOTIFY: '1' };
    for (const input of ['', 'not-json', JSON.stringify({ conversationId: 'none', transcriptPath: '/nonexistent/t.jsonl' })]) {
      const res = spawnSync(process.execPath, [GUARD_CLI_PATH], { input, encoding: 'utf8', env });
      assert.equal(res.status, 0);
      assert.equal(res.stdout.trim(), '{}');
    }
  });

  it('10. Symlinked cli.mjs runs isDirectMain via realpathSync and emits valid rehydration JSON', (t) => {
    const tmp = makeTempDir(t, 'agy-ctx-guard-');
    const brainDir = join(tmp, 'brain');
    const dataDir = join(tmp, 'plugin_data');
    const binDir = join(tmp, 'bin');
    mkdirSync(binDir, { recursive: true });
    const symlinkCli = join(binDir, 'agy-guard-cli-link.mjs');

    let symlinkCreated = false;
    try {
      symlinkSync(GUARD_CLI_PATH, symlinkCli, 'file');
      symlinkCreated = true;
    } catch (err) {
      if (err?.code === 'EPERM' || err?.code === 'EACCES') {
        t.skip('Unprivileged symlinks unavailable on this platform');
        return;
      }
      throw err;
    }
    assert.equal(symlinkCreated, true);

    const tpath = join(brainDir, 'cid-symlink-cli', '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(tpath, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nSymlinked CLI entry works\n</USER_REQUEST>' },
      { step_index: 1, type: 'CHECKPOINT', content: 'cp' },
    ]);

    const res = spawnSync(process.execPath, [symlinkCli], {
      input: JSON.stringify({ conversationId: 'cid-symlink-cli', transcriptPath: tpath }),
      encoding: 'utf8',
      env: {
        ...process.env,
        AGY_CONTEXT_BRAIN_DIR: brainDir,
        AGY_CONTEXT_DATA_DIR: dataDir,
        AGY_CONTEXT_NO_NOTIFY: '1',
      },
    });
    assert.equal(res.status, 0);
    const out = JSON.parse(res.stdout.trim());
    assert.equal(out.injectSteps?.length, 1);
    assertNoMetadata(out);
    assert.ok(out.injectSteps[0].systemMessage.systemMessage.includes('Symlinked CLI entry works'));
  });

  it('11. Rejects outside-root transcript paths cleanly and fails open {} on CLI without saving state', (t) => {
    const tmp = makeTempDir(t, 'agy-ctx-guard-');
    const brainDir = join(tmp, 'brain');
    const dataDir = join(tmp, 'plugin_data');
    mkdirSync(brainDir, { recursive: true });

    const outsidePath = join(tmp, 'outside-root', 'cid-outside', '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(outsidePath, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nOutside secret\n</USER_REQUEST>' },
      { step_index: 1, type: 'CHECKPOINT', content: 'cp' },
    ]);

    const env = {
      ...process.env,
      AGY_CONTEXT_BRAIN_DIR: brainDir,
      AGY_CONTEXT_DATA_DIR: dataDir,
      AGY_CONTEXT_NO_NOTIFY: '1',
    };
    const spy = createNotifySpy();
    const payload = JSON.stringify({ conversationId: 'cid-outside', transcriptPath: outsidePath });

    assert.throws(
      () => runGuardHook(payload, env, spy.deps),
      (err) => err?.code === 'PATH_TRAVERSAL_REJECTED',
    );
    assert.equal(spy.notices.length, 0);

    const cliRes = spawnSync(process.execPath, [GUARD_CLI_PATH], {
      input: payload,
      encoding: 'utf8',
      env,
    });
    assert.equal(cliRes.status, 0);
    assert.equal(cliRes.stdout.trim(), '{}');
    assert.equal(existsSync(join(dataDir, 'guard.sqlite')), false);
  });

  it('12. Overlapping hooks win checkpoint claim only once without double injection', async (t) => {
    const tmp = makeTempDir(t, 'agy-ctx-guard-');
    const brainDir = join(tmp, 'brain');
    const dataDir = join(tmp, 'plugin_data');
    const env = {
      ...process.env,
      AGY_CONTEXT_BRAIN_DIR: brainDir,
      AGY_CONTEXT_DATA_DIR: dataDir,
      AGY_CONTEXT_NO_NOTIFY: '1',
    };

    const dbA = openGuardDb({ dataDir });
    const dbB = openGuardDb({ dataDir });
    try {
      const claimA = claimGuardCheckpoint(
        dbA,
        'cid-claim-unit',
        12,
        { checked_offset: 100, compaction_count: 1, updated_at: '2026-12-07T00:00:00Z' },
        { expectedPrevCheckpoint: null },
      );
      const claimB = claimGuardCheckpoint(
        dbB,
        'cid-claim-unit',
        12,
        { checked_offset: 100, compaction_count: 1, updated_at: '2026-12-07T00:00:00Z' },
        { expectedPrevCheckpoint: null },
      );
      assert.equal(claimA.claimed, true);
      assert.equal(claimA.checkpoint, 12);
      assert.equal(claimB.claimed, false);
      assert.equal(claimB.reason, 'ALREADY_CLAIMED');
      assert.equal(claimB.existing_checkpoint, 12);
    } finally {
      closeGuardDbQuietly(dbA);
      closeGuardDbQuietly(dbB);
    }

    const tpath = join(brainDir, 'cid-race-cli', '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(tpath, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nAtomic checkpoint race\n</USER_REQUEST>' },
      { step_index: 1, type: 'CHECKPOINT', content: 'cp' },
    ]);
    const payload = JSON.stringify({ conversationId: 'cid-race-cli', transcriptPath: tpath });
    const [res1, res2] = await Promise.all([
      spawnGuardCliAsync(payload, env),
      spawnGuardCliAsync(payload, env),
    ]);
    assert.equal(res1.code, 0);
    assert.equal(res2.code, 0);
    const out1 = JSON.parse(res1.stdout.trim());
    const out2 = JSON.parse(res2.stdout.trim());
    const winners = [out1, out2].filter((o) => Array.isArray(o.injectSteps) && o.injectSteps.length === 1);
    const losers = [out1, out2].filter((o) => Object.keys(o).length === 0);
    assert.equal(winners.length, 1, `unexpected race outcome: ${JSON.stringify({ out1, out2, err1: res1.stderr, err2: res2.stderr })}`);
    assert.equal(losers.length, 1, `unexpected race losers: ${JSON.stringify({ out1, out2, err1: res1.stderr, err2: res2.stderr })}`);
    assertNoMetadata(winners[0]);
    assert.equal(readPersistedGuardState(dataDir, 'cid-race-cli')?.last_checkpoint, 1);
  });

  it('13. Bounded-deadline timeout fails open {} without marking unfinished checkpoint handled', (t) => {
    const tmp = makeTempDir(t, 'agy-ctx-guard-');
    const brainDir = join(tmp, 'brain');
    const dataDir = join(tmp, 'plugin_data');
    const tpath = join(brainDir, 'cid-timeout', '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(tpath, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nPreserve pending checkpoint\n</USER_REQUEST>' },
      { step_index: 1, type: 'CHECKPOINT', content: 'cp1' },
    ]);

    const baseEnv = {
      ...process.env,
      AGY_CONTEXT_BRAIN_DIR: brainDir,
      AGY_CONTEXT_DATA_DIR: dataDir,
      AGY_CONTEXT_NO_NOTIFY: '1',
    };
    const spy = createNotifySpy();
    const payload = JSON.stringify({ conversationId: 'cid-timeout', transcriptPath: tpath });

    assert.deepEqual(runGuardHook(payload, { ...baseEnv, AGY_CONTEXT_GUARD_BUDGET_MS: '0' }, spy.deps), {});
    assert.equal(spy.notices.length, 0);

    const cliTimedOut = spawnSync(process.execPath, [GUARD_CLI_PATH], {
      input: payload,
      encoding: 'utf8',
      env: { ...baseEnv, AGY_CONTEXT_GUARD_BUDGET_MS: '0' },
    });
    assert.equal(cliTimedOut.status, 0);
    assert.equal(cliTimedOut.stdout.trim(), '{}');

    const scanExpired = scanTranscript(tpath, {}, { deadlineAt: 0 });
    assert.equal(scanExpired.timed_out, true);
    const rehydExpired = buildLeanRehydration(tpath, 1, [], {
      roots: [brainDir],
      dataDir,
      deadlineAt: 0,
    });
    assert.equal(rehydExpired?.timed_out, true);

    const recovered = runGuardHook(payload, baseEnv, spy.deps);
    assert.equal(recovered.injectSteps?.length, 1);
    assertNoMetadata(recovered);
    assert.ok(recovered.injectSteps[0].systemMessage.systemMessage.includes('Preserve pending checkpoint'));
    assert.equal(spy.notices.length, 1);
    assert.equal(readPersistedGuardState(dataDir, 'cid-timeout')?.last_checkpoint, 1);

    appendJsonl(tpath, [
      { step_index: 2, type: 'USER_INPUT', content: '<USER_REQUEST>\nSecond epoch work\n</USER_REQUEST>' },
      { step_index: 3, type: 'CHECKPOINT', content: 'cp2' },
    ]);
    assert.deepEqual(runGuardHook(payload, { ...baseEnv, AGY_CONTEXT_GUARD_BUDGET_MS: '0' }, spy.deps), {});
    assert.equal(readPersistedGuardState(dataDir, 'cid-timeout')?.last_checkpoint, 1);

    const recoveredSecond = runGuardHook(payload, baseEnv, spy.deps);
    assert.equal(recoveredSecond.injectSteps?.length, 1);
    assertNoMetadata(recoveredSecond);
    assert.ok(recoveredSecond.injectSteps[0].systemMessage.systemMessage.includes('checkpoint=3 | compactions=2]'));
    assert.equal(readPersistedGuardState(dataDir, 'cid-timeout')?.last_checkpoint, 3);
  });

  it('R25 lagging transcript_full.jsonl defers checkpoint claiming until full log catches up', (t) => {
    const root = makeTempDir(t, 'agy-ctx-r25-lag-');
    const lagBrain = join(root, 'lag-brain');
    const lagCid = 'conv-r25-lag-full';
    const lagLogs = join(lagBrain, lagCid, '.system_generated', 'logs');
    mkdirSync(lagLogs, { recursive: true });
    const lagCompact = join(lagLogs, 'transcript.jsonl');
    const lagFull = join(lagLogs, 'transcript_full.jsonl');
    writeFileSync(lagCompact, [
      JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Anchor before lag compact' }),
      JSON.stringify({ step_index: 5, source: 'SYSTEM', type: 'CHECKPOINT', created_at: '2026-12-01T10:05:00Z', content: 'compacted' }),
    ].join('\n') + '\n', 'utf8');
    writeFileSync(lagFull, `${JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Early lag user turn already present' })}\n`, 'utf8');
    const lagData = join(root, 'lag-data');
    const lagEnv = { AGY_CONTEXT_BRAIN_DIR: lagBrain, AGY_CONTEXT_DATA_DIR: lagData, AGY_CONTEXT_NO_NOTIFY: '1' };

    const firstLagOut = runGuardHook(JSON.stringify({ conversationId: lagCid, transcriptPath: lagCompact }), lagEnv);
    assert.deepEqual(firstLagOut, {});
    const lagDbCheck = openGuardDb({ env: lagEnv });
    try { assert.equal(getGuardState(lagDbCheck, lagCid), null); } finally { closeGuardDbQuietly(lagDbCheck); }

    writeFileSync(lagFull, [
      JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Early lag user turn already present' }),
      JSON.stringify({ step_index: 3, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:03:00Z', content: 'Later turn caught up before checkpoint' }),
      JSON.stringify({ step_index: 5, source: 'SYSTEM', type: 'CHECKPOINT', created_at: '2026-12-01T10:05:00Z', content: 'compacted' }),
    ].join('\n') + '\n', 'utf8');
    const caughtUpOut = runGuardHook(JSON.stringify({ conversationId: lagCid, transcriptPath: lagCompact }), lagEnv, {
      notify: () => { throw new Error('notification failed'); },
    });
    assert.equal(caughtUpOut.injectSteps?.length, 1);
    assert.ok(caughtUpOut.injectSteps[0].systemMessage.systemMessage.includes('Early lag user turn already present'));
    assert.ok(caughtUpOut.injectSteps[0].systemMessage.systemMessage.includes('Later turn caught up before checkpoint'));
    const lagDbDone = openGuardDb({ env: lagEnv });
    try { assert.equal(getGuardState(lagDbDone, lagCid)?.last_checkpoint, 5); } finally { closeGuardDbQuietly(lagDbDone); }
  });
});

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { refreshSessionCatalog } from '../src/index/catalog.mjs';
import { EMPTY_SHA256, closeDbQuietly, openIndexDb } from '../src/index/db.mjs';
import { DatabaseSync } from 'node:sqlite';
import { runGuardHook } from '../src/guard/cli.mjs';
import {
  COMPACTION_NEW_SESSION_THRESHOLD,
  WATERMARK_TIERS,
  sendDesktopNotice,
} from '../src/guard/notify.mjs';
import {
  DEFAULT_REANCHOR_NOTE,
  LEGACY_MARKER_PREFIX,
  MARKER_PREFIX,
  MAX_INJECT_BYTES,
  POST_COMPACT_REANCHOR_HEADING,
  buildLeanRehydration,
  loadLocalReanchorNote,
  resolveForkAncestors,
  sanitizeDisplayPath,
  scanTranscript,
} from '../src/guard/rehydrate.mjs';
import {
  claimGuardCheckpoint,
  closeGuardDbQuietly,
  getGuardState,
  openGuardDb,
  saveGuardState,
} from '../src/guard/state.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const GUARD_CLI_PATH = join(REPO_ROOT, 'src', 'guard', 'cli.mjs');

function makeTempDir(t, prefix = 'agy-ctx-guard-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function writeJsonl(filePath, rows) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, `${rows.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

function appendJsonl(filePath, rows) {
  appendFileSync(filePath, `${rows.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

function assertNoMetadata(out) {
  for (const step of out?.injectSteps || []) {
    assert.equal(step?.systemMessage?.metadata, undefined);
    assert.equal(Object.hasOwn(step?.systemMessage || {}, 'metadata'), false);
  }
}

function createNotifySpy() {
  const notices = [];
  return {
    notices,
    deps: {
      notify(title, subtitle, body, _env, opts) {
        notices.push({ title, subtitle, body, opts });
        return true;
      },
    },
  };
}

function readPersistedGuardState(dataDir, cid) {
  const db = openGuardDb({ dataDir });
  try {
    return getGuardState(db, cid, { dataDir });
  } finally {
    closeGuardDbQuietly(db);
  }
}

describe('guard hook contracts (9 behaviors)', () => {
  it('1. Fresh CHECKPOINT triggers lean <=12KB rehydration with zero metadata property and single desktop notice', (t) => {
    const tmp = makeTempDir(t);
    const brainDir = join(tmp, 'brain');
    const tpath = join(brainDir, 'cid-1', '.system_generated', 'logs', 'transcript.jsonl');
    const dataDir = join(tmp, 'plugin_data');
    const env = {
      ...process.env,
      AGY_CONTEXT_BRAIN_DIR: brainDir,
      AGY_CONTEXT_DATA_DIR: dataDir,
      AGY_CONTEXT_NO_NOTIFY: '1',
    };
    const spy = createNotifySpy();

    const rows = [];
    let step = 0;
    for (let i = 1; i <= 16; i += 1) {
      let text = `Task requirement number ${i} with explicit constraint C${i}`;
      if (i === 3) text = '好'; // low-info short turn older than last 10 -> suppressed
      if (i === 4) text = 'A'.repeat(700); // >500-char paste -> folded
      rows.push({
        step_index: step++,
        type: 'USER_INPUT',
        created_at: '2026-12-05T07:00:00Z',
        content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nnow\n</ADDITIONAL_METADATA>`,
      });
      if (i === 5) {
        rows.push({
          step_index: step++,
          type: 'PLANNER_RESPONSE',
          input_tokens: 1000,
          cache_read_tokens: 50000,
          tool_calls: [
            { name: 'edit_file', args: { Path: '"/srv/projects/sample/app/sample.py"' } },
            {
              name: 'mcp_agy-fast_fast_apply_edits',
              args: {
                cwd: '"/srv/projects/sample"',
                edits: JSON.stringify([{ path: 'docs/notes.md' }]),
              },
            },
          ],
        });
      }
    }
    rows.push({ step_index: step++, type: 'USER_INPUT', content: '<USER_REQUEST>\n/compact \n</USER_REQUEST>' });
    rows.push({ step_index: step++, type: 'USER_INPUT', content: '<USER_REQUEST>\n/compact keep constraint C1\n</USER_REQUEST>' });
    const cpStep = step++;
    rows.push({ step_index: cpStep, type: 'CHECKPOINT', input_tokens: 490000, content: '# Resuming from a compaction\n...' });

    writeJsonl(tpath, rows);
    const payload = JSON.stringify({ conversationId: 'cid-1', transcriptPath: tpath });
    const out1 = runGuardHook(payload, env, spy.deps);

    assert.ok(Array.isArray(out1.injectSteps));
    assert.equal(out1.injectSteps.length, 1);
    assertNoMetadata(out1);

    const msg = out1.injectSteps[0].systemMessage.systemMessage;
    assert.ok(msg.startsWith(`${MARKER_PREFIX} | checkpoint=${cpStep} | compactions=1]`));
    assert.equal(msg.includes('Multi-Compaction Alert'), false);
    assert.ok(Buffer.byteLength(msg, 'utf8') <= MAX_INJECT_BYTES);
    assert.ok(msg.includes('Task requirement number 1'));
    assert.ok(msg.includes('Task requirement number 16'));
    assert.ok(msg.includes('/compact keep constraint C1'));
    assert.equal(msg.includes('- [#3 @'), false);
    assert.ok(msg.includes('...[folded '));
    assert.ok(msg.includes('/srv/projects/sample/app/sample.py'));
    assert.ok(msg.includes('/srv/projects/sample/docs/notes.md'));
    assert.ok(msg.includes('ctx_sessions'));
    assert.ok(msg.includes('ctx_search'));
    assert.ok(DEFAULT_REANCHOR_NOTE.length <= 200);
    assert.ok(msg.endsWith(`${POST_COMPACT_REANCHOR_HEADING}\n${DEFAULT_REANCHOR_NOTE}`));

    assert.equal(spy.notices.length, 1);
    assert.equal(spy.notices[0].title, 'agy-context');
    assert.ok(spy.notices[0].subtitle.includes(`step ${cpStep}`));

    const state1 = readPersistedGuardState(dataDir, 'cid-1');
    assert.equal(state1.last_notice?.kind, 'rehydrate');
    assert.equal(state1.last_notice?.checkpoint, cpStep);

    // Second invocation without new checkpoint returns {} and does not re-notify
    assert.deepEqual(runGuardHook(payload, env, spy.deps), {});
    assert.equal(spy.notices.length, 1);

    // Normal follow-up turn (<150k) returns {} (zero prompt cache impact)
    appendJsonl(tpath, [
      { step_index: step++, type: 'USER_INPUT', content: '<USER_REQUEST>\ncontinue\n</USER_REQUEST>' },
      { step_index: step++, type: 'PLANNER_RESPONSE', input_tokens: 2000, cache_read_tokens: 40000 },
    ]);
    assert.deepEqual(runGuardHook(payload, env, spy.deps), {});
    assert.equal(spy.notices.length, 1);
  });

  it('2. Stale CHECKPOINT on first run does not inject retroactively', (t) => {
    const tmp = makeTempDir(t);
    const tpath = join(tmp, 'brain', 'cid-2', '.system_generated', 'logs', 'transcript.jsonl');
    const dataDir = join(tmp, 'plugin_data');
    const spy = createNotifySpy();
    const rows = [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\ninit\n</USER_REQUEST>' },
      { step_index: 5, type: 'CHECKPOINT', content: 'summary' },
    ];
    for (let s = 6; s <= 20; s += 1) {
      rows.push({ step_index: s, type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 10000 });
    }
    writeJsonl(tpath, rows);

    const out = runGuardHook(
      JSON.stringify({ conversationId: 'cid-2', transcriptPath: tpath }),
      {
        ...process.env,
        AGY_CONTEXT_BRAIN_DIR: join(tmp, 'brain'),
        AGY_CONTEXT_DATA_DIR: dataDir,
        AGY_CONTEXT_NO_NOTIFY: '1',
      },
      spy.deps,
    );
    assert.deepEqual(out, {});
    assert.equal(spy.notices.length, 0);
  });

  it('3. Watermark alerts fire once per tier (150k/280k/400k) with zero injectSteps and reset on CHECKPOINT', (t) => {
    assert.deepEqual(WATERMARK_TIERS.map(tier => tier.threshold), [150_000, 280_000, 400_000]);
    const tmp = makeTempDir(t);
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
    assert.deepEqual(runGuardHook(payload, env, spy.deps), {});
    assert.equal(spy.notices.length, 1);
    assert.ok(spy.notices[0].subtitle.includes('155k'));

    // Same tier does not spam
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

    // CHECKPOINT resets warned_tier and ignores CHECKPOINT.input_tokens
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
  });

  it('4. Multi-compaction >=2 triggers alert, slimming, and one-time legacy state JSON migration', (t) => {
    assert.equal(COMPACTION_NEW_SESSION_THRESHOLD, 2);
    const tmp = makeTempDir(t);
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
            Arguments: JSON.stringify({
              cwd: '/srv/projects/app',
              edits: [{ path: 'src/lazy_edited.mjs' }],
            }),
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

    // 2nd epoch + 2nd CHECKPOINT triggers Multi-Compaction Alert & timeline slimming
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

    // Legacy state/<cid>.json fallback migrates seamlessly into guard.sqlite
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

  it('5. 12KB hard byte-cap truncation always preserves Section 5 Post-Compact State Anchor', (t) => {
    const tmp = makeTempDir(t);
    const brainDir = join(tmp, 'brain');
    const tpath = join(brainDir, 'cid-cap', '.system_generated', 'logs', 'transcript.jsonl');
    const dataDir = join(tmp, 'plugin_data');
    const spy = createNotifySpy();

    // Six <=500-char CJK requests (~9KB UTF-8) + 8 sanitized CJK paths (~5.6KB UTF-8) exceed 12KB
    const rows = [];
    let step = 0;
    for (let i = 0; i < 6; i += 1) {
      rows.push({
        step_index: step++,
        type: 'USER_INPUT',
        content: `<USER_REQUEST>\n需求 ${i}: ${'记'.repeat(490)}\n</USER_REQUEST>`,
      });
    }
    for (let i = 0; i < 8; i += 1) {
      rows.push({
        step_index: step++,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: { Path: `/srv/projects/app/dir_${i}/${'测'.repeat(225)}.txt` } }],
      });
    }
    rows.push({ step_index: step++, type: 'CHECKPOINT', content: 'cp' });
    writeJsonl(tpath, rows);

    const out = runGuardHook(
      JSON.stringify({ conversationId: 'cid-cap', transcriptPath: tpath }),
      {
        ...process.env,
        AGY_CONTEXT_BRAIN_DIR: brainDir,
        AGY_CONTEXT_DATA_DIR: dataDir,
        AGY_CONTEXT_NO_NOTIFY: '1',
      },
      spy.deps,
    );
    assert.equal(out.injectSteps.length, 1);
    assertNoMetadata(out);
    const msg = out.injectSteps[0].systemMessage.systemMessage;
    assert.ok(Buffer.byteLength(msg, 'utf8') <= MAX_INJECT_BYTES);
    assert.ok(msg.includes('...[truncated to 12KB byte cap]'));
    assert.ok(msg.endsWith(`${POST_COMPACT_REANCHOR_HEADING}\n${DEFAULT_REANCHOR_NOTE}`));
  });

  it('6. Fork lineage stitching recovers parent origin via index.sqlite and directory-scan fallback', (t) => {
    const tmp = makeTempDir(t);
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

    // Case A: Warm index.sqlite catalog lookup (<1ms path)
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

    // Case B: Cold fallback without index.sqlite
    const coldDataDir = join(tmp, 'cold_data');
    const outFallback = runGuardHook(
      JSON.stringify({ conversationId: 'child-cid', transcriptPath: childPath }),
      { ...process.env, AGY_CONTEXT_BRAIN_DIR: brainDir, AGY_CONTEXT_DATA_DIR: coldDataDir, AGY_CONTEXT_NO_NOTIFY: '1' },
      spy.deps,
    );
    assert.equal(outFallback.injectSteps.length, 1);
    assert.ok(outFallback.injectSteps[0].systemMessage.systemMessage.includes('Parent origin goal'));
  });

  it('7. Fail-open CLI subprocess and sendDesktopNotice suppression guardrails', () => {
    const env = { ...process.env, AGY_CONTEXT_NO_NOTIFY: '1' };
    for (const input of ['', 'not-json', JSON.stringify({ conversationId: 'none', transcriptPath: '/nonexistent/t.jsonl' })]) {
      const res = spawnSync(process.execPath, [GUARD_CLI_PATH], { input, encoding: 'utf8', env });
      assert.equal(res.status, 0);
      assert.equal(res.stdout.trim(), '{}');
    }
    assert.equal(sendDesktopNotice('t', 's', 'b', { AGY_CONTEXT_NO_NOTIFY: '1' }), false);
    assert.equal(sendDesktopNotice('t', 's', 'b', { NODE_TEST_CONTEXT: 'child' }), false);
    assert.equal(
      sendDesktopNotice('t', 's', 'b', {}, { transcript_path: '/tmp/antigravity-cli/brain/cid/transcript.jsonl' }),
      false,
    );
  });

  it('8. Supports custom reanchor.local.md override with symlink/size guards vs neutral default', (t) => {
    const tmp = makeTempDir(t);
    const dataDir = join(tmp, 'plugin_data');
    mkdirSync(dataDir, { recursive: true });

    // Default when absent
    assert.equal(loadLocalReanchorNote({ dataDir }), DEFAULT_REANCHOR_NOTE);

    // Valid custom override <= 2048 bytes
    const localFile = join(dataDir, 'reanchor.local.md');
    writeFileSync(localFile, '  Custom local anchor: preserve verification checklist and branch invariants.  \n', 'utf8');
    assert.equal(
      loadLocalReanchorNote({ dataDir }),
      'Custom local anchor: preserve verification checklist and branch invariants.',
    );

    // Run hook and verify Section 5 uses local override
    const brainDir = join(tmp, 'brain');
    const tpath = join(brainDir, 'cid-override', '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(tpath, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nVerify override\n</USER_REQUEST>' },
      { step_index: 1, type: 'CHECKPOINT', content: 'cp' },
    ]);
    const spy = createNotifySpy();
    const out = runGuardHook(
      JSON.stringify({ conversationId: 'cid-override', transcriptPath: tpath }),
      { ...process.env, AGY_CONTEXT_BRAIN_DIR: brainDir, AGY_CONTEXT_DATA_DIR: dataDir, AGY_CONTEXT_NO_NOTIFY: '1' },
      spy.deps,
    );
    assert.ok(
      out.injectSteps[0].systemMessage.systemMessage.endsWith(
        `${POST_COMPACT_REANCHOR_HEADING}\nCustom local anchor: preserve verification checklist and branch invariants.`,
      ),
    );

    // Oversized >2048B override falls back to DEFAULT_REANCHOR_NOTE
    writeFileSync(localFile, 'Z'.repeat(2100), 'utf8');
    assert.equal(loadLocalReanchorNote({ dataDir }), DEFAULT_REANCHOR_NOTE);

    // Symlink override falls back to DEFAULT_REANCHOR_NOTE in both loader and hook output
    const outsideNote = join(tmp, 'outside.md');
    writeFileSync(outsideNote, 'Symlinked secret note', 'utf8');
    rmSync(localFile);
    let symlinkCreated = false;
    try {
      symlinkSync(outsideNote, localFile, 'file');
      symlinkCreated = true;
    } catch (err) {
      if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
    }
    if (symlinkCreated) {
      assert.equal(loadLocalReanchorNote({ dataDir }), DEFAULT_REANCHOR_NOTE);
      const symTpath = join(brainDir, 'cid-override-sym', '.system_generated', 'logs', 'transcript.jsonl');
      writeJsonl(symTpath, [
        { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nVerify symlink rejection\n</USER_REQUEST>' },
        { step_index: 1, type: 'CHECKPOINT', content: 'cp' },
      ]);
      const symOut = runGuardHook(
        JSON.stringify({ conversationId: 'cid-override-sym', transcriptPath: symTpath }),
        { ...process.env, AGY_CONTEXT_BRAIN_DIR: brainDir, AGY_CONTEXT_DATA_DIR: dataDir, AGY_CONTEXT_NO_NOTIFY: '1' },
        spy.deps,
      );
      assert.ok(
        symOut.injectSteps[0].systemMessage.systemMessage.endsWith(
          `${POST_COMPACT_REANCHOR_HEADING}\n${DEFAULT_REANCHOR_NOTE}`,
        ),
      );
    }
  });

  it('9. Honors both v1 and v2 rehydration markers for idempotency', (t) => {
    const tmp = makeTempDir(t);
    const brainDir = join(tmp, 'brain');
    const dataDir = join(tmp, 'plugin_data');
    const env = {
      ...process.env,
      AGY_CONTEXT_BRAIN_DIR: brainDir,
      AGY_CONTEXT_DATA_DIR: dataDir,
      AGY_CONTEXT_NO_NOTIFY: '1',
    };
    const spy = createNotifySpy();

    for (const [idx, prefix] of [
      ['v1', LEGACY_MARKER_PREFIX],
      ['v2', MARKER_PREFIX],
    ]) {
      const tpath = join(tmp, 'brain', `cid-idem-${idx}`, '.system_generated', 'logs', 'transcript.jsonl');
      writeJsonl(tpath, [
        { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nInitial request\n</USER_REQUEST>' },
        { step_index: 1, type: 'CHECKPOINT', content: 'cp' },
        { step_index: 2, type: 'SYSTEM_MESSAGE', content: `${prefix} | checkpoint=1 | compactions=1]\nalready injected` },
      ]);

      const scan = scanTranscript(tpath, {});
      assert.equal(scan.already_marked_cp, 1);

      const out = runGuardHook(
        JSON.stringify({ conversationId: `cid-idem-${idx}`, transcriptPath: tpath }),
        env,
        spy.deps,
      );
      assert.deepEqual(out, {});
    }
    assert.equal(spy.notices.length, 0);
  });
});

function spawnGuardCliAsync(input, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [GUARD_CLI_PATH], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
    child.stdin.end(input);
  });
}

describe('guard hook Wave 2 hardening contracts', () => {
  it('10. Symlinked cli.mjs runs isDirectMain via realpathSync and emits valid rehydration JSON', (t) => {
    const tmp = makeTempDir(t);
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
    const tmp = makeTempDir(t);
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
    const tmp = makeTempDir(t);
    const brainDir = join(tmp, 'brain');
    const dataDir = join(tmp, 'plugin_data');
    const env = {
      ...process.env,
      AGY_CONTEXT_BRAIN_DIR: brainDir,
      AGY_CONTEXT_DATA_DIR: dataDir,
      AGY_CONTEXT_NO_NOTIFY: '1',
    };

    // Part A: Explicit atomic claimGuardCheckpoint contention across two open DB connections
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

    // Part B: Two overlapping CLI hook subprocesses racing on the same fresh CHECKPOINT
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
    const tmp = makeTempDir(t);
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

    // Expired/zero hook budget fails open {} immediately without marking checkpoint handled
    assert.deepEqual(runGuardHook(payload, { ...baseEnv, AGY_CONTEXT_GUARD_BUDGET_MS: '0' }, spy.deps), {});
    assert.equal(spy.notices.length, 0);

    // CLI subprocess with AGY_CONTEXT_GUARD_BUDGET_MS=0 also emits {} fail-open
    const cliTimedOut = spawnSync(process.execPath, [GUARD_CLI_PATH], {
      input: payload,
      encoding: 'utf8',
      env: { ...baseEnv, AGY_CONTEXT_GUARD_BUDGET_MS: '0' },
    });
    assert.equal(cliTimedOut.status, 0);
    assert.equal(cliTimedOut.stdout.trim(), '{}');

    // Direct scanTranscript / buildLeanRehydration with already-expired deadlineAt report timed_out cleanly
    const scanExpired = scanTranscript(tpath, {}, { deadlineAt: 0 });
    assert.equal(scanExpired.timed_out, true);
    const rehydExpired = buildLeanRehydration(tpath, 1, [], {
      roots: [brainDir],
      dataDir,
      deadlineAt: 0,
    });
    assert.equal(rehydExpired?.timed_out, true);

    // Follow-up run with normal budget still processes the unhandled checkpoint once
    const recovered = runGuardHook(payload, baseEnv, spy.deps);
    assert.equal(recovered.injectSteps?.length, 1);
    assertNoMetadata(recovered);
    assert.ok(recovered.injectSteps[0].systemMessage.systemMessage.includes('Preserve pending checkpoint'));
    assert.equal(spy.notices.length, 1);
    assert.equal(readPersistedGuardState(dataDir, 'cid-timeout')?.last_checkpoint, 1);

    // Second checkpoint appended + expired budget preserves prior checkpoint=1 without prematurely marking cp=3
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

  it('14. Enforces Gate 2 CAS claim/save guards, WRITE_GRACE_MS write timeouts, and sanitizeDisplayPath hardening', (t) => {
    const tmp = makeTempDir(t);
    const brainDir = join(tmp, 'brain');
    const dataDir = join(tmp, 'plugin_data');

    const dbA = openGuardDb({ dataDir });
    const dbB = openGuardDb({ dataDir });
    try {
      // 1. Concurrent rebuild CAS claim (allowReset: true still enforces snapshot CAS so only 1 wins)
      const initSaved = saveGuardState(
        dbA,
        'cid-cas-reset',
        {
          last_checkpoint: 5,
          checked_offset: 200,
          warned_tier: 1,
          compaction_count: 1,
          prefix_sha256: 'sha-old',
          updated_at: '2026-12-07T00:00:00Z',
        },
        { expectNoRow: true },
      );
      assert.equal(initSaved.saved, true);

      const casResetOpts = {
        expectedPrevCheckpoint: 5,
        expectedPrevOffset: 200,
        expectedPrevPrefixSha256: 'sha-old',
        allowReset: true,
      };
      const resetWinner = claimGuardCheckpoint(
        dbA,
        'cid-cas-reset',
        3,
        { checked_offset: 120, compaction_count: 1, prefix_sha256: 'sha-new', updated_at: '2026-12-07T00:01:00Z' },
        casResetOpts,
      );
      const resetLoser = claimGuardCheckpoint(
        dbB,
        'cid-cas-reset',
        3,
        { checked_offset: 120, compaction_count: 1, prefix_sha256: 'sha-other', updated_at: '2026-12-07T00:01:01Z' },
        casResetOpts,
      );
      assert.equal(resetWinner.claimed, true);
      assert.equal(resetLoser.claimed, false);
      assert.equal(resetLoser.reason, 'ALREADY_CLAIMED');
      assert.equal(getGuardState(dbB, 'cid-cas-reset')?.prefix_sha256, 'sha-new');

      // 2. Non-regressing saveGuardState CAS guard rejects stale snapshots and regressions
      assert.equal(
        saveGuardState(
          dbA,
          'cid-save-cas',
          {
            last_checkpoint: 10,
            checked_offset: 500,
            warned_tier: 2,
            compaction_count: 1,
            prefix_sha256: 'sha-500',
            updated_at: '2026-12-07T00:02:00Z',
          },
          { expectNoRow: true },
        ).saved,
        true,
      );
      const staleSnapshot = saveGuardState(
        dbB,
        'cid-save-cas',
        { last_checkpoint: 10, checked_offset: 600, warned_tier: 2, updated_at: '2026-12-07T00:02:01Z' },
        { expectedPrevCheckpoint: 10, expectedPrevOffset: 200 },
      );
      assert.deepEqual(staleSnapshot, { saved: false, reason: 'CONFLICT' });

      const regressedOffset = saveGuardState(
        dbB,
        'cid-save-cas',
        { last_checkpoint: 10, checked_offset: 300, warned_tier: 2, updated_at: '2026-12-07T00:02:02Z' },
      );
      assert.deepEqual(regressedOffset, { saved: false, reason: 'CONFLICT' });

      const regressedTier = saveGuardState(
        dbB,
        'cid-save-cas',
        { last_checkpoint: 10, checked_offset: 500, warned_tier: 1, updated_at: '2026-12-07T00:02:03Z' },
      );
      assert.deepEqual(regressedTier, { saved: false, reason: 'CONFLICT' });

      const persisted = getGuardState(dbA, 'cid-save-cas');
      assert.equal(persisted?.checked_offset, 500);
      assert.equal(persisted?.warned_tier, 2);

      // 3. WRITE_GRACE_MS expiry rolls back without persisting unhandled checkpoint or state
      const expiredClaim = claimGuardCheckpoint(
        dbA,
        'cid-grace-timeout',
        7,
        { checked_offset: 90, compaction_count: 1, updated_at: '2026-12-07T00:03:00Z' },
        { expectNoRow: true, deadlineAt: Date.now() },
      );
      assert.deepEqual(expiredClaim, { claimed: false, timed_out: true });
      assert.equal(getGuardState(dbA, 'cid-grace-timeout'), null);

      const expiredSave = saveGuardState(
        dbA,
        'cid-save-cas',
        { last_checkpoint: 10, checked_offset: 900, warned_tier: 3, updated_at: '2026-12-07T00:03:01Z' },
        { deadlineAt: Date.now() },
      );
      assert.deepEqual(expiredSave, { saved: false, timed_out: true });
      assert.equal(getGuardState(dbA, 'cid-save-cas')?.checked_offset, 500);
    } finally {
      closeGuardDbQuietly(dbA);
      closeGuardDbQuietly(dbB);
    }

    // 4. sanitizeDisplayPath strips \r\n, ANSI escapes, control chars, and backticks safely across surrogates
    const dirtyPath = '/srv/projects/app/\u001b[31mred\u001b[0m\r\n`rm -rf`\u0007/file.mjs';
    assert.equal(sanitizeDisplayPath(dirtyPath), '/srv/projects/app/redrm -rf/file.mjs');
    const longSurrogate = `/srv/${'🚀'.repeat(200)}`;
    const clamped = sanitizeDisplayPath(longSurrogate);
    assert.ok(clamped.length <= 260);
    assert.ok(clamped.endsWith('...'));
    assert.equal(clamped.includes('\uFFFD'), false);

    // Verify end-to-end hook output reflects sanitized path without injected markdown break/ANSI/backticks
    const sanTpath = join(brainDir, 'cid-sanitize', '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(sanTpath, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nSanitize path test\n</USER_REQUEST>' },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'edit_file', args: { Path: dirtyPath } }],
      },
      { step_index: 2, type: 'CHECKPOINT', content: 'cp' },
    ]);
    const spy = createNotifySpy();
    const out = runGuardHook(
      JSON.stringify({ conversationId: 'cid-sanitize', transcriptPath: sanTpath }),
      { ...process.env, AGY_CONTEXT_BRAIN_DIR: brainDir, AGY_CONTEXT_DATA_DIR: dataDir, AGY_CONTEXT_NO_NOTIFY: '1' },
      spy.deps,
    );
    const msg = out.injectSteps[0].systemMessage.systemMessage;
    assert.ok(msg.includes('- `/srv/projects/app/redrm -rf/file.mjs`'));
    assert.equal(msg.includes('\u001b'), false);
    assert.equal(msg.includes('`rm -rf`'), false);
  });

  it('15. Enforces R3 inode-aware CAS on allowReset, EMPTY_SHA256 on 0-byte scan, read-only openGuardDb, and bidi sanitization', (t) => {
    const tmp = makeTempDir(t);
    const brainDir = join(tmp, 'brain');
    const dataDir = join(tmp, 'plugin_data');

    // 1. Concurrent byte-identical inode replacement (allowReset: true) allows only 1 CAS winner via (source_file, source_dev, source_ino)
    const dbA = openGuardDb({ dataDir });
    const dbB = openGuardDb({ dataDir });
    try {
      const savedInit = saveGuardState(
        dbA,
        'cid-inode-cas',
        {
          last_checkpoint: 1,
          checked_offset: 100,
          warned_tier: 0,
          compaction_count: 1,
          source_file: 'transcript.jsonl',
          source_dev: '10',
          source_ino: '100',
          prefix_sha256: 'sha-inode',
          updated_at: '2026-12-07T00:00:00Z',
        },
        { expectNoRow: true },
      );
      assert.equal(savedInit.saved, true);

      const snapshotOpts = {
        expectedPrevCheckpoint: 1,
        expectedPrevOffset: 100,
        expectedPrevPrefixSha256: 'sha-inode',
        expectedPrevSourceFile: 'transcript.jsonl',
        expectedPrevSourceDev: '10',
        expectedPrevSourceIno: '100',
        allowReset: true,
      };
      const firstClaim = claimGuardCheckpoint(
        dbA,
        'cid-inode-cas',
        1,
        {
          checked_offset: 100,
          compaction_count: 1,
          source_file: 'transcript.jsonl',
          source_dev: '10',
          source_ino: '200',
          prefix_sha256: 'sha-inode',
          updated_at: '2026-12-07T00:01:00Z',
        },
        snapshotOpts,
      );
      const secondClaim = claimGuardCheckpoint(
        dbB,
        'cid-inode-cas',
        1,
        {
          checked_offset: 100,
          compaction_count: 1,
          source_file: 'transcript.jsonl',
          source_dev: '10',
          source_ino: '200',
          prefix_sha256: 'sha-inode',
          updated_at: '2026-12-07T00:01:01Z',
        },
        snapshotOpts,
      );
      assert.equal(firstClaim.claimed, true);
      assert.equal(secondClaim.claimed, false);
      assert.equal(secondClaim.reason, 'ALREADY_CLAIMED');

      const staleSave = saveGuardState(
        dbB,
        'cid-inode-cas',
        {
          last_checkpoint: 1,
          checked_offset: 100,
          source_file: 'transcript.jsonl',
          source_dev: '10',
          source_ino: '200',
          prefix_sha256: 'sha-inode',
          updated_at: '2026-12-07T00:01:02Z',
        },
        snapshotOpts,
      );
      assert.deepEqual(staleSave, { saved: false, reason: 'CONFLICT' });
    } finally {
      closeGuardDbQuietly(dbA);
      closeGuardDbQuietly(dbB);
    }

    // 2. EMPTY_SHA256 on 0-byte scan (no 'EMPTY' sentinel)
    const emptyTpath = join(brainDir, 'cid-empty-sha', '.system_generated', 'logs', 'transcript.jsonl');
    mkdirSync(join(emptyTpath, '..'), { recursive: true });
    writeFileSync(emptyTpath, '', 'utf8');
    const emptyScan = scanTranscript(emptyTpath, {});
    assert.equal(emptyScan.new_offset, 0);
    assert.equal(emptyScan.prefix_sha256, EMPTY_SHA256);
    assert.notEqual(emptyScan.prefix_sha256, 'EMPTY');

    // 3. Read-only openGuardDb fast path succeeds even while an external writer holds BEGIN IMMEDIATE
    const guardDbPath = join(dataDir, 'guard.sqlite');
    const lockHolder = new DatabaseSync(guardDbPath);
    try {
      lockHolder.exec('PRAGMA busy_timeout = 50; BEGIN IMMEDIATE;');
      const fastOpened = openGuardDb({ dataDir, busyTimeoutMs: 50, deadlineAt: Date.now() + 200 });
      try {
        assert.equal(getGuardState(fastOpened, 'cid-inode-cas')?.source_ino, '200');
      } finally {
        closeGuardDbQuietly(fastOpened);
      }
    } finally {
      try { lockHolder.exec('ROLLBACK;'); } catch {}
      lockHolder.close();
    }

    // 4. sanitizeDisplayPath strips Unicode bidi overrides, zero-width invisibles, U+00AD/U+034F/U+180E/U+2061-2064/U+206A-206F, tag block chars, and U+2028/U+2029 while preserving valid astral emoji
    const bidiPath = '/srv/a\u202Ab\u202Ec\u2066d\u2069e\u200Ef\u200Fg\u061Ch\u2028i\u2029\u200B\u200C\u200D\u2060\uFEFFj\u00ADk\u034Fl\u180Em\u2061\u2064n\u206A\u206Fo\u{E0001}\u{E007F}🚀.mjs';
    assert.equal(sanitizeDisplayPath(bidiPath), '/srv/abcdefghijklmno🚀.mjs');
  });

  it('verifies fd step-epoch and workspace affinity for heuristic fork candidates and labels Section 1 ancestor turns', (t) => {
    const tmp = mkdtempSync(join(tmpdir(), 'agy-ctx-r8-rehyd-'));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const brainDir = join(tmp, 'brain');
    const dataDir = join(tmp, 'data');
    const envOpts = { env: {}, brainDir, dataDir, deadlineAt: Date.now() + 5000 };
    const mkLines = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;
    const putConv = (cid, rows) => {
      const p = join(brainDir, cid, '.system_generated', 'logs', 'transcript_full.jsonl');
      mkdirSync(join(p, '..'), { recursive: true });
      writeFileSync(p, mkLines(rows), 'utf8');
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

    // Multi-hop R9 hardening: non-adjacent boundary rejection, hop-carried workspaces when child lacks workspace, and monotonic epoch across undated intermediate hop
    const childNonAdj = putConv('child-nonadj-r9', [
      { step_index: 40, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:10:00Z', metadata: { workspace: '/work/proj-main' }, content: 'Non-adjacent check' },
    ]);
    assert.deepEqual(resolveForkAncestors(childNonAdj, [{ cid: 'p-valid-fork', path: validParentPath, min_step: 0, max_step: 9 }], envOpts), []);
    const gpGood = putConv('gp-good-r9', [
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
    // Cached segment with mismatched min_step must fail verifyAncestorList rather than clipping earlier requests
    const badMinRes = resolveForkAncestors(childPath, [{ cid: 'p-valid-fork', path: validParentPath, min_step: 5, max_step: 9 }], envOpts);
    assert.equal(badMinRes[0]?.min_step, 0);
  });

  it('claimGuardCheckpoint and saveGuardState abort and roll back before COMMIT when deadline expires mid-tx', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'agy-ctx-r13-tx-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const brainDir = join(root, 'brain');
    const dataDir = join(root, 'plugin_data');
    mkdirSync(brainDir, { recursive: true });
    const envOpts = { brainDir, dataDir, env: {} };
    const db = openGuardDb(envOpts);
    try {
      const cid = 'conv-r13-tx-expire';
      const mkLateClock = () => {
        let calls = 0;
        return () => {
          calls += 1;
          return calls <= 3 ? 0 : 400;
        };
      };
      const claimLate = claimGuardCheckpoint(db, cid, 5, { checked_offset: 120, active_tokens: 1000 }, { deadlineAt: 500, now: mkLateClock() });
      assert.equal(claimLate.claimed, false);
      assert.equal(claimLate.timed_out, true);
      assert.equal(getGuardState(db, cid), null);

      const seededClaim = claimGuardCheckpoint(db, cid, 1, { checked_offset: 10, active_tokens: 500 });
      assert.equal(seededClaim.claimed, true);
      const saveLate = saveGuardState(
        db,
        cid,
        { last_checkpoint: 1, checked_offset: 999, active_tokens: 9000 },
        { deadlineAt: 500, now: mkLateClock() },
      );
      assert.equal(saveLate.saved, false);
      assert.equal(saveLate.timed_out, true);
      assert.equal(getGuardState(db, cid)?.checked_offset, 10);
    } finally {
      closeGuardDbQuietly(db);
    }
  });

  it('openGuardDb self-heals incomplete guard_state schema missing core columns or PK cleanly', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'agy-ctx-r17-heal-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const brainDir = join(root, 'brain');
    const dataDir = join(root, 'plugin_data');
    mkdirSync(brainDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const brokenDb = new DatabaseSync(join(dataDir, 'guard.sqlite'));
    try {
      brokenDb.exec('CREATE TABLE guard_state (conversation_id TEXT NOT NULL, last_checkpoint INTEGER, checked_offset INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);');
    } finally {
      brokenDb.close();
    }

    const healedDb = openGuardDb({ brainDir, dataDir, env: {} });
    try {
      const claim = claimGuardCheckpoint(healedDb, 'healed-cid', 2, { checked_offset: 50, active_tokens: 100 });
      assert.equal(claim.claimed, true);
      assert.equal(getGuardState(healedDb, 'healed-cid')?.last_checkpoint, 2);
    } finally {
      closeGuardDbQuietly(healedDb);
    }

    // R19: openGuardDb preserves existing checkpoint history when self-healing unexpected NOT NULL / blocker columns
    const blockerDataDir = join(root, 'plugin_data_blocker');
    mkdirSync(blockerDataDir, { recursive: true });
    const blockerDb = new DatabaseSync(join(blockerDataDir, 'guard.sqlite'));
    try {
      blockerDb.exec(`
        CREATE TABLE guard_state (
          conversation_id TEXT PRIMARY KEY, last_checkpoint INTEGER, checked_offset INTEGER NOT NULL DEFAULT 0,
          active_tokens INTEGER NOT NULL DEFAULT 0, warned_tier INTEGER NOT NULL DEFAULT 0,
          compaction_count INTEGER NOT NULL DEFAULT 0, source_file TEXT NOT NULL DEFAULT '',
          source_dev TEXT NOT NULL DEFAULT '', source_ino TEXT NOT NULL DEFAULT '',
          prefix_sha256 TEXT NOT NULL DEFAULT '', fork_ancestors_json TEXT,
          last_notice_json TEXT NOT NULL, updated_at TEXT NOT NULL, extra_blocker TEXT NOT NULL
        );
        INSERT INTO guard_state (
          conversation_id, last_checkpoint, checked_offset, active_tokens, warned_tier, compaction_count,
          source_file, source_dev, source_ino, prefix_sha256, fork_ancestors_json, last_notice_json, updated_at, extra_blocker
        ) VALUES (
          'preserve-cid', 7, 4096, 180000, 1, 2,
          'transcript.jsonl', '1', '2', 'abc', '[]', '{}', '2026-12-01T10:00:00Z', 'blocked'
        );
      `);
    } finally {
      blockerDb.close();
    }
    const healedBlockerDb = openGuardDb({ brainDir, dataDir: blockerDataDir, env: {} });
    try {
      const preserved = getGuardState(healedBlockerDb, 'preserve-cid');
      assert.equal(preserved?.last_checkpoint, 7);
      assert.equal(preserved?.checked_offset, 4096);
      assert.equal(preserved?.active_tokens, 180000);
      assert.equal(preserved?.warned_tier, 1);
      assert.equal(preserved?.compaction_count, 2);
      const reclaim = claimGuardCheckpoint(healedBlockerDb, 'preserve-cid', 7, { checked_offset: 5000, active_tokens: 190000 });
      assert.equal(reclaim.claimed, false);
      const claim = claimGuardCheckpoint(healedBlockerDb, 'blocker-healed-cid', 3, { checked_offset: 75, active_tokens: 200 });
      assert.equal(claim.claimed, true);
      assert.equal(getGuardState(healedBlockerDb, 'blocker-healed-cid')?.last_checkpoint, 3);
      const saveNullNotice = saveGuardState(healedBlockerDb, 'blocker-healed-cid', {
        last_checkpoint: 3,
        checked_offset: 75,
        active_tokens: 200,
        last_notice: null,
      });
      assert.equal(saveNullNotice.saved, true);
    } finally {
      closeGuardDbQuietly(healedBlockerDb);
    }

    // R20: conversation_id INTEGER PRIMARY KEY self-heals to TEXT PRIMARY KEY, and multi-root brain overlap blocks openGuardDb
    const intPkDataDir = join(root, 'plugin_data_int_pk');
    mkdirSync(intPkDataDir, { recursive: true });
    const intPkDb = new DatabaseSync(join(intPkDataDir, 'guard.sqlite'));
    try {
      intPkDb.exec(`
        CREATE TABLE guard_state (
          conversation_id INTEGER PRIMARY KEY, last_checkpoint INTEGER, checked_offset INTEGER NOT NULL DEFAULT 0,
          active_tokens INTEGER NOT NULL DEFAULT 0, warned_tier INTEGER NOT NULL DEFAULT 0,
          compaction_count INTEGER NOT NULL DEFAULT 0, source_file TEXT NOT NULL DEFAULT '',
          source_dev TEXT NOT NULL DEFAULT '', source_ino TEXT NOT NULL DEFAULT '',
          prefix_sha256 TEXT NOT NULL DEFAULT '', fork_ancestors_json TEXT,
          last_notice_json TEXT, updated_at TEXT NOT NULL
        );
        INSERT INTO guard_state (
          conversation_id, last_checkpoint, checked_offset, active_tokens, warned_tier, compaction_count, updated_at
        ) VALUES (123, 5, 1024, 50000, 1, 1, '2026-12-01T10:00:00Z');
      `);
    } finally {
      intPkDb.close();
    }
    const healedIntDb = openGuardDb({ brainDir, dataDir: intPkDataDir, env: {} });
    try {
      assert.equal(getGuardState(healedIntDb, '123')?.last_checkpoint, 5);
      const claimInt = claimGuardCheckpoint(healedIntDb, 'int-pk-healed-cid', 1, { checked_offset: 25, active_tokens: 50 });
      assert.equal(claimInt.claimed, true);
      assert.equal(getGuardState(healedIntDb, 'int-pk-healed-cid')?.last_checkpoint, 1);
    } finally {
      closeGuardDbQuietly(healedIntDb);
    }

    const appBrainSub = join(root, 'app-data-alt', 'brain', 'guard-overlap');
    mkdirSync(appBrainSub, { recursive: true });
    assert.throws(
      () => openGuardDb({ env: { AGY_CONTEXT_BRAIN_DIR: brainDir, ANTIGRAVITY_APP_DATA_DIR: join(root, 'app-data-alt'), AGY_CONTEXT_DATA_DIR: appBrainSub } }),
      (err) => err?.code === 'CACHE_BRAIN_OVERLAP',
    );

    // R23: sendDesktopNotice suppresses mixed-case POSIX and Windows Antigravity-CLI transcript paths
    assert.equal(sendDesktopNotice('t', 's', 'b', {}, { transcriptPath: '/tmp/Antigravity-CLI/brain/c1/transcript.jsonl' }), false);
    assert.equal(sendDesktopNotice('t', 's', 'b', {}, { transcriptPath: ['C:', 'Users', 'u', '.gemini', 'Antigravity-CLI', 'brain', 'c1', 'transcript.jsonl'].join('\\') }), false);

    // R25: guard.sqlite hardlink rejection leaves Brain files untouched
    const hlBrainDir = join(root, 'hl-guard-brain');
    const hlLogsDir = join(hlBrainDir, 'hl-cid', '.system_generated', 'logs');
    mkdirSync(hlLogsDir, { recursive: true });
    const hlTarget = join(hlLogsDir, 'transcript.jsonl');
    writeFileSync(hlTarget, 'GUARD_BRAIN_KEEP\n', 'utf8');
    chmodSync(hlTarget, 0o644);
    const hlTargetMode = statSync(hlTarget).mode & 0o777;
    const hlGuardData = join(root, 'hl-guard-data');
    mkdirSync(hlGuardData, { recursive: true });
    linkSync(hlTarget, join(hlGuardData, 'guard.sqlite'));
    assert.throws(() => openGuardDb({ brainDir: hlBrainDir, dataDir: hlGuardData, env: {} }), err => err?.code === 'HARDLINK_NOT_ALLOWED');
    assert.equal(readFileSync(hlTarget, 'utf8'), 'GUARD_BRAIN_KEEP\n');
    assert.equal(statSync(hlTarget).mode & 0o777, hlTargetMode);

    // R25: lagging transcript_full.jsonl defers checkpoint claiming until full log catches up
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

    // R25: sendDesktopNotice attaches child error listener before unref()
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

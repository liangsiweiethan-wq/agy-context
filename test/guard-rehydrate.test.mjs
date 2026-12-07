import assert from 'node:assert/strict';
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { runGuardHook } from '../src/guard/cli.mjs';
import {
  DEFAULT_REANCHOR_NOTE,
  LEGACY_MARKER_PREFIX,
  MARKER_PREFIX,
  MAX_INJECT_BYTES,
  POST_COMPACT_REANCHOR_HEADING,
  loadLocalReanchorNote,
  sanitizeDisplayPath,
  scanTranscript,
} from '../src/guard/rehydrate.mjs';
import {
  assertNoMetadata,
  createNotifySpy,
  readPersistedGuardState,
} from './helpers/guard-fixtures.mjs';
import { appendJsonl, makeTempDir, writeJsonl } from './helpers/sandbox.mjs';

describe('guard rehydration, byte cap, overrides, idempotency & path sanitization', () => {
  it('1. Fresh CHECKPOINT triggers lean <=12KB rehydration with zero metadata property and single desktop notice', (t) => {
    const tmp = makeTempDir(t, 'agy-ctx-guard-');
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
      if (i === 3) text = '好';
      if (i === 4) text = 'A'.repeat(700);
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

    assert.deepEqual(runGuardHook(payload, env, spy.deps), {});
    assert.equal(spy.notices.length, 1);

    appendJsonl(tpath, [
      { step_index: step++, type: 'USER_INPUT', content: '<USER_REQUEST>\ncontinue\n</USER_REQUEST>' },
      { step_index: step++, type: 'PLANNER_RESPONSE', input_tokens: 2000, cache_read_tokens: 40000 },
    ]);
    assert.deepEqual(runGuardHook(payload, env, spy.deps), {});
    assert.equal(spy.notices.length, 1);
  });

  it('2. Stale CHECKPOINT on first run does not inject retroactively', (t) => {
    const tmp = makeTempDir(t, 'agy-ctx-guard-');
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

  it('5. 12KB hard byte-cap truncation always preserves Section 5 Post-Compact State Anchor', (t) => {
    const tmp = makeTempDir(t, 'agy-ctx-guard-');
    const brainDir = join(tmp, 'brain');
    const tpath = join(brainDir, 'cid-cap', '.system_generated', 'logs', 'transcript.jsonl');
    const dataDir = join(tmp, 'plugin_data');
    const spy = createNotifySpy();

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

  it('8. Supports custom reanchor.local.md override with symlink/size guards vs neutral default', (t) => {
    const tmp = makeTempDir(t, 'agy-ctx-guard-');
    const dataDir = join(tmp, 'plugin_data');
    mkdirSync(dataDir, { recursive: true });

    assert.equal(loadLocalReanchorNote({ dataDir }), DEFAULT_REANCHOR_NOTE);

    const localFile = join(dataDir, 'reanchor.local.md');
    writeFileSync(localFile, '  Custom local anchor: preserve verification checklist and branch invariants.  \n', 'utf8');
    assert.equal(
      loadLocalReanchorNote({ dataDir }),
      'Custom local anchor: preserve verification checklist and branch invariants.',
    );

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

    writeFileSync(localFile, 'Z'.repeat(2100), 'utf8');
    assert.equal(loadLocalReanchorNote({ dataDir }), DEFAULT_REANCHOR_NOTE);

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

  it('9. Honors both v1 and v2 rehydration markers and sanitizes control, ANSI, bidi & tag-block paths', (t) => {
    const tmp = makeTempDir(t, 'agy-ctx-guard-');
    const brainDir = join(tmp, 'brain');
    const dataDir = join(tmp, 'plugin_data');
    const env = {
      ...process.env,
      AGY_CONTEXT_BRAIN_DIR: brainDir,
      AGY_CONTEXT_DATA_DIR: dataDir,
      AGY_CONTEXT_NO_NOTIFY: '1',
    };
    const spy = createNotifySpy();

    for (const [idx, prefix] of [['v1', LEGACY_MARKER_PREFIX], ['v2', MARKER_PREFIX]]) {
      const tpath = join(tmp, 'brain', `cid-idem-${idx}`, '.system_generated', 'logs', 'transcript.jsonl');
      writeJsonl(tpath, [
        { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nInitial request\n</USER_REQUEST>' },
        { step_index: 1, type: 'CHECKPOINT', content: 'cp' },
        { step_index: 2, type: 'SYSTEM_MESSAGE', content: `${prefix} | checkpoint=1 | compactions=1]\nalready injected` },
      ]);
      assert.equal(scanTranscript(tpath, {}).already_marked_cp, 1);
      assert.deepEqual(runGuardHook(JSON.stringify({ conversationId: `cid-idem-${idx}`, transcriptPath: tpath }), env, spy.deps), {});
    }
    assert.equal(spy.notices.length, 0);

    const dirtyPath = '/srv/projects/app/\u001b[31mred\u001b[0m\r\n`rm -rf`\u0007/file.mjs';
    assert.equal(sanitizeDisplayPath(dirtyPath), '/srv/projects/app/redrm -rf/file.mjs');
    const clamped = sanitizeDisplayPath(`/srv/${'🚀'.repeat(200)}`);
    assert.ok(clamped.length <= 260);
    assert.ok(clamped.endsWith('...'));
    assert.equal(clamped.includes('\uFFFD'), false);

    const sanTpath = join(brainDir, 'cid-sanitize', '.system_generated', 'logs', 'transcript.jsonl');
    writeJsonl(sanTpath, [
      { step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nSanitize path test\n</USER_REQUEST>' },
      { step_index: 1, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: dirtyPath } }] },
      { step_index: 2, type: 'CHECKPOINT', content: 'cp' },
    ]);
    const out = runGuardHook(JSON.stringify({ conversationId: 'cid-sanitize', transcriptPath: sanTpath }), env, spy.deps);
    const msg = out.injectSteps[0].systemMessage.systemMessage;
    assert.ok(msg.includes('- `/srv/projects/app/redrm -rf/file.mjs`'));
    assert.equal(msg.includes('\u001b'), false);
    assert.equal(msg.includes('`rm -rf`'), false);

    const bidiPath = '/srv/a\u202Ab\u202Ec\u2066d\u2069e\u200Ef\u200Fg\u061Ch\u2028i\u2029\u200B\u200C\u200D\u2060\uFEFFj\u00ADk\u034Fl\u180Em\u2061\u2064n\u206A\u206Fo\u{E0001}\u{E007F}🚀.mjs';
    assert.equal(sanitizeDisplayPath(bidiPath), '/srv/abcdefghijklmno🚀.mjs');
  });
});

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { MAX_RESPONSE_BYTES } from '../src/core/config.mjs';
import { fitPayloadToByteLimit } from '../src/core/budget.mjs';
import { searchTranscripts } from '../src/search/fts.mjs';
import { getTranscriptTimeline, readTranscriptSteps } from '../src/search/read.mjs';
import { compileSafeRegex, resetRegexWorkerForTests, runRegexScanOffThread } from '../src/search/regex-guard.mjs';
import { expandTermSynonyms } from '../src/search/synonyms.mjs';
import {
  buildExpandedQueryPlan,
  buildRelaxedQueryPlan,
  extractCjkBigrams,
  parseSearchQueryPlan,
  segmentCjkForFts,
} from '../src/search/tokenizer.mjs';

function makeSandbox(t, prefix = 'agy-ctx-sr-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const brainDir = join(root, 'brain');
  const dataDir = join(root, 'plugin_data');
  mkdirSync(brainDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  t.after(() => {
    resetRegexWorkerForTests?.();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, brainDir, dataDir, envOpts: { brainDir, dataDir } };
}

function writeTranscript(brainDir, convId, records, mtimeSec = null) {
  const logsDir = join(brainDir, convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const filePath = join(logsDir, 'transcript_full.jsonl');
  writeFileSync(filePath, `${records.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8');
  if (mtimeSec !== null) {
    utimesSync(filePath, mtimeSec, mtimeSec);
  }
  return filePath;
}

describe('search, tokenizer, regex preemption, batch read & timeline contracts', () => {
  it('supports English, code identifiers, CJK 2-gram/3+ char/single char, Kana/Hangul, and no-space mixed matching', async (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-cjk-en';

    assert.ok(segmentCjkForFts('我们使用SQLite数据库').includes('SQLite'));
    assert.ok(extractCjkBigrams('增量索引').includes('增量'));

    writeTranscript(brainDir, convId, [
      {
        step_index: 0,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:00:00Z',
        content: 'Fix ECONNREFUSED in src/auth/token-store.mjs using byte_offset alignment.',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:01:00Z',
        content: '我们在系统中实现了增量索引与压缩策略，修复了ECONNREFUSED错误。',
      },
      {
        step_index: 2,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:02:00Z',
        content: '请不要跨标点误命中：甲乙，乙丙。只有單独的 禅 字。',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:03:00Z',
        content: '日本語のコーヒーサーバー設定と한국어인덱스テストを確認しました。',
      },
    ]);

    const codeHit = await searchTranscripts({ conversation_id: convId, query: 'src/auth/token-store.mjs' }, envOpts);
    assert.deepEqual(codeHit.hits.map(h => h.step_index), [0]);

    const mixedHit = await searchTranscripts({ conversation_id: convId, query: 'ECONNREFUSED错误' }, envOpts);
    assert.deepEqual(mixedHit.hits.map(h => h.step_index), [1]);

    const cjk2Hit = await searchTranscripts({ conversation_id: convId, query: '压缩' }, envOpts);
    assert.deepEqual(cjk2Hit.hits.map(h => h.step_index), [1]);

    const cjk4Hit = await searchTranscripts({ conversation_id: convId, query: '增量索引' }, envOpts);
    assert.deepEqual(cjk4Hit.hits.map(h => h.step_index), [1]);

    // Cross-punctuation "甲乙，乙丙" must NOT match contiguous "甲乙丙"
    const punctGuard = await searchTranscripts({ conversation_id: convId, query: '甲乙丙', expand: false }, envOpts);
    assert.equal(punctGuard.total_matches, 0);

    const singleChar = await searchTranscripts({ conversation_id: convId, query: '禅', expand: false }, envOpts);
    assert.deepEqual(singleChar.hits.map(h => h.step_index), [2]);

    const kanaHit = await searchTranscripts({ conversation_id: convId, query: 'コーヒーサーバー', expand: false }, envOpts);
    assert.deepEqual(kanaHit.hits.map(h => h.step_index), [3]);

    const hangulHit = await searchTranscripts({ conversation_id: convId, query: '인덱스', expand: false }, envOpts);
    assert.deepEqual(hangulHit.hits.map(h => h.step_index), [3]);
  });

  it('supports explicit uppercase OR (up to 8 branches) and 3-stage exact -> expanded -> relaxed fallback', async (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-or-3stage';

    const manyOr = Array.from({ length: 10 }, (_, i) => `term${i}`).join(' OR ');
    const plan = parseSearchQueryPlan(manyOr);
    assert.equal(plan.branches_truncated, true);
    assert.equal(plan.branches.length, 8);
    assert.ok(expandTermSynonyms('压缩').length >= 1);
    assert.ok(buildExpandedQueryPlan(parseSearchQueryPlan('压缩')).branches.length >= 1);
    assert.ok(buildRelaxedQueryPlan(parseSearchQueryPlan('the missing compaction')).branches.length >= 1);

    writeTranscript(brainDir, convId, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Investigate compaction memory pressure.' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: 'Handled rate-limit retries cleanly.' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:02:00Z', content: 'Resolved alpha_only and beta_only flags.' },
    ]);

    // Explicit uppercase OR matches both branches; quoted OR and lowercase or stay literal
    const orRes = await searchTranscripts({ conversation_id: convId, query: 'alpha_only OR beta_only' }, envOpts);
    assert.equal(orRes.match_mode, 'exact');
    assert.deepEqual(orRes.hits.map(h => h.step_index), [2]);

    const quotedOr = parseSearchQueryPlan('"alpha_only OR beta_only"');
    assert.equal(quotedOr.branches.length, 1);
    const lowerOr = parseSearchQueryPlan('alpha_only or beta_only');
    assert.equal(lowerOr.branches.length, 1);
    const literalOps = parseSearchQueryPlan('"NOT AND OR"');
    assert.equal(literalOps.branches.length, 1);

    // Stage 2 synonym expansion: query Chinese "压缩" -> finds English "compaction"
    const expRes = await searchTranscripts({ conversation_id: convId, query: '压缩' }, envOpts);
    assert.equal(expRes.match_mode, 'expanded');
    assert.deepEqual(expRes.hits.map(h => h.step_index), [0]);
    assert.ok(Array.isArray(expRes.expanded_terms) && expRes.expanded_terms.length >= 1);

    // Stage 3 relaxed: stopword + multi-term where one word doesn't exist
    const relRes = await searchTranscripts({ conversation_id: convId, query: 'the nonexistent_xyz retries' }, envOpts);
    assert.equal(relRes.match_mode, 'relaxed');
    assert.deepEqual(relRes.hits.map(h => h.step_index), [1]);

    // 0 hits across all stages reports match_mode: 'exact'
    const zeroRes = await searchTranscripts({ conversation_id: convId, query: 'totally_absent_zzz_token' }, envOpts);
    assert.equal(zeroRes.total_matches, 0);
    assert.equal(zeroRes.match_mode, 'exact');
  });

  it('supports conversation_ids batch array, wildcard "*" with exclude_conversation_id, and global BM25 ranking', async (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const baseSec = 1_764_600_000;

    writeTranscript(
      brainDir,
      'conv-a',
      [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T09:00:00Z', content: 'Active Workspaces: /srv/app\n<USER_REQUEST>\nGLOBAL_NEEDLE once\n</USER_REQUEST>' },
      ],
      baseSec + 10,
    );
    writeTranscript(
      brainDir,
      'conv-b',
      [
        { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: 'GLOBAL_NEEDLE GLOBAL_NEEDLE GLOBAL_NEEDLE dense hit' },
      ],
      baseSec + 20,
    );
    writeTranscript(
      brainDir,
      'conv-self',
      [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T11:00:00Z', content: 'GLOBAL_NEEDLE inside excluded active session' },
      ],
      baseSec + 30,
    );

    const arraySearch = await searchTranscripts(
      { conversation_ids: ['conv-a', 'conv-b'], query: 'GLOBAL_NEEDLE', sort: 'relevance' },
      envOpts,
    );
    assert.equal(arraySearch.cross_session, true);
    assert.equal(arraySearch.sessions_searched, 2);
    assert.equal(arraySearch.hits[0].conversation_id, 'conv-b');

    const wildcardSearch = await searchTranscripts(
      {
        conversation_id: '*',
        exclude_conversation_id: 'conv-self',
        query: 'GLOBAL_NEEDLE',
      },
      envOpts,
    );
    assert.equal(wildcardSearch.cross_session, true);
    assert.equal(wildcardSearch.hits.some(h => h.conversation_id === 'conv-self'), false);
    assert.deepEqual(
      wildcardSearch.hits.map(h => h.conversation_id).sort(),
      ['conv-a', 'conv-b'],
    );
  });

  it('rejects ReDoS patterns statically and preempts backtracking safely in Worker via injectable deadline_ms', async (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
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

    // Seed many rows and run regex with an injectable tight deadline_ms to test deterministic worker preemption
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

    // Direct worker scan preserves real step_index across >25-row chunks and enforces single deadlineAt from cold state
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

  it('supports batch ctx_read modes, role/clean_user/include_system filters, ctx_timeline kinds, and <=4096B byte cap', async (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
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

    // clean_user: true strips XML boilerplate; clean_user: false keeps raw XML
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

    // Batch ranges with include_system: false skips step 1 & step 3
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

    // around_step + role filter
    const readAround = await readTranscriptSteps(
      { conversation_id: convId, around_step: 2, window: 1, role: 'assistant' },
      envOpts,
    );
    assert.deepEqual(readAround.steps.map(s => s.step_index), [2]);

    // Mixed selection mode throws INVALID_ARGUMENT
    assert.throws(
      () => readTranscriptSteps({ conversation_id: convId, start_step: 0, end_step: 1, around_step: 1 }, envOpts),
      err => err && err.code === 'INVALID_ARGUMENT',
    );

    // >50 steps pagination with start_step + end_step returns next_step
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

    // Timeline kinds: checkpoints, files, user, all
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

    // Budget packer strictly <= 4096 UTF-8 bytes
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
    const dualRoot = mkdtempSync(join(tmpdir(), 'agy-ctx-sr-dual-'));
    t.after(() => rmSync(dualRoot, { recursive: true, force: true }));
    const desktopRoot = join(dualRoot, 'desktop-brain');
    const cliRoot = join(dualRoot, 'cli-brain');
    const dataDir = join(dualRoot, 'plugin_data');
    mkdirSync(desktopRoot, { recursive: true });
    mkdirSync(cliRoot, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const dualOpts = {
      brainRoots: [
        { kind: 'desktop', dir: desktopRoot },
        { kind: 'cli', dir: cliRoot },
      ],
      dataDir,
    };

    const sharedCid = 'shared-source-cid';
    writeTranscript(desktopRoot, sharedCid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>\nDesktop exclusive turn\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: 'Desktop response body' },
    ]);
    writeTranscript(cliRoot, sharedCid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T11:00:00Z', content: '<USER_REQUEST>\nCLI exclusive turn\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T11:01:00Z', content: 'CLI response body' },
    ]);

    // Warm index with desktop source
    const deskRead = await readTranscriptSteps({ conversation_id: sharedCid, source: 'desktop', start_step: 0, end_step: 1 }, dualOpts);
    assert.equal(deskRead.partial, false);
    assert.equal(deskRead.timed_out, false);
    assert.equal(deskRead.skipped_large, false);
    assert.ok(deskRead.steps[0].content.includes('Desktop exclusive turn'));

    // Switching to source='cli' on timeout must NOT leak cached desktop steps, and propagates partial/timed_out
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

    // Normal source='cli' returns strictly CLI steps
    const cliRead = await readTranscriptSteps({ conversation_id: sharedCid, source: 'cli', start_step: 0, end_step: 1 }, dualOpts);
    assert.equal(cliRead.partial, false);
    assert.ok(cliRead.steps[0].content.includes('CLI exclusive turn'));
    const cliTl = await getTranscriptTimeline({ conversation_id: sharedCid, source: 'cli', kind: 'user' }, dualOpts);
    assert.equal(cliTl.entries.length, 1);
    assert.ok(cliTl.entries[0].summary.includes('CLI exclusive turn'));

    // skipped_large propagation on cold large transcript in both ctx_read and ctx_timeline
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

    // R23: when a newly preferred Desktop transcript supersedes cached CLI steps under source='all',
    // rebuild timeout or skipped_large must withhold stale CLI rows from read, timeline, and search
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

    // R24: same-file rewrite+grow timeout during prefix verification must withhold unverified stale cache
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

  it('enforces R3 source isolation in ctx_search (FTS + regex) and rejects empty character classes in compileSafeRegex', async (t) => {
    for (const badClass of ['[]', '[^]', '[^](a+)+$', '[](a+)+$']) {
      assert.throws(
        () => compileSafeRegex(badClass),
        err => err && err.code === 'INVALID_REGEX',
        `Expected INVALID_REGEX for ${badClass}`,
      );
    }

    const dualRoot = mkdtempSync(join(tmpdir(), 'agy-ctx-sr-r3-'));
    t.after(() => rmSync(dualRoot, { recursive: true, force: true }));
    const desktopRoot = join(dualRoot, 'desktop-brain');
    const cliRoot = join(dualRoot, 'cli-brain');
    const dataDir = join(dualRoot, 'plugin_data');
    mkdirSync(desktopRoot, { recursive: true });
    mkdirSync(cliRoot, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const dualOpts = {
      brainRoots: [
        { kind: 'desktop', dir: desktopRoot },
        { kind: 'cli', dir: cliRoot },
      ],
      dataDir,
    };

    const sharedCid = 'shared-search-r3';
    writeTranscript(desktopRoot, sharedCid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Desktop unique alpha_token' },
    ]);
    writeTranscript(cliRoot, sharedCid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T11:00:00Z', content: 'CLI unique beta_token' },
    ]);

    // Warm desktop copy first so index.sqlite holds cached desktop steps
    const deskFts = await searchTranscripts({ conversation_id: sharedCid, source: 'desktop', query: 'alpha_token', mode: 'fts' }, dualOpts);
    assert.equal(deskFts.hits.length, 1);

    // Querying source='cli' must isolate FTS & regex across single, array, and '*' searches
    const cliFts = await searchTranscripts({ conversation_id: sharedCid, source: 'cli', query: 'alpha_token', mode: 'fts' }, dualOpts);
    assert.equal(cliFts.hits.length, 0);
    const cliRegex = await searchTranscripts({ conversation_ids: [sharedCid], source: 'cli', query: 'alpha_token', mode: 'regex' }, dualOpts);
    assert.equal(cliRegex.hits.length, 0);
    const cliRegexHit = await searchTranscripts({ conversation_id: '*', source: 'cli', query: 'beta_token', mode: 'regex' }, dualOpts);
    assert.equal(cliRegexHit.hits.length, 1);
    assert.ok(cliRegexHit.hits[0].snippet.includes('beta_token'));
  });

  it('enforces R4 MAX_REGEX_SCAN_ROWS (2000) and MAX_REGEX_SCAN_CHARS (2000000) partial caps cleanly', async (t) => {
    const { brainDir, envOpts } = makeSandbox(t, 'agy-ctx-r4-regexcap-');

    // 1. 2005 rows exceeds MAX_REGEX_SCAN_ROWS (2000) -> partial: true (while <=2000 -> partial: false)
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

    // 2. 135 rows * 15,500 chars (~2.09M chars) exceeds MAX_REGEX_SCAN_CHARS (2,000,000) -> partial: true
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

    // 3. R5 oversized first row (>2,000,000 chars with embedded \0) returns partial: true with 0 matches (no first-row exemption) and NUL-safe chars
    const nulStepCid = 'conv-r5-nul-oversized';
    writeTranscript(brainDir, nulStepCid, [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T12:00:00Z', content: 'TINY_NUL_ANCHOR' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T12:01:00Z', content: 'GIANT_ANCHOR' },
    ]);
    await searchTranscripts({ conversation_id: nulStepCid, query: 'TINY_NUL_ANCHOR', mode: 'fts' }, envOpts);

    const { openIndexDb, closeDbQuietly } = await import('../src/index/db.mjs');
    const { db } = openIndexDb(envOpts);
    try {
      const tinyNulText = `TINY_NUL_ANCHOR \0${'N'.repeat(500)}`;
      db.prepare('UPDATE steps SET raw_text = ?, fts_text = ? WHERE conversation_id = ? AND step_index = 0').run(tinyNulText, tinyNulText, nulStepCid);
      const r0Id = db.prepare('SELECT id FROM steps WHERE conversation_id = ? AND step_index = 0').get(nulStepCid).id;
      db.prepare('DELETE FROM steps_fts WHERE rowid = ?').run(r0Id);
      db.prepare('INSERT INTO steps_fts(rowid, raw_text, cjk_bigrams) VALUES (?, ?, ?)').run(r0Id, 'TINY_NUL_ANCHOR', '');

      // Make step 0 tiny and step 1 > 2,000,000 chars; regex order is s.id DESC so step 1 is the VERY FIRST row inspected!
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

    // 4. Nested quantified alternation regex rejection and NUL-safe ctx_timeline chars parity with ctx_read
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

  it('enforces R25 explicit conversation_ids withholding on timeout and snapshot consistency across source=all reads', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'agy-ctx-r25-sr-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const desktopRoot = join(root, 'desktop');
    const cliRoot = join(root, 'cli');
    const dataDir = join(root, 'plugin_data');
    mkdirSync(desktopRoot, { recursive: true });
    mkdirSync(cliRoot, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    const dualOpts = {
      brainRoots: [
        { kind: 'desktop', dir: desktopRoot },
        { kind: 'cli', dir: cliRoot },
      ],
      dataDir,
    };

    const arrCid = 'r25-arr-timeout';
    writeTranscript(desktopRoot, arrCid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T08:00:00Z', content: 'Array withhold target alpha' },
    ]);
    const arrWithheld = await searchTranscripts({ conversation_ids: [arrCid], query: 'withhold' }, { ...dualOpts, deadlineAt: 0 });
    assert.equal(arrWithheld.ok, false);
    assert.equal(arrWithheld.reason, 'TIMED_OUT');
    assert.equal(arrWithheld.partial, true);
    assert.equal(arrWithheld.sessions_searched, 0);
    assert.deepEqual(arrWithheld.hits, []);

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

    // R26: explicit source='all' overrides narrower envOpts.source='cli'
    const allOverCli = await searchTranscripts({ conversation_id: snapCid, source: 'all', query: 'Desktop snapshot' }, { ...dualOpts, source: 'cli' });
    assert.equal(allOverCli.ok, true);
    assert.equal(allOverCli.hits.length, 2);

    // R26: post-sync timeout before FTS branch execution withholds results (ok: false, sessions_searched: 0)
    const { syncConversationSteps } = await import('../src/index/sync.mjs');
    const postTimeoutCid = 'r26-post-sync-timeout';
    writeTranscript(desktopRoot, postTimeoutCid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T11:00:00Z', content: 'Pre-synced FTS target token' },
    ]);
    const { openIndexDb, closeDbQuietly } = await import('../src/index/db.mjs');
    const preOpen = openIndexDb(dualOpts);
    try { syncConversationSteps(preOpen.db, postTimeoutCid, { ...dualOpts, source: 'desktop' }); }
    finally { closeDbQuietly(preOpen.db); }

    const { DatabaseSync } = await import('node:sqlite');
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

    const origNow = Date.now;
    let syncNowCalls = 0;
    const baseMs = origNow();
    Date.now = () => {
      syncNowCalls += 1;
      return syncNowCalls <= 6 ? baseMs : baseMs + 10_000;
    };
    try {
      const postSyncTimed = await searchTranscripts({ conversation_id: postTimeoutCid, query: 'synced' }, { ...dualOpts, deadlineAt: baseMs + 5000 });
      assert.equal(postSyncTimed.ok, false);
      assert.equal(postSyncTimed.reason, 'TIMED_OUT');
      assert.equal(postSyncTimed.sessions_searched, 0);
      assert.equal(postSyncTimed.partial, true);
    } finally {
      Date.now = origNow;
    }
  });
});

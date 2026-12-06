import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CONVERSATION_ID_RE,
  PLUGIN_ID,
  assertCacheOutsideBrainDir,
  ensurePrivateCacheDir,
  resolveBrainDir,
  resolveCacheDbPath,
  resolveCacheDir,
  resolveDataDir,
  resolveTranscriptSource,
  validateConversationId,
} from '../src/paths.mjs';
import {
  extractCjkBigrams,
  extractHighlightTerms,
  segmentCjkForFts,
  tokenizeSearchQuery,
} from '../src/tokenizer.mjs';
import {
  extractReferencedFiles,
  normalizeStepRecord,
  parseJsonlBuffer,
  parseJsonlFd,
} from '../src/extractor.mjs';
import {
  getTranscriptTimeline,
  readTranscriptSteps,
  searchTranscript,
  syncConversationIndex,
} from '../src/store.mjs';
import {
  MAX_RESPONSE_BYTES,
  TOOL_DEFINITIONS,
  executeToolCall,
} from '../src/tools.mjs';
import {
  checkNodeEnvironment,
  installPlugin,
} from '../scripts/install.mjs';
import { uninstallPlugin } from '../scripts/uninstall.mjs';
import { runPrivacyScan } from '../scripts/privacy-scan.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function makeSandbox(t, prefix = 'agy-ts-test-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const brainDir = join(root, 'brain');
  const dataDir = join(root, 'plugin_data');
  mkdirSync(brainDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return { root, brainDir, dataDir, envOpts: { brainDir, dataDir } };
}

function writeConversationLog(brainDir, conversationId, filename, linesOrText) {
  const logsDir = join(brainDir, conversationId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const filePath = join(logsDir, filename);
  const content = Array.isArray(linesOrText)
    ? `${linesOrText.map(item => (typeof item === 'string' ? item : JSON.stringify(item))).join('\n')}\n`
    : linesOrText;
  writeFileSync(filePath, content, 'utf8');
  return { logsDir, filePath, content };
}

function trySymlink(target, linkPath, type) {
  try {
    symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (process.platform === 'win32' && err && (err.code === 'EPERM' || err.code === 'EACCES')) {
      return false;
    }
    throw err;
  }
}

// ============================================================================
// 1. Incremental Byte-Offset Append & Strictly Read-Only Source Access
// ============================================================================
describe('1. Incremental Byte-Offset Append & Read-Only Source Access', () => {
  it('syncs incrementally on append without touching source mtime or contents', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-test-001';

    const initialRecords = [
      {
        step_index: 0,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:00:00Z',
        content: 'Initial architecture note mentioning alpha_token_v1.',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:00:05Z',
        content: 'Confirmed alpha_token_v1 design.',
      },
    ];

    const { logsDir, filePath, content: initialText } = writeConversationLog(
      brainDir,
      convId,
      'transcript_full.jsonl',
      initialRecords,
    );
    const initialStat = statSync(filePath);

    const firstSync = syncConversationIndex(convId, envOpts);
    assert.equal(firstSync.ok, true);
    assert.equal(firstSync.found, true);
    assert.equal(firstSync.sourceFile, 'transcript_full.jsonl');
    assert.equal(firstSync.byteOffset, Buffer.byteLength(initialText, 'utf8'));
    assert.equal(firstSync.totalSteps, 2);
    assert.equal(firstSync.addedSteps, 2);
    assert.equal(firstSync.rebuilt, true);

    // Second sync with unchanged file does zero work
    const noopSync = syncConversationIndex(convId, envOpts);
    assert.equal(noopSync.ok, true);
    assert.equal(noopSync.addedSteps, 0);
    assert.equal(noopSync.rebuilt, false);
    assert.equal(noopSync.byteOffset, firstSync.byteOffset);

    // Append new lines
    const appendedLines = [
      {
        step_index: 2,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:01:00Z',
        content: 'Follow-up check for beta_token_v2.',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:01:05Z',
        content: 'Implemented beta_token_v2 handler.',
      },
    ];
    const appendedText = `${appendedLines.map(r => JSON.stringify(r)).join('\n')}\n`;
    const fullUpdatedText = initialText + appendedText;
    writeFileSync(filePath, fullUpdatedText, 'utf8');
    const updatedStat = statSync(filePath);

    const secondSync = syncConversationIndex(convId, envOpts);
    assert.equal(secondSync.ok, true);
    assert.equal(secondSync.rebuilt, false);
    assert.equal(secondSync.addedSteps, 2);
    assert.equal(secondSync.totalSteps, 4);
    assert.equal(secondSync.byteOffset, Buffer.byteLength(fullUpdatedText, 'utf8'));

    // Both old and new steps are searchable
    const oldHit = searchTranscript(convId, 'alpha_token_v1', {}, envOpts);
    assert.equal(oldHit.ok, true);
    assert.equal(oldHit.hits.length, 2);

    const newHit = searchTranscript(convId, 'beta_token_v2', {}, envOpts);
    assert.equal(newHit.ok, true);
    assert.equal(newHit.hits.length, 2);

    // Source file mtime, size, contents, and logsDir listing remain untouched
    const finalStat = statSync(filePath);
    assert.equal(finalStat.mtimeMs, updatedStat.mtimeMs);
    assert.equal(finalStat.size, updatedStat.size);
    assert.notEqual(initialStat.size, finalStat.size);
    assert.equal(readFileSync(filePath, 'utf8'), fullUpdatedText);
    assert.deepEqual(readdirSync(logsDir), ['transcript_full.jsonl']);
  });
});

// ============================================================================
// 2. Fallback (transcript.jsonl -> transcript_full.jsonl) & Auto-Rebuild
// ============================================================================
describe('2. Transcript Source Fallback & Upgrade Rebuild', () => {
  it('falls back to transcript.jsonl when transcript_full.jsonl is absent, then rebuilds on upgrade', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-test-002';

    const fallbackRecords = [
      {
        step_index: 0,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:00:00Z',
        content: 'Check FALLBACK_ONLY_MARKER in compact log.',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:00:05Z',
        content: 'Read config file.',
        tool_calls: [
          {
            name: 'read_file',
            args: JSON.stringify({ Path: 'src/fallback-config.mjs' }),
          },
        ],
      },
    ];
    writeConversationLog(brainDir, convId, 'transcript.jsonl', fallbackRecords);

    const syncFallback = syncConversationIndex(convId, envOpts);
    assert.equal(syncFallback.ok, true);
    assert.equal(syncFallback.sourceFile, 'transcript.jsonl');
    assert.equal(syncFallback.totalSteps, 2);

    const fallbackSearch = searchTranscript(convId, 'FALLBACK_ONLY_MARKER', {}, envOpts);
    assert.equal(fallbackSearch.hits.length, 1);
    assert.deepEqual(fallbackSearch.hits[0].files, []);

    const pathSearch = searchTranscript(convId, 'fallback-config', {}, envOpts);
    assert.equal(pathSearch.hits.length, 1);
    assert.ok(pathSearch.hits[0].files.includes('src/fallback-config.mjs'));

    // Now create transcript_full.jsonl -> must automatically switch and rebuild
    const fullRecords = [
      {
        step_index: 0,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:05:00Z',
        content: 'Full log entry with FULL_LOG_MARKER.',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:05:05Z',
        content: 'Updated via full log.',
        tool_calls: [
          {
            name: 'edit_file',
            args: { TargetFile: 'src/full-target.mjs' },
          },
        ],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:05:10Z',
        content: 'Third step in full log.',
      },
    ];
    writeConversationLog(brainDir, convId, 'transcript_full.jsonl', fullRecords);

    const syncUpgrade = syncConversationIndex(convId, envOpts);
    assert.equal(syncUpgrade.ok, true);
    assert.equal(syncUpgrade.sourceFile, 'transcript_full.jsonl');
    assert.equal(syncUpgrade.rebuilt, true);
    assert.equal(syncUpgrade.totalSteps, 3);

    assert.equal(searchTranscript(convId, 'FULL_LOG_MARKER', {}, envOpts).hits.length, 1);
    assert.equal(searchTranscript(convId, 'FALLBACK_ONLY_MARKER', {}, envOpts).hits.length, 0);
  });

  it('extractReferencedFiles handles object args, JSON-stringified args, and ignores HTTP URLs', () => {
    const files = extractReferencedFiles({
      type: 'PLANNER_RESPONSE',
      content: 'See https://example.com/docs/guide.md and also inspect lib/parser.mjs.',
      tool_calls: [
        { name: 'read_file', args: { Path: 'src/store.mjs' } },
        { name: 'edit_file', args: JSON.stringify({ edits: [{ path: 'src/tools.mjs' }] }) },
        { name: 'run_command', args: { CommandLine: 'node scripts/check.mjs' } },
      ],
    });
    assert.ok(files.includes('src/store.mjs'));
    assert.ok(files.includes('src/tools.mjs'));
    assert.ok(files.includes('scripts/check.mjs'));
    assert.ok(files.includes('lib/parser.mjs'));
    assert.equal(files.some(f => f.includes('https://')), false);
  });
});

// ============================================================================
// 3. File Truncation / Shrink & Same-Size Mtime Rebuild
// ============================================================================
describe('3. File Truncation & Same-Size Rewrite Rebuild', () => {
  it('rebuilds cache automatically when source file shrinks/truncates', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-test-003';

    writeConversationLog(brainDir, convId, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'OLD_STALE_TOKEN step zero with extra padding text.' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:01Z', content: 'OLD_STALE_TOKEN step one with extra padding text.' },
      { step_index: 2, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:02Z', content: 'OLD_STALE_TOKEN step two with extra padding text.' },
    ]);

    const first = syncConversationIndex(convId, envOpts);
    assert.equal(first.totalSteps, 3);
    assert.equal(searchTranscript(convId, 'OLD_STALE_TOKEN', {}, envOpts).hits.length, 3);

    // Truncate / overwrite with smaller content
    const { filePath } = writeConversationLog(brainDir, convId, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:10:00Z', content: 'TRUNCATED_FRESH_TOKEN' },
    ]);

    const rebuilt = syncConversationIndex(convId, envOpts);
    assert.equal(rebuilt.ok, true);
    assert.equal(rebuilt.rebuilt, true);
    assert.equal(rebuilt.totalSteps, 1);
    assert.equal(searchTranscript(convId, 'TRUNCATED_FRESH_TOKEN', {}, envOpts).hits.length, 1);
    assert.equal(searchTranscript(convId, 'OLD_STALE_TOKEN', {}, envOpts).hits.length, 0);

    // Same-size overwrite with modified mtime also rebuilds cleanly
    const sameSizeContent = `${JSON.stringify({
      step_index: 0,
      source: 'USER',
      type: 'USER_INPUT',
      created_at: '2026-12-01T10:10:00Z',
      content: 'REWRITTEN_SAME__TOKEN',
    })}\n`;
    assert.equal(
      Buffer.byteLength(sameSizeContent, 'utf8'),
      statSync(filePath).size,
    );
    writeFileSync(filePath, sameSizeContent, 'utf8');
    const bumped = new Date(Date.now() + 10_000);
    utimesSync(filePath, bumped, bumped);

    const rebuiltSameSize = syncConversationIndex(convId, envOpts);
    assert.equal(rebuiltSameSize.rebuilt, true);
    assert.equal(searchTranscript(convId, 'REWRITTEN_SAME__TOKEN', {}, envOpts).hits.length, 1);
    assert.equal(searchTranscript(convId, 'TRUNCATED_FRESH_TOKEN', {}, envOpts).hits.length, 0);
  });

  it('rebuilds cleanly when file is replaced with equal or larger content', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-test-003b';

    const oldRecords = Array.from({ length: 5 }, (_, i) => ({
      step_index: i,
      source: 'USER',
      type: 'USER_INPUT',
      created_at: `2026-12-01T10:00:0${i}Z`,
      content: `hello_old step ${i}`,
    }));
    writeConversationLog(brainDir, convId, 'transcript_full.jsonl', oldRecords);
    assert.equal(searchTranscript(convId, 'hello_old', {}, envOpts).hits.length, 5);

    // Replace with 5 longer records (fileSize > oldByteOffset, prefix_sha256 changed)
    const newRecords = Array.from({ length: 5 }, (_, i) => ({
      step_index: i,
      source: 'USER',
      type: 'USER_INPUT',
      created_at: `2026-12-01T10:10:0${i}Z`,
      content: `zebra_new_replacement_entry_with_extra_length step ${i}`,
    }));
    const { filePath } = writeConversationLog(brainDir, convId, 'transcript_full.jsonl', newRecords);
    const bumped = new Date(Date.now() + 12_000);
    utimesSync(filePath, bumped, bumped);

    const syncRes = syncConversationIndex(convId, envOpts);
    assert.equal(syncRes.rebuilt, true);
    assert.equal(syncRes.totalSteps, 5);
    assert.equal(searchTranscript(convId, 'zebra_new_replacement_entry_with_extra_length', {}, envOpts).hits.length, 5);
    assert.equal(searchTranscript(convId, 'hello_old', {}, envOpts).hits.length, 0);
  });
});

// ============================================================================
// 4. Partial Trailing JSONL Line Safety
// ============================================================================
describe('4. Partial Trailing JSONL Line Handling', () => {
  it('stops byteOffset before incomplete trailing JSONL and indexes once completed', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-test-004';

    const completePrefix =
      `${JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'step zero ready' })}\n` +
      `${JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:02Z', content: 'step one ready' })}\n`;
    const incompleteTail = '{"step_index":2,"source":"USER","type":"USER_INPUT","created_at":"2026-12-01T10:00:04Z","content":"in_flight_prefix';

    const { filePath } = writeConversationLog(
      brainDir,
      convId,
      'transcript_full.jsonl',
      completePrefix + incompleteTail,
    );

    const parsedDirect = parseJsonlBuffer(Buffer.from(completePrefix + incompleteTail, 'utf8'), 0);
    assert.equal(parsedDirect.records.length, 2);
    assert.equal(parsedDirect.nextByteOffset, Buffer.byteLength(completePrefix, 'utf8'));

    const syncPartial = syncConversationIndex(convId, envOpts);
    assert.equal(syncPartial.ok, true);
    assert.equal(syncPartial.totalSteps, 2);
    assert.equal(syncPartial.byteOffset, Buffer.byteLength(completePrefix, 'utf8'));
    assert.equal(searchTranscript(convId, 'in_flight_prefix', {}, envOpts).hits.length, 0);

    // Complete the line with rest of JSON + newline
    const completedTail = `${incompleteTail} completed_suffix"}\n`;
    writeFileSync(filePath, completePrefix + completedTail, 'utf8');

    const syncCompleted = syncConversationIndex(convId, envOpts);
    assert.equal(syncCompleted.ok, true);
    assert.equal(syncCompleted.rebuilt, false);
    assert.equal(syncCompleted.addedSteps, 1);
    assert.equal(syncCompleted.totalSteps, 3);
    assert.equal(syncCompleted.byteOffset, Buffer.byteLength(completePrefix + completedTail, 'utf8'));
    assert.equal(searchTranscript(convId, 'completed_suffix', {}, envOpts).hits.length, 1);
    assert.equal(searchTranscript(convId, 'in_flight_prefix', {}, envOpts).hits.length, 1);
  });
});

// ============================================================================
// 5. English, Identifiers, Error Codes, File Paths & CJK Bigram Search
// ============================================================================
describe('5. English, Code Identifiers, Paths, and CJK Search', () => {
  it('matches exact code identifiers, error codes, file paths, and FTS5-sensitive chars safely', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-test-005';

    writeConversationLog(brainDir, convId, 'transcript_full.jsonl', [
      {
        step_index: 0,
        source: 'ERROR',
        type: 'ERROR_MESSAGE',
        created_at: '2026-12-01T10:00:00Z',
        error: 'connect ECONNREFUSED 127.0.0.1:9222 in src/auth/token-store.mjs',
        content: 'Retry exhausted while updating byte_offset tracker.',
      },
      {
        step_index: 1,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:01:00Z',
        content: 'Check boolean words NOT AND OR and colon tag foo-bar:baz in logs.',
      },
    ]);

    assert.equal(searchTranscript(convId, 'byte_offset', {}, envOpts).hits[0].step_index, 0);
    assert.equal(searchTranscript(convId, 'ECONNREFUSED', {}, envOpts).hits[0].step_index, 0);
    assert.equal(searchTranscript(convId, 'src/auth/token-store.mjs', {}, envOpts).hits[0].step_index, 0);
    assert.equal(searchTranscript(convId, 'foo-bar:baz', {}, envOpts).hits[0].step_index, 1);
    assert.equal(searchTranscript(convId, 'NOT AND OR', {}, envOpts).hits[0].step_index, 1);
  });

  it('matches 2-char, multi-char, single-char, and mixed CJK queries without non-adjacent false positives', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-test-006';

    assert.equal(extractCjkBigrams('增量索引'), '增量 量索 索引');
    assert.equal(extractCjkBigrams('锁'), '锁');
    const mixedTok = tokenizeSearchQuery('压缩 byte_offset');
    assert.equal(mixedTok.ftsMatch, 'cjk_bigrams:"压缩" AND raw_text:"byte_offset"');
    assert.deepEqual(extractHighlightTerms('压缩 byte_offset').sort(), ['byte_offset', '压缩']);

    writeConversationLog(brainDir, convId, 'transcript_full.jsonl', [
      {
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:00:00Z',
        content: '已完成上下文压缩流程，降低占用。',
      },
      {
        step_index: 1,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:01:00Z',
        content: '压力很大需要缩小日志体积。',
      },
      {
        step_index: 2,
        source: 'ERROR',
        type: 'ERROR_MESSAGE',
        created_at: '2026-12-01T10:02:00Z',
        error: '连接超时报错',
        content: '正在重构增量索引调度逻辑。',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:03:00Z',
        content: '优化压缩后的 byte_offset 对齐处理。',
      },
      {
        step_index: 4,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:04:00Z',
        content: '检查单字锁释放是否及时。',
      },
    ]);

    const compressHits = searchTranscript(convId, '压缩', {}, envOpts);
    const compressStepIds = compressHits.hits.map(h => h.step_index).sort((a, b) => a - b);
    assert.deepEqual(compressStepIds, [0, 3]);
    assert.equal(
      compressStepIds.includes(1),
      false,
      'Non-adjacent chars "压力很大需要缩小" must NOT false-match "压缩"',
    );

    const errHits = searchTranscript(convId, '报错', {}, envOpts);
    assert.deepEqual(errHits.hits.map(h => h.step_index), [2]);

    const incHits = searchTranscript(convId, '增量索引', {}, envOpts);
    assert.deepEqual(incHits.hits.map(h => h.step_index), [2]);

    const mixedHits = searchTranscript(convId, '压缩 byte_offset', {}, envOpts);
    assert.deepEqual(mixedHits.hits.map(h => h.step_index), [3]);

    const singleCharHits = searchTranscript(convId, '锁', {}, envOpts);
    assert.deepEqual(singleCharHits.hits.map(h => h.step_index), [4]);
  });

  it('supports no-space mixed CJK+ASCII, Kana/Hangul, cross-punctuation guard, NUL query guard, and Unicode punct highlight centering', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-test-006b';

    assert.equal(segmentCjkForFts('使用SQLite数据库').trim(), '使用 SQLite 数据库');

    const longPadding = 'unrelated_context_word '.repeat(50);
    writeConversationLog(brainDir, convId, 'transcript_full.jsonl', [
      {
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:00:00Z',
        content: '我们使用SQLite数据库做索引。',
      },
      {
        step_index: 1,
        source: 'ERROR',
        type: 'ERROR_MESSAGE',
        created_at: '2026-12-01T10:01:00Z',
        error: `${longPadding}修复ECONNREFUSED错误${longPadding}`,
        content: '诊断连接问题。',
      },
      {
        step_index: 2,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:02:00Z',
        content: '日本語のテストです / 한국어인덱스테스트',
      },
      {
        step_index: 3,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:03:00Z',
        content: '先处理甲乙，再检查乙丙边界。',
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:04:00Z',
        content: '确认甲乙丙完整命中。',
      },
      {
        step_index: 5,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:05:00Z',
        content: 'ホットコーヒーを提供しています。',
      },
      {
        step_index: 6,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:06:00Z',
        content: 'コ ヒ ー ばらばら / ヒーターとコップ。',
      },
    ]);

    for (const q of ['SQLite', 'SQLite数据库', '使用SQLite', 'sqlite 数据']) {
      const res = searchTranscript(convId, q, {}, envOpts);
      assert.deepEqual(res.hits.map(h => h.step_index), [0], `Expected hit [0] for ${q}`);
    }

    assert.deepEqual(searchTranscript(convId, 'ECONNREFUSED', {}, envOpts).hits.map(h => h.step_index), [1]);
    assert.deepEqual(searchTranscript(convId, '修复ECONNREFUSED', {}, envOpts).hits.map(h => h.step_index), [1]);
    assert.deepEqual(searchTranscript(convId, 'テスト', {}, envOpts).hits.map(h => h.step_index), [2]);
    assert.deepEqual(searchTranscript(convId, '인덱스', {}, envOpts).hits.map(h => h.step_index), [2]);

    // Katakana long-vowel mark (U+30FC ー) stays attached to its Kana run without non-adjacent false matches
    assert.deepEqual(searchTranscript(convId, 'コーヒー', {}, envOpts).hits.map(h => h.step_index), [5]);

    // Cross-punctuation guard: "甲乙，...乙丙" must NOT match "甲乙丙"
    const phraseHits = searchTranscript(convId, '甲乙丙', {}, envOpts);
    assert.deepEqual(phraseHits.hits.map(h => h.step_index), [4]);

    // Unicode punctuation around query still centers snippet around ECONNREFUSED
    const punctCenter = searchTranscript(convId, '（ECONNREFUSED）', {}, envOpts);
    assert.equal(punctCenter.hits.length, 1);
    assert.ok(punctCenter.hits[0].snippet.includes('ECONNREFUSED'));

    // NUL byte in query is rejected cleanly at tool layer and neutralized in tokenizer
    const nulTok = tokenizeSearchQuery('SQLite\0数据库');
    assert.equal(nulTok.ftsMatch?.includes('\0'), false);
    const nulErr = executeToolCall(
      'transcript_search',
      { conversation_id: convId, query: 'foo\0bar' },
      envOpts,
    );
    assert.equal(nulErr.isError, true);
    assert.doesNotThrow(() => JSON.parse(nulErr.content[0].text));
  });
});

// ============================================================================
// 6. Ranking Modes (hybrid | recent | relevance), Role & Step Filters
// ============================================================================
describe('6. Hybrid / Recent / Relevance Ranking & Filters', () => {
  it('prefers recent high-signal steps under hybrid/recent and high-TF steps under relevance', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-test-007';

    const records = [
      {
        step_index: 0,
        source: 'TOOL',
        type: 'GENERIC',
        created_at: '2026-12-01T10:00:00Z',
        content: 'checkpoint_alpha checkpoint_alpha checkpoint_alpha checkpoint_alpha checkpoint_alpha early noisy log',
      },
      {
        step_index: 5,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:05:00Z',
        content: 'Middle unrelated prompt about testing.',
      },
      {
        step_index: 12,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-01T10:12:00Z',
        content: 'Noisy MODEL GENERIC tool dump mentioning checkpoint_alpha.',
      },
      {
        step_index: 20,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:20:00Z',
        content: 'Final decision: enable checkpoint_alpha for production sync.',
      },
    ];
    writeConversationLog(brainDir, convId, 'transcript_full.jsonl', records);

    const recentRes = searchTranscript(convId, 'checkpoint_alpha', { sort: 'recent' }, envOpts);
    assert.equal(recentRes.hits[0].step_index, 20);

    const hybridRes = searchTranscript(convId, 'checkpoint_alpha', { sort: 'hybrid' }, envOpts);
    assert.equal(hybridRes.hits[0].step_index, 20);

    const relRes = searchTranscript(convId, 'checkpoint_alpha', { sort: 'relevance' }, envOpts);
    assert.equal(relRes.hits[0].step_index, 0);

    const roleFiltered = searchTranscript(convId, 'checkpoint_alpha', { role: 'assistant' }, envOpts);
    assert.deepEqual(roleFiltered.hits.map(h => h.step_index), [20]);

    const stepBounded = searchTranscript(
      convId,
      'checkpoint_alpha',
      { after_step: 15, before_step: 25 },
      envOpts,
    );
    assert.deepEqual(stepBounded.hits.map(h => h.step_index), [20]);

    const midAndRecent = searchTranscript(
      convId,
      'checkpoint_alpha',
      { after_step: 1, before_step: 25 },
      envOpts,
    );
    assert.deepEqual(midAndRecent.hits.map(h => h.step_index), [20, 12]);
  });
});

// ============================================================================
// 7. Noise Reduction & Hard <= 4096 UTF-8 Bytes Limit Across All 3 Tools
// ============================================================================
describe('7. Noise Reduction & Hard 4096-Byte Budget', () => {
  it('truncates huge GENERIC dumps while preserving USER_INPUT and PLANNER_RESPONSE', () => {
    const hugeGeneric = `${'HEAD_MARKER '.repeat(250)}${'NOISE_BODY '.repeat(1200)}${'TAIL_MARKER '.repeat(150)}`;
    assert.ok(hugeGeneric.length > 15_000);

    const normalizedGeneric = normalizeStepRecord({
      step_index: 0,
      source: 'TOOL',
      type: 'GENERIC',
      created_at: '2026-12-01T10:00:00Z',
      content: hugeGeneric,
    });
    assert.ok(normalizedGeneric);
    assert.ok(normalizedGeneric.raw_text.length <= 2500);
    assert.ok(normalizedGeneric.raw_text.includes('\n...\n'));
    assert.ok(normalizedGeneric.raw_text.includes('HEAD_MARKER'));
    assert.ok(normalizedGeneric.raw_text.includes('TAIL_MARKER'));

    const longUserContent = 'User decision detail '.repeat(250); // ~5250 chars (< 16000)
    const normalizedUser = normalizeStepRecord({
      step_index: 1,
      source: 'USER',
      type: 'USER_INPUT',
      created_at: '2026-12-01T10:01:00Z',
      content: longUserContent,
    });
    assert.equal(normalizedUser.raw_text, longUserContent);

    const longPlannerContent = 'Planner architectural rationale '.repeat(250);
    const normalizedPlanner = normalizeStepRecord({
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T10:02:00Z',
      content: longPlannerContent,
      thinking: 'Concise reasoning check.',
      tool_calls: [{ name: 'read_file', args: { Path: 'src/store.mjs' } }],
    });
    assert.ok(normalizedPlanner.raw_text.includes(longPlannerContent));
    assert.ok(normalizedPlanner.raw_text.includes('[thinking] Concise reasoning check.'));
    assert.ok(normalizedPlanner.raw_text.includes('[tool:read_file]'));
  });

  it('enforces <= 4096 UTF-8 bytes on all 3 tools even with large multi-byte CJK payloads', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-test-008';

    assert.equal(MAX_RESPONSE_BYTES, 4096);
    assert.deepEqual(
      TOOL_DEFINITIONS.map(d => d.name),
      ['transcript_search', 'transcript_read_steps', 'transcript_timeline'],
    );

    const bigCjkText = '中文超长预算测试记录详情关键词预算控制'.repeat(300);
    const bigFiles = Array.from({ length: 20 }, (_, i) => `src/modules/sub/component-${i}.mjs`);
    const records = [];
    for (let i = 0; i < 25; i += 1) {
      records.push({
        step_index: i,
        source: i % 2 === 0 ? 'USER' : 'MODEL',
        type: i % 2 === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE',
        created_at: `2026-12-01T10:${String(i).padStart(2, '0')}:00Z`,
        content: `Step ${i} ${bigCjkText}`,
        tool_calls: bigFiles.map(f => ({ name: 'read_file', args: { Path: f } })),
      });
    }
    writeConversationLog(brainDir, convId, 'transcript_full.jsonl', records);

    const searchCall = executeToolCall(
      'transcript_search',
      { conversation_id: convId, query: '中文超长预算', limit: 20 },
      envOpts,
    );
    assert.notEqual(searchCall.isError, true);
    const searchBytes = Buffer.byteLength(searchCall.content[0].text, 'utf8');
    assert.ok(searchBytes <= MAX_RESPONSE_BYTES, `transcript_search exceeded 4096 bytes: ${searchBytes}`);
    const searchPayload = JSON.parse(searchCall.content[0].text);
    assert.equal(searchPayload.ok, true);
    assert.ok(searchPayload.hits.length >= 1);

    const readCall = executeToolCall(
      'transcript_read_steps',
      { conversation_id: convId, start_step: 0, end_step: 24, max_chars: 3800 },
      envOpts,
    );
    assert.notEqual(readCall.isError, true);
    const readBytes = Buffer.byteLength(readCall.content[0].text, 'utf8');
    assert.ok(readBytes <= MAX_RESPONSE_BYTES, `transcript_read_steps exceeded 4096 bytes: ${readBytes}`);
    const readPayload = JSON.parse(readCall.content[0].text);
    assert.equal(readPayload.ok, true);
    assert.equal(readPayload.truncated, true);
    assert.ok(readPayload.steps.length >= 1);

    const timelineCall = executeToolCall(
      'transcript_timeline',
      { conversation_id: convId, kind: 'all', limit: 50 },
      envOpts,
    );
    assert.notEqual(timelineCall.isError, true);
    const timelineBytes = Buffer.byteLength(timelineCall.content[0].text, 'utf8');
    assert.ok(timelineBytes <= MAX_RESPONSE_BYTES, `transcript_timeline exceeded 4096 bytes: ${timelineBytes}`);
    const timelinePayload = JSON.parse(timelineCall.content[0].text);
    assert.equal(timelinePayload.ok, true);
    assert.ok(timelinePayload.entries.length >= 1);
  });

  it('bounds wide transcript_read_steps ranges with next_step and keeps large escaped error JSON valid <= 4096 bytes', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-test-008b';

    const manyRecords = Array.from({ length: 65 }, (_, i) => ({
      step_index: i,
      source: i % 2 === 0 ? 'USER' : 'MODEL',
      type: i % 2 === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE',
      created_at: '2026-12-01T10:00:00Z',
      content: `Short step ${i}`,
    }));
    writeConversationLog(brainDir, convId, 'transcript_full.jsonl', manyRecords);

    const directWide = readTranscriptSteps(convId, 0, 10_000_000, {}, envOpts);
    assert.equal(directWide.steps.length, 50);
    assert.equal(directWide.truncated, true);
    assert.equal(directWide.next_step, 50);

    const wideRead = executeToolCall(
      'transcript_read_steps',
      { conversation_id: convId, start_step: 0, end_step: 10_000_000 },
      envOpts,
    );
    assert.notEqual(wideRead.isError, true);
    assert.ok(Buffer.byteLength(wideRead.content[0].text, 'utf8') <= MAX_RESPONSE_BYTES);
    const wideJson = JSON.parse(wideRead.content[0].text);
    assert.equal(wideJson.truncated, true);
    assert.ok(wideJson.steps.length >= 1 && wideJson.steps.length <= 50);
    assert.equal(Number.isInteger(wideJson.next_step), true);

    // Oversized source/type metadata must be capped so pagination always advances
    const hugeMetaConv = 'conv-test-008c';
    writeConversationLog(brainDir, hugeMetaConv, 'transcript_full.jsonl', [
      {
        step_index: 0,
        source: 'S'.repeat(5000),
        type: 'T'.repeat(5000),
        created_at: 'C'.repeat(5000),
        content: 'step zero body',
      },
      {
        step_index: 1,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:01:00Z',
        content: 'step one body',
      },
    ]);
    const metaRead = executeToolCall(
      'transcript_read_steps',
      { conversation_id: hugeMetaConv, start_step: 0, end_step: 1 },
      envOpts,
    );
    assert.notEqual(metaRead.isError, true);
    const metaPayload = JSON.parse(metaRead.content[0].text);
    assert.equal(metaPayload.steps.length, 2);
    assert.ok(metaPayload.steps[0].source.length <= 64);

    // parseJsonlFd must propagate callback/storage errors instead of swallowing them as skippedLines
    const errLogPath = join(brainDir, 'callback-err.jsonl');
    writeFileSync(errLogPath, JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', content: 'ok' }) + '\n', 'utf8');
    const errFd = openSync(errLogPath, 'r');
    try {
      assert.throws(() => parseJsonlFd(errFd, 0, statSync(errLogPath).size, () => {
        throw new Error('DB_WRITE_ABORT');
      }), /DB_WRITE_ABORT/);
    } finally {
      closeSync(errFd);
    }

    // Control-char key expansion must never produce truncated invalid JSON
    const hugeControlKey = '\u0001'.repeat(3000);
    const ctrlErr = executeToolCall(
      'transcript_search',
      {
        conversation_id: convId,
        query: 'test',
        [hugeControlKey]: 'x',
      },
      envOpts,
    );
    assert.equal(ctrlErr.isError, true);
    assert.ok(Buffer.byteLength(ctrlErr.content[0].text, 'utf8') <= MAX_RESPONSE_BYTES);
    const parsedErr = JSON.parse(ctrlErr.content[0].text);
    assert.equal(parsedErr.ok, false);
    assert.ok(parsedErr.error.startsWith('Unexpected argument:'));
  });
});

// ============================================================================
// 8. Path Traversal & Symlink Escape Blocking
// ============================================================================
describe('8. Path Traversal & Symlink Escape Blocking', () => {
  it('rejects malformed, traversal, percent-encoded, dot-prefixed, and NUL-byte conversation IDs', () => {
    assert.equal(CONVERSATION_ID_RE.test('conv-test-001'), true);
    assert.equal(validateConversationId('conv_01.valid-id'), 'conv_01.valid-id');

    const badIds = [
      '../etc',
      'a/b',
      'a\\b',
      '..',
      '%2e%2e',
      '.hidden',
      'abc.',
      'CON',
      'NUL',
      'COM1',
      'LPT1.txt',
      'conv\0id',
      'conv:1',
      '',
      '   ',
      'conv with space',
      'a'.repeat(129),
      123,
      null,
      undefined,
    ];
    for (const bad of badIds) {
      assert.throws(
        () => validateConversationId(bad),
        err => err && err.code === 'INVALID_CONVERSATION_ID',
        `Expected INVALID_CONVERSATION_ID for ${JSON.stringify(bad)}`,
      );
    }

    const toolErr = executeToolCall('transcript_search', {
      conversation_id: '../etc',
      query: 'test',
    });
    assert.equal(toolErr.isError, true);
    assert.equal(JSON.parse(toolErr.content[0].text).code, 'INVALID_CONVERSATION_ID');
  });

  it('blocks symlinked conversation directory and symlinked transcript_full.jsonl escaping brain/', (t) => {
    const { root, brainDir, envOpts } = makeSandbox(t);
    const outsideDir = join(root, 'outside');
    const outsideLogs = join(outsideDir, '.system_generated', 'logs');
    mkdirSync(outsideLogs, { recursive: true });
    const outsideTranscript = join(outsideLogs, 'transcript_full.jsonl');
    writeFileSync(
      outsideTranscript,
      `${JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'SECRET_OUTSIDE' })}\n`,
      'utf8',
    );

    // Case A: symlinked conversation directory
    const symConvLink = join(brainDir, 'conv-sym-dir');
    if (!trySymlink(outsideDir, symConvLink, 'dir')) {
      t.skip('OS does not permit unprivileged symlink creation');
      return;
    }

    assert.throws(
      () => resolveTranscriptSource('conv-sym-dir', envOpts),
      err => err && err.code === 'SYMLINK_NOT_ALLOWED',
    );

    // Case B: symlinked transcript_full.jsonl file inside real conversation dir
    const realLogs = join(brainDir, 'conv-sym-file', '.system_generated', 'logs');
    mkdirSync(realLogs, { recursive: true });
    const symFileLink = join(realLogs, 'transcript_full.jsonl');
    if (!trySymlink(outsideTranscript, symFileLink, 'file')) {
      t.skip('OS does not permit unprivileged file symlink creation');
      return;
    }

    assert.throws(
      () => resolveTranscriptSource('conv-sym-file', envOpts),
      err => err && err.code === 'SYMLINK_NOT_ALLOWED',
    );
    const toolRes = executeToolCall(
      'transcript_search',
      { conversation_id: 'conv-sym-file', query: 'SECRET_OUTSIDE' },
      envOpts,
    );
    assert.equal(toolRes.isError, true);

    // Cache directory overlapping brain directory must be rejected
    assert.throws(
      () => assertCacheOutsideBrainDir(join(brainDir, 'nested', 'cache'), brainDir),
      err => err && err.code === 'CACHE_BRAIN_OVERLAP',
    );
    assert.throws(
      () => syncConversationIndex('conv-overlap', { brainDir, dataDir: brainDir }),
      err => err && err.code === 'CACHE_BRAIN_OVERLAP',
    );

    // Case-variant alias on case-insensitive volumes (e.g. macOS APFS) must also be rejected
    const mixedBrain = join(dirname(brainDir), 'CaseAliasBrain');
    mkdirSync(mixedBrain, { recursive: true });
    const aliasProbe = join(dirname(brainDir), 'casealiasbrain');
    if (existsSync(aliasProbe)) {
      assert.throws(
        () => assertCacheOutsideBrainDir(join(aliasProbe, 'cache'), mixedBrain),
        err => err && err.code === 'CACHE_BRAIN_OVERLAP',
      );
    }
  });
});

// ============================================================================
// 9. Path Resolution & POSIX File Permissions (0o700 / 0o600)
// ============================================================================
describe('9. Path Resolution & POSIX File Permissions', () => {
  it('resolves brain/data/cache paths cleanly while ignoring unexpanded placeholders', (t) => {
    const { root } = makeSandbox(t);
    const customHome = join(root, 'home');
    const explicitData = join(root, 'explicit-data');
    const pluginDataEnv = join(root, 'plugin-data-env');
    const appDataEnv = join(root, 'app-data');

    assert.equal(
      resolveDataDir({
        home: customHome,
        env: { PLUGIN_DATA: '${PLUGIN_DATA}', AGY_TRANSCRIPT_SEARCH_DATA_DIR: '' },
      }),
      join(customHome, '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID),
    );

    assert.equal(
      resolveDataDir({
        home: customHome,
        env: { PLUGIN_DATA: pluginDataEnv },
      }),
      pluginDataEnv,
    );

    assert.equal(
      resolveDataDir({
        dataDir: explicitData,
        env: { AGY_TRANSCRIPT_SEARCH_DATA_DIR: pluginDataEnv },
      }),
      explicitData,
    );

    assert.equal(
      resolveBrainDir({
        home: customHome,
        env: { ANTIGRAVITY_APP_DATA_DIR: appDataEnv },
      }),
      join(appDataEnv, 'brain'),
    );

    const cacheDir = resolveCacheDir({ dataDir: explicitData });
    assert.equal(cacheDir, join(explicitData, 'cache'));
    assert.equal(resolveCacheDbPath('conv-001', { dataDir: explicitData }), join(cacheDir, 'conv-001.sqlite'));
  });

  it('enforces 0o700 on cache/ and 0o600 on .sqlite files on POSIX', (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX file mode bits are not enforced on win32');
      return;
    }

    const { brainDir, dataDir, envOpts } = makeSandbox(t);
    const convId = 'conv-perm-001';
    writeConversationLog(brainDir, convId, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'permission check' },
    ]);

    const cacheDir = ensurePrivateCacheDir(envOpts);
    assert.equal(cacheDir, join(dataDir, 'cache'));
    const sync = syncConversationIndex(convId, envOpts);
    assert.equal(sync.ok, true);

    assert.equal(statSync(cacheDir).mode & 0o777, 0o700);
    assert.equal(statSync(sync.dbPath).mode & 0o777, 0o600);
    for (const sidecar of [`${sync.dbPath}-wal`, `${sync.dbPath}-shm`]) {
      if (existsSync(sidecar)) {
        assert.equal(statSync(sidecar).mode & 0o777, 0o600);
      }
    }
  });
});

// ============================================================================
// 10. Install, Uninstall (--purge-data), and Privacy Scan
// ============================================================================
describe('10. Packaging Scripts (install, uninstall, privacy-scan)', () => {
  it('checkNodeEnvironment succeeds on current Node >= 22.5 with FTS5 and rejects legacy versions', () => {
    const ok = checkNodeEnvironment();
    assert.equal(ok.ok, true);
    assert.equal(ok.fts5Supported, true);
    assert.deepEqual(ok.errors, []);

    const old = checkNodeEnvironment({ versions: { node: '22.4.0' } });
    assert.equal(old.ok, false);
    assert.ok(old.errors.some(e => e.includes('22.5.0')));
  });

  it('installPlugin and uninstallPlugin (--purge-data) work cleanly in isolated sandbox', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'agy-ts-pkg-'));
    t.after(() => {
      rmSync(root, { recursive: true, force: true });
    });

    const targetDir = join(root, 'plugins', PLUGIN_ID);
    const dataDir = join(root, 'plugin_data', PLUGIN_ID);

    const installed = installPlugin({ repoRoot: REPO_ROOT, targetDir });
    assert.equal(installed.manifest.name, PLUGIN_ID);
    assert.equal(existsSync(join(targetDir, 'plugin.json')), true);
    assert.equal(existsSync(join(targetDir, 'mcp_config.json')), true);
    assert.equal(existsSync(join(targetDir, 'package.json')), true);
    assert.equal(existsSync(join(targetDir, 'src', 'mcp-server.mjs')), true);
    assert.equal(existsSync(join(targetDir, 'assets', 'logo.svg')), true);
    assert.equal(existsSync(join(targetDir, 'test')), false);
    assert.equal(existsSync(join(targetDir, 'scripts')), false);
    assert.equal(existsSync(join(targetDir, '.git')), false);

    // Installing over a separate git checkout containing .git must be refused
    const anotherGitCheckout = join(root, 'other-checkout');
    mkdirSync(join(anotherGitCheckout, '.git'), { recursive: true });
    writeFileSync(join(anotherGitCheckout, 'plugin.json'), JSON.stringify({ name: PLUGIN_ID }), 'utf8');
    assert.throws(
      () => installPlugin({ repoRoot: REPO_ROOT, targetDir: anotherGitCheckout }),
      /\.git/,
    );

    // Seed cache artifact and run CLI uninstall --purge-data
    const cacheDir = join(dataDir, 'cache');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, 'conv-pkg-001.sqlite'), '', 'utf8');

    execFileSync(
      process.execPath,
      [
        join(REPO_ROOT, 'scripts', 'uninstall.mjs'),
        '--target-dir',
        targetDir,
        '--data-dir',
        dataDir,
        '--purge-data',
      ],
      { stdio: 'pipe' },
    );

    assert.equal(existsSync(targetDir), false);
    assert.equal(existsSync(dataDir), false);

    // Also test programmatic uninstallPlugin when already clean
    const secondUninstall = uninstallPlugin({
      repoRoot: REPO_ROOT,
      targetDir,
      explicitTargetDir: true,
      dataDir,
      explicitDataDir: true,
      purgeData: true,
    });
    assert.equal(secondUninstall.targetRemoved, false);
    assert.equal(secondUninstall.dataRemoved, false);

    // Ownership guards: refuse non-directory, .git dir, and unowned dir; preserve unrelated user files in dataDir
    const fileTarget = join(root, 'not-a-dir');
    writeFileSync(fileTarget, 'x', 'utf8');
    assert.throws(() =>
      uninstallPlugin({ repoRoot: REPO_ROOT, targetDir: fileTarget, explicitTargetDir: true }),
    );

    const gitTarget = join(root, 'git-target');
    mkdirSync(join(gitTarget, '.git'), { recursive: true });
    writeFileSync(join(gitTarget, 'plugin.json'), JSON.stringify({ name: PLUGIN_ID }), 'utf8');
    assert.throws(() =>
      uninstallPlugin({ repoRoot: REPO_ROOT, targetDir: gitTarget, explicitTargetDir: true }),
    );

    const unownedTarget = join(root, 'unowned-target');
    mkdirSync(unownedTarget, { recursive: true });
    writeFileSync(join(unownedTarget, 'plugin.json'), JSON.stringify({ name: 'other-plugin' }), 'utf8');
    assert.throws(() =>
      uninstallPlugin({ repoRoot: REPO_ROOT, targetDir: unownedTarget, explicitTargetDir: true }),
    );

    // --purge-data removes cache/*.sqlite* but preserves unrelated user files
    const targetForKeep = join(root, 'plugins-keep', PLUGIN_ID);
    const dataWithUserFile = join(root, 'data-keep', PLUGIN_ID);
    installPlugin({ repoRoot: REPO_ROOT, targetDir: targetForKeep });
    mkdirSync(join(dataWithUserFile, 'cache'), { recursive: true });
    writeFileSync(join(dataWithUserFile, 'cache', 'conv-keep-001.sqlite'), '', 'utf8');
    writeFileSync(join(dataWithUserFile, 'user-notes.txt'), 'keep me', 'utf8');

    const keepRes = uninstallPlugin({
      repoRoot: REPO_ROOT,
      targetDir: targetForKeep,
      explicitTargetDir: true,
      dataDir: dataWithUserFile,
      explicitDataDir: true,
      purgeData: true,
    });
    assert.equal(keepRes.targetRemoved, true);
    assert.equal(keepRes.dataRemoved, false);
    assert.equal(existsSync(join(dataWithUserFile, 'cache')), false);
    assert.equal(readFileSync(join(dataWithUserFile, 'user-notes.txt'), 'utf8'), 'keep me');
  });

  it('runPrivacyScan passes with zero findings on repository root', () => {
    const report = runPrivacyScan({ repoRoot: REPO_ROOT });
    assert.equal(report.status, 'PASS', JSON.stringify(report.findings, null, 2));
    assert.equal(report.findingCount, 0);
    assert.ok(report.scannedFiles >= 10);
  });
});

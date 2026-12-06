import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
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
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const { register, registerHooks } = nodeModule;

import {
  CONVERSATION_ID_RE,
  PLUGIN_ID,
  assertCacheOutsideBrainDir,
  ensurePrivateCacheDir,
  openTranscriptReadOnly,
  resolveBrainDir,
  resolveCacheDbPath,
  resolveCacheDir,
  resolveDataDir,
  resolveTranscriptSource,
  validateConversationId,
} from '../src/paths.mjs';
import {
  buildExpandedQueryPlan,
  buildRelaxedQueryPlan,
  compileSafeRegex,
  extractCjkBigrams,
  extractHighlightTerms,
  parseSearchQueryPlan,
  segmentCjkForFts,
  tokenizeSearchQuery,
} from '../src/tokenizer.mjs';
import {
  MAX_EXPANDED_CLAUSES,
  MAX_SYNONYMS_PER_TERM,
  SYNONYM_CLUSTERS,
  expandTermSynonyms,
} from '../src/synonyms.mjs';
import {
  cleanUserPromptText,
  extractReferencedFiles,
  normalizeStepRecord,
  parseJsonlBuffer,
  parseJsonlFd,
} from '../src/extractor.mjs';
import { MAX_DISCOVERY_CANDIDATES, listRecentSessions } from '../src/sessions.mjs';
import {
  DEFAULT_MAX_CACHE_BYTES,
  DEFAULT_MAX_CACHE_FILES,
  maybePruneCacheDir,
  pruneCacheDir,
  resetPruneThrottleForTests,
  resolveCachePruneLimits,
} from '../src/cache-gc.mjs';
import {
  buildFtsFromClause,
  getTranscriptTimeline,
  isNarrowStepWindow,
  readTranscriptSteps,
  searchAcrossSessions,
  searchTranscript,
  syncConversationIndex,
} from '../src/store.mjs';
import {
  MAX_RESPONSE_BYTES,
  TOOL_DEFINITIONS,
  executeToolCall,
  fitPayloadToByteLimit,
} from '../src/tools.mjs';
import {
  checkNodeEnvironment,
  installPlugin,
  validateMcpConfig,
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
// 7. Noise Reduction & Hard <= 4096 UTF-8 Bytes Limit Across All 4 Tools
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

  it('enforces <= 4096 UTF-8 bytes on all 4 tools even with large multi-byte CJK payloads', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-test-008';

    assert.equal(MAX_RESPONSE_BYTES, 4096);
    assert.deepEqual(
      TOOL_DEFINITIONS.map(d => d.name),
      ['transcript_search', 'transcript_read_steps', 'transcript_timeline', 'transcript_list_sessions'],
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

    const listCall = executeToolCall(
      'transcript_list_sessions',
      { limit: 30 },
      envOpts,
    );
    assert.notEqual(listCall.isError, true);
    const listBytes = Buffer.byteLength(listCall.content[0].text, 'utf8');
    assert.ok(listBytes <= MAX_RESPONSE_BYTES, `transcript_list_sessions exceeded 4096 bytes: ${listBytes}`);
    const listPayload = JSON.parse(listCall.content[0].text);
    assert.equal(listPayload.ok, true);
    assert.equal(listPayload.sessions.length, 1);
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

    // POSIX FIFO (named pipe) inside logs dir must reject promptly via O_NONBLOCK without blocking
    if (process.platform !== 'win32') {
      const fifoLogs = join(brainDir, 'conv-v11-fifo', '.system_generated', 'logs');
      mkdirSync(fifoLogs, { recursive: true });
      const fifoPath = join(fifoLogs, 'transcript_full.jsonl');
      execFileSync('mkfifo', [fifoPath]);

      const t0 = performance.now();
      assert.throws(
        () => openTranscriptReadOnly('conv-v11-fifo', envOpts),
        err => err && err.code === 'INVALID_TRANSCRIPT_FILE',
      );
      assert.ok(performance.now() - t0 < 1000, 'FIFO rejection took too long');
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
  it('checkNodeEnvironment succeeds on current Node >= 22.17.0 with FTS5 and rejects legacy versions', () => {
    const ok = checkNodeEnvironment();
    assert.equal(ok.ok, true);
    assert.equal(ok.fts5Supported, true);
    assert.deepEqual(ok.errors, []);

    for (const legacyVer of ['22.16.0', '22.13.0', '22.4.0']) {
      const old = checkNodeEnvironment({ versions: { node: legacyVer } });
      assert.equal(old.ok, false);
      assert.ok(old.errors.some(e => e.includes('22.17.0')), `Expected 22.17.0 message for ${legacyVer}`);
    }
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

// ============================================================================
// 11. Explicit Uppercase OR Search & Multi-Branch Scoring / Caps
// ============================================================================
describe('11. Explicit Uppercase OR Search & Caps', () => {
  it('parses OR outside balanced quotes, handles escapes/unclosed quotes/dups, and caps at 8 branches', () => {
    const basic = parseSearchQueryPlan('5G OR Wi-Fi');
    assert.equal(basic.isMultiBranch, true);
    assert.equal(basic.branchesTruncated, false);
    assert.equal(basic.branches.length, 2);

    // Duplicate branch collapses to 1 branch (no score inflation)
    const dup = parseSearchQueryPlan('foo OR foo');
    assert.equal(dup.isMultiBranch, false);
    assert.equal(dup.branches.length, 1);

    const dupCase = parseSearchQueryPlan('Foo OR foo');
    assert.equal(dupCase.isMultiBranch, false);
    assert.equal(dupCase.branches.length, 1);

    // Consecutive ORs cleanly collapse empty gap to 2 branches
    const doubleOr = parseSearchQueryPlan('foo OR OR bar');
    assert.equal(doubleOr.isMultiBranch, true);
    assert.equal(doubleOr.branches.length, 2);
    assert.equal(doubleOr.branches[0].rawBranch, 'foo');
    assert.equal(doubleOr.branches[1].rawBranch, 'bar');

    // Literals, lowercase 'or', quoted OR, trailing OR
    assert.equal(parseSearchQueryPlan('NOT AND OR').isMultiBranch, false);
    assert.equal(parseSearchQueryPlan('foo or bar').isMultiBranch, false);
    assert.equal(parseSearchQueryPlan('"a OR b"').isMultiBranch, false);
    assert.equal(parseSearchQueryPlan('foo OR').isMultiBranch, false);

    // Escaped quotes do not act as quote spans; inner escaped quotes stay balanced
    const escapedStandalone = parseSearchQueryPlan('foo \\" OR bar');
    assert.equal(escapedStandalone.isMultiBranch, true);
    assert.equal(escapedStandalone.branches.length, 2);

    const escapedPair = parseSearchQueryPlan('\\"a OR b\\"');
    assert.equal(escapedPair.isMultiBranch, true);
    assert.equal(escapedPair.branches.length, 2);

    const escapedInner = parseSearchQueryPlan('"a \\"OR\\" b" OR c');
    assert.equal(escapedInner.isMultiBranch, true);
    assert.equal(escapedInner.branches.length, 2);
    assert.equal(escapedInner.branches[0].rawBranch, '"a \\"OR\\" b"');
    assert.equal(escapedInner.branches[1].rawBranch, 'c');

    // Unclosed quote is treated as literal so OR still splits
    const unclosed = parseSearchQueryPlan('foo "unclosed OR bar');
    assert.equal(unclosed.isMultiBranch, true);
    assert.equal(unclosed.branches.length, 2);

    const balancedPlusUnclosed = parseSearchQueryPlan('"a OR b" "unclosed OR c');
    assert.equal(balancedPlusUnclosed.isMultiBranch, true);
    assert.equal(balancedPlusUnclosed.branches.length, 2);
    assert.equal(balancedPlusUnclosed.branches[0].rawBranch, '"a OR b" "unclosed');
    assert.equal(balancedPlusUnclosed.branches[1].rawBranch, 'c');

    // >8 branches truncates cleanly at 8 and does not turn tail into literal OR
    const tenBranches = parseSearchQueryPlan('b1 OR b2 OR b3 OR b4 OR b5 OR b6 OR b7 OR b8 OR b9 OR b10');
    assert.equal(tenBranches.isMultiBranch, true);
    assert.equal(tenBranches.branchesTruncated, true);
    assert.equal(tenBranches.branches.length, 8);
    assert.equal(tenBranches.branches.some(b => b.rawBranch.includes('b9') || b.rawBranch.includes('b10') || b.terms.includes('OR')), false);
  });

  it('executes OR branches with +15% multi-branch boost, CJK INSTR isolation, and literal edge cases', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-v11-or';

    writeConversationLog(brainDir, convId, 'transcript_full.jsonl', [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: 'Configured 5G uplink ok.' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: 'Configured Wi-Fi ok.' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:02:00Z', content: 'Got 5G Wi-Fi.' },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:03:00Z', content: 'Later 5G uplink ok.' },
      { step_index: 4, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:04:00Z', content: 'Checking foo_dup token once.' },
      { step_index: 5, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:05:00Z', content: 'Another branch_bar entry.' },
      { step_index: 6, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:06:00Z', content: 'Branch br8 hit and br9 skipped.' },
      { step_index: 7, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:07:00Z', content: 'Only br9 tail token and literal OR word.' },
      { step_index: 8, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:08:00Z', content: '甲乙，乙丙 与 丁戊，戊己 跨标点不相连。' },
      { step_index: 9, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:09:00Z', content: '独立命中 甲乙丙 分支。' },
      { step_index: 10, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:10:00Z', content: '独立命中 丁戊己 分支。' },
      { step_index: 11, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:11:00Z', content: 'Keywords NOT AND OR plus literal a OR b and foo or bar lowercase.' },
      { step_index: 12, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:12:00Z', content: 'Only alpha_q here without operator.' },
      { step_index: 13, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:13:00Z', content: 'Single char 锁 lock and 钥 key.' },
      { step_index: 14, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:14:00Z', content: 'Only 锁 here.' },
      { step_index: 15, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:15:00Z', content: 'Only 钥 here.' },
    ]);

    // "5G OR Wi-Fi" matches either branch and ranks multi-branch hit highest (+15% * (2 - 1))
    const relOr = searchTranscript(convId, '5G OR Wi-Fi', { sort: 'relevance' }, envOpts);
    assert.equal(relOr.hits[0].step_index, 2);
    assert.equal(relOr.hits[0].score, 1.15);
    assert.equal(relOr.hits.filter(h => h.step_index === 0 || h.step_index === 1 || h.step_index === 3).every(h => h.score === 1), true);

    const hybridOr = searchTranscript(convId, '5G OR Wi-Fi', { sort: 'hybrid' }, envOpts);
    assert.equal(hybridOr.hits[0].step_index, 2);
    assert.ok(hybridOr.hits[0].score > hybridOr.hits[1].score);

    // Duplicate 'foo_dup OR foo_dup' does NOT inflate score vs 'foo_dup'
    const singleScore = searchTranscript(convId, 'foo_dup', { sort: 'relevance' }, envOpts).hits[0].score;
    const dupScore = searchTranscript(convId, 'foo_dup OR foo_dup', { sort: 'relevance' }, envOpts).hits[0].score;
    assert.equal(dupScore, singleScore);

    // 'foo_dup OR OR branch_bar' yields 2 branches and hits both
    const doubleOrRes = searchTranscript(convId, 'foo_dup OR OR branch_bar', {}, envOpts);
    assert.deepEqual(doubleOrRes.hits.map(h => h.step_index).sort((a, b) => a - b), [4, 5]);

    // >8 branches truncates at 8, sets branches_truncated: true, does not turn tail into literal OR
    const truncRes = searchTranscript(
      convId,
      'br1 OR br2 OR br3 OR br4 OR br5 OR br6 OR br7 OR br8 OR br9 OR br10',
      {},
      envOpts,
    );
    assert.equal(truncRes.branches_truncated, true);
    assert.deepEqual(truncRes.hits.map(h => h.step_index), [6]);

    const truncMiss = searchTranscript(
      convId,
      'm1 OR m2 OR m3 OR m4 OR m5 OR m6 OR m7 OR m8 OR br9 OR br10',
      {},
      envOpts,
    );
    assert.equal(truncMiss.branches_truncated, true);
    assert.equal(truncMiss.totalMatches, 0);

    // Cross-branch CJK INSTR() isolation
    const cjkOr = searchTranscript(convId, '甲乙丙 OR 丁戊己', {}, envOpts);
    assert.deepEqual(cjkOr.hits.map(h => h.step_index).sort((a, b) => a - b), [9, 10]);

    const singleCjkOr = searchTranscript(convId, '锁 OR 钥', { sort: 'relevance' }, envOpts);
    assert.equal(singleCjkOr.hits[0].step_index, 13);
    assert.equal(singleCjkOr.hits[0].score, 1.15);
    assert.deepEqual(singleCjkOr.hits.map(h => h.step_index).sort((a, b) => a - b), [13, 14, 15]);

    // Literals, lowercase 'or', quoted '"a OR b"', trailing OR
    assert.deepEqual(searchTranscript(convId, 'NOT AND OR', { expand: false }, envOpts).hits.map(h => h.step_index), [11]);
    assert.deepEqual(searchTranscript(convId, 'foo or bar', { expand: false }, envOpts).hits.map(h => h.step_index), [11]);
    assert.deepEqual(searchTranscript(convId, '"a OR b"', { expand: false }, envOpts).hits.map(h => h.step_index), [11]);
    assert.deepEqual(searchTranscript(convId, 'alpha_q OR', { expand: false }, envOpts).hits.map(h => h.step_index), []);
    assert.deepEqual(searchTranscript(convId, 'foo_dup \\" OR branch_bar', {}, envOpts).hits.map(h => h.step_index).sort((a, b) => a - b), [4, 5]);
    assert.deepEqual(searchTranscript(convId, 'foo_dup "token OR branch_bar', {}, envOpts).hits.map(h => h.step_index).sort((a, b) => a - b), [4, 5]);
    assert.deepEqual(searchTranscript(convId, 'foo_dup " OR branch_bar', {}, envOpts).hits.map(h => h.step_index).sort((a, b) => a - b), [4, 5]);
  });
});

// ============================================================================
// 12. Two-Layer ReDoS Protection & mode="regex"
// ============================================================================
describe('12. Two-Layer ReDoS Protection & mode="regex"', () => {
  it('rejects all unsafe ReDoS patterns statically with INVALID_REGEX and accepts safe developer patterns', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-v11-regex-static';
    writeConversationLog(brainDir, convId, 'transcript_full.jsonl', [
      {
        step_index: 0,
        source: 'ERROR',
        type: 'ERROR_MESSAGE',
        created_at: '2026-12-01T10:00:00Z',
        error: 'connect ECONNREFUSED and ECONNRESET at https://example.com/api for foo_bar and fooabcbar',
      },
      {
        step_index: 1,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:01:00Z',
        content: 'Should not match word boundary test my_foo_bar_extra.',
      },
    ]);

    const unsafePatterns = [
      '(.+)+',
      '(a|aa)+',
      '([a-z]+){2,}',
      '[a-z0-9]+[a-z0-9]+[a-z0-9]+@',
      '\\w*\\w*\\w*\\w*\\w*\\w*!',
      `${'a?'.repeat(28)}${'a'.repeat(28)}`,
      '.*x?.*x?.*!',
      '[^!]*'.repeat(5),
      '(?:\\w+)(?:\\w+)',
      '\\1',
      '(?=a)',
      'a{1,200}',
      '.*.*',
      'a'.repeat(201),
      'abc\0def',
    ];

    for (const pattern of unsafePatterns) {
      assert.throws(
        () => compileSafeRegex(pattern),
        err => err && err.code === 'INVALID_REGEX',
        `Expected compileSafeRegex to reject ${JSON.stringify(pattern)}`,
      );
      const toolRes = executeToolCall(
        'transcript_search',
        { conversation_id: convId, query: pattern, mode: 'regex' },
        envOpts,
      );
      assert.equal(toolRes.isError, true, `Expected tool error for ${JSON.stringify(pattern)}`);
      assert.equal(JSON.parse(toolRes.content[0].text).code, 'INVALID_REGEX');
    }

    // Non-string, empty, whitespace-only, and oversized regex queries in tools.mjs all report INVALID_REGEX
    for (const badQuery of [123, null, '', '   ', `${'b'.repeat(201)}`]) {
      const toolRes = executeToolCall(
        'transcript_search',
        { conversation_id: convId, query: badQuery, mode: 'regex' },
        envOpts,
      );
      assert.equal(toolRes.isError, true, `Expected INVALID_REGEX for ${JSON.stringify(badQuery)}`);
      assert.equal(JSON.parse(toolRes.content[0].text).code, 'INVALID_REGEX');
    }

    const safePatterns = [
      'ECONNREFUSED|ECONNRESET',
      '\\bfoo_bar\\b',
      'https?://',
      'foo[a-z]+bar',
    ];
    for (const pattern of safePatterns) {
      assert.ok(compileSafeRegex(pattern) instanceof RegExp);
      const res = searchTranscript(convId, pattern, { mode: 'regex' }, envOpts);
      assert.equal(res.ok, true);
      assert.equal(res.match_mode, 'regex');
      assert.deepEqual(res.hits.map(h => h.step_index), [0]);
    }
  });

  it('centers regex snippet on match[0], preserves chars, and preempts ReDoS via worker_threads cleanly', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convSnippet = 'conv-v11-regex-snip';
    const longLine = `${'lead_pad '.repeat(60)}ERR_REGEX_TARGET_777${' tail_pad'.repeat(60)}`;

    writeConversationLog(brainDir, convSnippet, 'transcript_full.jsonl', [
      {
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:00:00Z',
        content: longLine,
      },
    ]);

    const snipRes = searchTranscript(convSnippet, 'err_regex_target_\\d+', { mode: 'regex' }, envOpts);
    assert.equal(snipRes.ok, true);
    assert.equal(snipRes.partial, false);
    assert.equal(snipRes.hits.length, 1);
    assert.ok(snipRes.hits[0].snippet.includes('ERR_REGEX_TARGET_777'));
    assert.ok(snipRes.hits[0].snippet.length <= 280);
    assert.equal(snipRes.hits[0].chars, longLine.length);

    // Preemption test: a.*a.*z on 16,000 'a's with deadlineMs: 80 terminates cleanly & worker recovers
    const convRedos = 'conv-v11-regex-preempt';
    writeConversationLog(brainDir, convRedos, 'transcript_full.jsonl', [
      {
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:00:00Z',
        content: 'a'.repeat(16000),
      },
    ]);
    syncConversationIndex(convRedos, envOpts);

    const t0 = performance.now();
    const preemptRes = searchTranscript(convRedos, 'a.*a.*z', { mode: 'regex', deadlineMs: 80 }, envOpts);
    const elapsedMs = performance.now() - t0;

    assert.equal(preemptRes.ok, true);
    assert.equal(preemptRes.partial, true);
    assert.equal(preemptRes.hits.length, 0);
    assert.ok(elapsedMs < 1500, `Worker preemption took too long: ${elapsedMs}ms`);

    // Subsequent regex search recovers cleanly with a fresh worker
    const recoverRes = searchTranscript(convSnippet, 'ERR_REGEX_TARGET_777', { mode: 'regex' }, envOpts);
    assert.equal(recoverRes.ok, true);
    assert.equal(recoverRes.partial, false);
    assert.equal(recoverRes.hits.length, 1);

    // Progressive checkpoint convergence: timed-out sync commits byte_offset > 0 and regex converges to hits > 0
    const convProg = 'conv-v11-prog-ckpt';
    const filler = 'checkpoint_progress_pad '.repeat(45); // ~1080 chars/step
    const progRecords = Array.from({ length: 1200 }, (_, i) => ({
      step_index: i,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T10:00:00Z',
      content: i === 1199
        ? `Step ${i} PROGRESSIVE_CHECKPOINT_TARGET_HIT ${filler}`
        : `Step ${i} ${filler}`,
    }));
    writeConversationLog(brainDir, convProg, 'transcript_full.jsonl', progRecords);

    let prevByteOffset = 0;
    let sawPartialSync = false;
    let syncDone = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const stepBudgetMs = 6 + attempt * 5;
      const stepSync = syncConversationIndex(convProg, { ...envOpts, deadlineAt: Date.now() + stepBudgetMs });
      if (stepSync.timedOut) {
        sawPartialSync = true;
        assert.equal(stepSync.partial, true);
        if (stepSync.byteOffset !== undefined) {
          assert.ok(stepSync.byteOffset >= prevByteOffset);
          prevByteOffset = stepSync.byteOffset;
        }
      } else {
        assert.equal(stepSync.ok, true);
        assert.equal(stepSync.totalSteps, 1200);
        syncDone = true;
        break;
      }
    }
    if (!syncDone) {
      const finalSync = syncConversationIndex(convProg, envOpts);
      assert.equal(finalSync.ok, true);
      assert.equal(finalSync.totalSteps, 1200);
    }
    if (sawPartialSync) {
      assert.ok(prevByteOffset > 0, 'Timed-out sync should commit partial byte_offset progress');
    }

    const convProgSearch = 'conv-v11-prog-regex';
    const progSearchRecords = Array.from({ length: 650 }, (_, i) => ({
      step_index: i,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T10:00:00Z',
      content: i === 649
        ? `Step ${i} PROGRESSIVE_REGEX_CONVERGE_HIT ${filler}`
        : `Step ${i} ${filler}`,
    }));
    writeConversationLog(brainDir, convProgSearch, 'transcript_full.jsonl', progSearchRecords);

    let convergedRes = null;
    for (let attempt = 0; attempt < 30; attempt += 1) {
      const attemptRes = searchTranscript(
        convProgSearch,
        'PROGRESSIVE_REGEX_CONVERGE_HIT',
        { mode: 'regex', deadlineMs: 25 + attempt * 10 },
        envOpts,
      );
      assert.equal(attemptRes.ok, true);
      if (!attemptRes.partial) {
        convergedRes = attemptRes;
        break;
      }
    }
    assert.ok(convergedRes, 'Expected progressive regex search to converge cleanly');
    assert.equal(convergedRes.partial, false);
    assert.equal(convergedRes.hits.length, 1);
    assert.equal(convergedRes.hits[0].step_index, 649);
  });
});

// ============================================================================
// 13. 3-Stage FTS, Bilingual Synonyms, longCjkGroups & Legacy v3 Migration
// ============================================================================
describe('13. 3-Stage FTS, Synonyms & Legacy v3 Migration', () => {
  it('supports Stage 2 CJK<->EN synonyms, longCjkGroups boundaries, expand:false, Stage 3 relaxation, and exact on 0 hits', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-v11-fts3';

    assert.equal(MAX_SYNONYMS_PER_TERM, 4);
    assert.equal(MAX_EXPANDED_CLAUSES, 24);
    assert.equal(expandTermSynonyms('锁').length, 0);
    for (const cluster of SYNONYM_CLUSTERS) {
      for (const term of cluster) {
        if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC\uFF70]/u.test(term)) {
          assert.ok(Array.from(term).length >= 2, `1-char CJK synonym forbidden: ${term}`);
        }
      }
    }

    writeConversationLog(brainDir, convId, 'transcript_full.jsonl', [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: 'Triggered automatic compaction after token limit.' },
      { step_index: 1, source: 'ERROR', type: 'ERROR_MESSAGE', created_at: '2026-12-01T10:01:00Z', error: 'Unhandled exception while opening cache.' },
      { step_index: 2, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:02:00Z', content: '上下，下文 subcontext ctx99 myctx 假命中防护测试。' },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:03:00Z', content: 'Preserved context budget cleanly.' },
      { step_index: 4, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:04:00Z', content: '跨会，会话 mycross-session cross-session2 假命中防护。' },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:05:00Z', content: 'Implemented cross session lookup support.' },
      { step_index: 6, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:06:00Z', content: 'Only relax_alpha_unique appears here.' },
      { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:07:00Z', content: 'Only relax_beta_unique appears here.' },
    ]);

    // Stage 2: CJK -> EN synonyms
    const compressSyn = searchTranscript(convId, '压缩', {}, envOpts);
    assert.equal(compressSyn.match_mode, 'expanded');
    assert.ok(compressSyn.expanded_terms.includes('compaction'));
    assert.deepEqual(compressSyn.hits.map(h => h.step_index), [0]);

    const errSyn = searchTranscript(convId, '报错', {}, envOpts);
    assert.equal(errSyn.match_mode, 'expanded');
    assert.ok(errSyn.expanded_terms.includes('exception'));
    assert.deepEqual(errSyn.hits.map(h => h.step_index), [1]);

    // longCjkGroups boundary safety: "上下文" expands to "context"/"ctx", does NOT false-match subcontext/ctx99/myctx
    const ctxBoundary = searchTranscript(convId, '上下文', {}, envOpts);
    assert.equal(ctxBoundary.match_mode, 'expanded');
    assert.deepEqual(ctxBoundary.hits.map(h => h.step_index), [3]);
    assert.equal(ctxBoundary.hits.some(h => h.step_index === 2), false);

    // Exact "ctx" with expand:false does NOT match "context" or "ctx99"
    const ctxExact = searchTranscript(convId, 'ctx', { expand: false }, envOpts);
    assert.equal(ctxExact.totalMatches, 0);

    // longCjkGroups boundary safety: "跨会话" expands to "cross-session" which DOES match "cross session" (and rejects mycross-session)
    const crossBoundary = searchTranscript(convId, '跨会话', {}, envOpts);
    assert.equal(crossBoundary.match_mode, 'expanded');
    assert.deepEqual(crossBoundary.hits.map(h => h.step_index), [5]);
    assert.equal(crossBoundary.hits.some(h => h.step_index === 4), false);

    const directHyphen = searchTranscript(convId, 'cross-session', {}, envOpts);
    assert.equal(directHyphen.match_mode, 'exact');
    assert.deepEqual(directHyphen.hits.map(h => h.step_index), [5]);

    // expand: false disables Stage 2 and Stage 3
    const noExpandSyn = searchTranscript(convId, '压缩', { expand: false }, envOpts);
    assert.equal(noExpandSyn.totalMatches, 0);
    assert.equal(noExpandSyn.match_mode, 'exact');
    assert.equal(noExpandSyn.expanded_terms, undefined);

    const noExpandRelax = searchTranscript(convId, 'relax_alpha_unique relax_beta_unique', { expand: false }, envOpts);
    assert.equal(noExpandRelax.totalMatches, 0);
    assert.equal(noExpandRelax.match_mode, 'exact');

    // Stage 3 multi-term AND -> OR relaxation
    const relaxedRes = searchTranscript(convId, 'relax_alpha_unique relax_beta_unique', {}, envOpts);
    assert.equal(relaxedRes.match_mode, 'relaxed');
    assert.deepEqual(relaxedRes.hits.map(h => h.step_index).sort((a, b) => a - b), [6, 7]);

    // 0 final hits ALWAYS reports match_mode: 'exact' (never 'relaxed' or 'expanded')
    const zeroAfterAllStages = searchTranscript(convId, '压缩 nonexistent_tail_999', {}, envOpts);
    assert.equal(zeroAfterAllStages.totalMatches, 0);
    assert.equal(zeroAfterAllStages.hits.length, 0);
    assert.equal(zeroAfterAllStages.match_mode, 'exact');

    const zeroRelaxCandidate = searchTranscript(convId, 'missing_term_one missing_term_two', {}, envOpts);
    assert.equal(zeroRelaxCandidate.totalMatches, 0);
    assert.equal(zeroRelaxCandidate.match_mode, 'exact');
  });

  it('auto-rebuilds legacy v3, incomplete v3, and v4 SQLite caches to Schema v5 without no-such-column errors', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);

    // Case A: full legacy v3 cache (steps lacks is_noise and fts_text)
    const convV3 = 'conv-v11-legacy-v3';
    writeConversationLog(brainDir, convV3, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Legacy v3 upgrade marker V3_REBUILD_TOKEN.' },
    ]);
    ensurePrivateCacheDir(envOpts);
    const dbPathV3 = resolveCacheDbPath(convV3, envOpts);
    const seedV3 = new DatabaseSync(dbPathV3);
    seedV3.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE steps (
        step_index INTEGER PRIMARY KEY,
        source TEXT NOT NULL,
        type TEXT NOT NULL,
        created_at TEXT NOT NULL,
        raw_text TEXT NOT NULL,
        preview_text TEXT NOT NULL,
        files_json TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61');
      INSERT INTO meta(key, value) VALUES ('schema_version', '3'), ('byte_offset', '50');
    `);
    seedV3.close();

    const syncV3 = syncConversationIndex(convV3, envOpts);
    assert.equal(syncV3.ok, true);
    assert.equal(syncV3.rebuilt, true);
    assert.equal(searchTranscript(convV3, 'V3_REBUILD_TOKEN', {}, envOpts).hits.length, 1);

    const checkV3 = new DatabaseSync(dbPathV3, { readOnly: true });
    const colsV3 = new Set(checkV3.prepare('PRAGMA table_info(steps)').all().map(c => c.name));
    const verV3 = checkV3.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    checkV3.close();
    assert.equal(colsV3.has('is_noise'), true);
    assert.equal(colsV3.has('fts_text'), true);
    assert.equal(verV3.value, '5');

    // Case B: incomplete legacy v3 cache (old steps missing is_noise/fts_text, AND missing meta & steps_fts)
    const convIncomplete = 'conv-v11-incomplete-v3';
    writeConversationLog(brainDir, convIncomplete, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Incomplete v3 recovery INCOMPLETE_V3_OK.' },
    ]);
    const dbPathInc = resolveCacheDbPath(convIncomplete, envOpts);
    const seedInc = new DatabaseSync(dbPathInc);
    seedInc.exec(`
      CREATE TABLE steps (
        step_index INTEGER PRIMARY KEY,
        source TEXT NOT NULL,
        type TEXT NOT NULL,
        created_at TEXT NOT NULL,
        raw_text TEXT NOT NULL,
        preview_text TEXT NOT NULL,
        files_json TEXT NOT NULL
      );
    `);
    seedInc.close();

    const resInc = searchTranscript(convIncomplete, 'INCOMPLETE_V3_OK', {}, envOpts);
    assert.equal(resInc.ok, true);
    assert.deepEqual(resInc.hits.map(h => h.step_index), [0]);
  });
});

// ============================================================================
// 14. XML Boilerplate Stripping & is_noise Filtering
// ============================================================================
describe('14. XML Boilerplate Stripping & is_noise Filtering', () => {
  it('strips >16k <CONTEXT_SUMMARY> before fts_text cap, preserves inner literal XML and full raw_text', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-v11-xml';

    const hugeSummary = 'summary_boilerplate_padding '.repeat(700); // > 19,000 chars
    assert.ok(hugeSummary.length > 16000);

    const longPrompt =
      `<ADDITIONAL_METADATA>\nActive Workspaces: /workspace/demo\n</ADDITIONAL_METADATA>\n` +
      `<USER_SETTINGS>\nouter_user_setting=secret_outer_cfg\n</USER_SETTINGS>\n` +
      `<CONTEXT_SUMMARY>\n${hugeSummary}\n</CONTEXT_SUMMARY>\n` +
      `<USER_REQUEST>\nFix TARGET_AFTER_HUGE_SUMMARY and preserve literal <USER_SETTINGS>inner_literal_cfg</USER_SETTINGS> block.\n</USER_REQUEST>`;

    const shortPrompt =
      `<CONTEXT_SUMMARY>\nbrief_outer_summary\n</CONTEXT_SUMMARY>\n` +
      `<USER_REQUEST>\nInspect SHORT_XML_TARGET now.\n</USER_REQUEST>`;

    const norm = normalizeStepRecord({
      step_index: 0,
      source: 'USER',
      type: 'USER_INPUT',
      created_at: '2026-12-01T10:00:00Z',
      content: longPrompt,
    });
    assert.ok(norm.raw_text.includes('<CONTEXT_SUMMARY>'));
    assert.equal(norm.fts_text.includes('summary_boilerplate_padding'), false);
    assert.equal(norm.fts_text.includes('secret_outer_cfg'), false);
    assert.ok(norm.fts_text.includes('TARGET_AFTER_HUGE_SUMMARY'));
    assert.ok(norm.fts_text.includes('<USER_SETTINGS>inner_literal_cfg</USER_SETTINGS>'));
    assert.ok(norm.preview_text.includes('TARGET_AFTER_HUGE_SUMMARY'));

    // Unclosed leading <USER_REQUEST> preserves trailing prompt text
    assert.equal(
      cleanUserPromptText('<USER_REQUEST>\nTruncated prompt body without closing tag'),
      'Truncated prompt body without closing tag',
    );

    // Literal <USER_REQUEST>inner</USER_REQUEST> pasted inside outer <USER_REQUEST> stays intact in fts_text
    const nestedReqPrompt =
      `<CONTEXT_SUMMARY>\ndrop_outer_summary\n</CONTEXT_SUMMARY>\n` +
      `<USER_REQUEST>\nSample:\n<USER_REQUEST>inner_request_body</USER_REQUEST>\nKeep AFTER_INNER_REQ_TOKEN.\n</USER_REQUEST>`;
    const cleanedNested = cleanUserPromptText(nestedReqPrompt);
    assert.equal(cleanedNested.includes('drop_outer_summary'), false);
    assert.ok(cleanedNested.includes('<USER_REQUEST>inner_request_body</USER_REQUEST>'));
    assert.ok(cleanedNested.includes('AFTER_INNER_REQ_TOKEN'));
    const normNested = normalizeStepRecord({
      step_index: 2,
      source: 'USER',
      type: 'USER_INPUT',
      created_at: '2026-12-01T10:02:00Z',
      content: nestedReqPrompt,
    });
    assert.ok(normNested.fts_text.includes('<USER_REQUEST>inner_request_body</USER_REQUEST>'));
    assert.ok(normNested.fts_text.includes('AFTER_INNER_REQ_TOKEN'));

    // parseJsonlFd returns timedOut: true when deadlineAt expires mid-processing or on the final line
    const fdMidPath = join(brainDir, 'timeout-mid.jsonl');
    writeFileSync(
      fdMidPath,
      `${JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', content: 'line zero' })}\n` +
        `${JSON.stringify({ step_index: 1, source: 'USER', type: 'USER_INPUT', content: 'line one' })}\n`,
      'utf8',
    );
    const fdMid = openSync(fdMidPath, 'r');
    try {
      const deadlineMid = Date.now() + 20;
      const midRes = parseJsonlFd(
        fdMid,
        0,
        statSync(fdMidPath).size,
        () => {
          while (Date.now() < deadlineMid + 2) {
            // Busy-wait past deadline during line emission
          }
        },
        { deadlineAt: deadlineMid },
      );
      assert.equal(midRes.timedOut, true);
      assert.equal(midRes.processedLines, 1);
    } finally {
      closeSync(fdMid);
    }

    const fdTailPath = join(brainDir, 'timeout-tail.jsonl');
    writeFileSync(
      fdTailPath,
      JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', content: 'final line without newline' }),
      'utf8',
    );
    const fdTail = openSync(fdTailPath, 'r');
    try {
      const deadlineTail = Date.now() + 20;
      const tailRes = parseJsonlFd(
        fdTail,
        0,
        statSync(fdTailPath).size,
        () => {
          while (Date.now() < deadlineTail + 2) {
            // Busy-wait past deadline on trailing line
          }
        },
        { deadlineAt: deadlineTail },
      );
      assert.equal(tailRes.timedOut, true);
      assert.equal(tailRes.processedLines, 1);
    } finally {
      closeSync(fdTail);
    }

    for (const [label, body] of [
      ['ws-tail', '   '],
      ['bad-json-tail', '{"incomplete_tail":'],
      ['non-obj-tail', '[1,2,3]'],
    ]) {
      const p = join(brainDir, `timeout-${label}.jsonl`);
      writeFileSync(p, body, 'utf8');
      const fd = openSync(p, 'r');
      try {
        const expiredRes = parseJsonlFd(fd, 0, statSync(p).size, () => {}, { deadlineAt: Date.now() });
        assert.equal(expiredRes.timedOut, true, `Expected timedOut: true for ${label}`);
      } finally {
        closeSync(fd);
      }
    }

    writeConversationLog(brainDir, convId, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: longPrompt },
      { step_index: 1, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:01:00Z', content: shortPrompt },
    ]);

    assert.deepEqual(searchTranscript(convId, 'TARGET_AFTER_HUGE_SUMMARY', {}, envOpts).hits.map(h => h.step_index), [0]);
    assert.deepEqual(searchTranscript(convId, 'inner_literal_cfg', {}, envOpts).hits.map(h => h.step_index), [0]);
    assert.equal(searchTranscript(convId, 'summary_boilerplate_padding', {}, envOpts).totalMatches, 0);
    assert.equal(searchTranscript(convId, 'secret_outer_cfg', {}, envOpts).totalMatches, 0);

    // transcript_read_steps returns raw_text intact with XML headers preserved
    const readLong = readTranscriptSteps(convId, 0, 0, { max_chars: 3800 }, envOpts);
    assert.ok(readLong.steps[0].content.includes('<ADDITIONAL_METADATA>'));
    assert.ok(readLong.steps[0].content.includes('<CONTEXT_SUMMARY>'));

    const readShort = readTranscriptSteps(convId, 1, 1, { max_chars: 3800 }, envOpts);
    assert.equal(readShort.steps[0].content, shortPrompt);
  });

  it('suppresses SYSTEM_MESSAGE, CHECKPOINT, and anchored harness noise on all/tool while keeping legit mid-body reads', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-v11-noise';

    writeConversationLog(brainDir, convId, 'transcript_full.jsonl', [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '2026-12-01T10:00:00Z', content: 'NOISE_MARKER_KEY system notice.' },
      { step_index: 1, source: 'SYSTEM', type: 'CHECKPOINT', created_at: '2026-12-01T10:01:00Z', content: 'NOISE_MARKER_KEY checkpoint snapshot.' },
      { step_index: 2, source: 'TOOL', type: 'GENERIC', created_at: '2026-12-01T10:02:00Z', content: '  [AGY-CONTEXT-GUARD REHYDRATE v1] NOISE_MARKER_KEY injected.' },
      { step_index: 3, source: 'TOOL', type: 'GENERIC', created_at: '2026-12-01T10:03:00Z', content: 'The following system message was injected\n<CONTEXT_SUMMARY>NOISE_MARKER_KEY summary</CONTEXT_SUMMARY>' },
      { step_index: 4, source: 'TOOL', type: 'GENERIC', created_at: '2026-12-01T10:04:00Z', content: 'Reading src/extractor.mjs lines:\nconst tag = "<CONTEXT_SUMMARY>";\n// # Resuming from a compaction\nNOISE_MARKER_KEY legit tool read.' },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:05:00Z', content: 'Discussed <CONTEXT_SUMMARY> and NOISE_MARKER_KEY in docs.' },
      { step_index: 6, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:06:00Z', content: 'Check NOISE_MARKER_KEY behavior.' },
    ]);

    const defaultAll = searchTranscript(convId, 'NOISE_MARKER_KEY', { role: 'all' }, envOpts);
    assert.deepEqual(defaultAll.hits.map(h => h.step_index).sort((a, b) => a - b), [4, 5, 6]);

    const defaultTool = searchTranscript(convId, 'NOISE_MARKER_KEY', { role: 'tool' }, envOpts);
    assert.deepEqual(defaultTool.hits.map(h => h.step_index), [4]);

    const withSysAll = searchTranscript(convId, 'NOISE_MARKER_KEY', { role: 'all', include_system: true }, envOpts);
    assert.deepEqual(withSysAll.hits.map(h => h.step_index).sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6]);

    const withSysTool = searchTranscript(convId, 'NOISE_MARKER_KEY', { role: 'tool', include_system: true }, envOpts);
    assert.deepEqual(withSysTool.hits.map(h => h.step_index).sort((a, b) => a - b), [2, 3, 4]);

    const roleSystem = searchTranscript(convId, 'NOISE_MARKER_KEY', { role: 'system' }, envOpts);
    assert.deepEqual(roleSystem.hits.map(h => h.step_index).sort((a, b) => a - b), [0, 1]);

    // Same noise suppression applies in regex mode
    const regexTool = searchTranscript(convId, 'NOISE_MARKER_KEY', { mode: 'regex', role: 'tool' }, envOpts);
    assert.deepEqual(regexTool.hits.map(h => h.step_index), [4]);

    // Timeline respects is_noise vs include_system
    const timelineDefault = getTranscriptTimeline(convId, { kind: 'all', limit: 20 }, envOpts);
    assert.deepEqual(timelineDefault.entries.map(e => e.step_index).sort((a, b) => a - b), [4, 5, 6]);

    const timelineWithSys = getTranscriptTimeline(convId, { kind: 'all', limit: 20, include_system: true }, envOpts);
    assert.deepEqual(timelineWithSys.entries.map(e => e.step_index).sort((a, b) => a - b), [0, 1, 2, 3, 4, 5, 6]);
  });
});

// ============================================================================
// 15. around_step / window & chars Counts
// ============================================================================
describe('15. around_step/window & chars Counts', () => {
  it('supports around_step with default/bounded window, rejects mixed range args, and reports chars across tools', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);
    const convId = 'conv-v11-around';

    const longBody = 'CHARS_MARKER '.repeat(70); // 910 chars
    const records = Array.from({ length: 16 }, (_, i) => ({
      step_index: i,
      source: i % 2 === 0 ? 'USER' : 'MODEL',
      type: i % 2 === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE',
      created_at: `2026-12-01T10:${String(i).padStart(2, '0')}:00Z`,
      content: i === 6 ? longBody : `Step ${i} body`,
    }));
    writeConversationLog(brainDir, convId, 'transcript_full.jsonl', records);

    // Default window = 2 -> [4..8]
    const defaultWin = executeToolCall(
      'transcript_read_steps',
      { conversation_id: convId, around_step: 6 },
      envOpts,
    );
    assert.notEqual(defaultWin.isError, true);
    const defaultPayload = JSON.parse(defaultWin.content[0].text);
    assert.equal(defaultPayload.around_step, 6);
    assert.equal(defaultPayload.window, 2);
    assert.equal(defaultPayload.startStep, 4);
    assert.equal(defaultPayload.endStep, 8);
    assert.deepEqual(defaultPayload.steps.map(s => s.step_index), [4, 5, 6, 7, 8]);

    // Clamps lower bound to 0
    const clampLow = readTranscriptSteps(convId, null, null, { around_step: 1, window: 4 }, envOpts);
    assert.equal(clampLow.startStep, 0);
    assert.equal(clampLow.endStep, 5);
    assert.deepEqual(clampLow.steps.map(s => s.step_index), [0, 1, 2, 3, 4, 5]);

    // Bounds 0 and 10
    const winZero = readTranscriptSteps(convId, null, null, { around_step: 6, window: 0 }, envOpts);
    assert.deepEqual(winZero.steps.map(s => s.step_index), [6]);
    assert.equal(winZero.steps[0].chars, longBody.length);

    const winTen = readTranscriptSteps(convId, null, null, { around_step: 6, window: 10 }, envOpts);
    assert.equal(winTen.startStep, 0);
    assert.equal(winTen.endStep, 16);
    assert.equal(winTen.steps.length, 16);

    // Chars preserved across search (FTS & regex), timeline, and truncated read_steps
    const searchFts = searchTranscript(convId, 'CHARS_MARKER', {}, envOpts);
    assert.equal(searchFts.hits[0].chars, longBody.length);
    const searchRe = searchTranscript(convId, 'CHARS_MARKER', { mode: 'regex' }, envOpts);
    assert.equal(searchRe.hits[0].chars, longBody.length);
    const timeline = getTranscriptTimeline(convId, { kind: 'all', limit: 20 }, envOpts);
    const tlStep6 = timeline.entries.find(e => e.step_index === 6);
    assert.equal(tlStep6.chars, longBody.length);
    const readClipped = readTranscriptSteps(convId, null, null, { around_step: 6, window: 0, max_chars: 200 }, envOpts);
    assert.equal(readClipped.steps[0].chars, longBody.length);
    assert.equal(readClipped.steps[0].truncated, true);

    // Invalid combinations and bounds
    const badCombos = [
      { conversation_id: convId, start_step: 0, end_step: 2, around_step: 1 },
      { conversation_id: convId, start_step: 0, end_step: 2, window: 2 },
      { conversation_id: convId, window: 2 },
      { conversation_id: convId },
      { conversation_id: convId, around_step: 6, window: -1 },
      { conversation_id: convId, around_step: 6, window: 11 },
      { conversation_id: convId, around_step: Number.MAX_SAFE_INTEGER, window: 2 },
    ];
    for (const args of badCombos) {
      const errRes = executeToolCall('transcript_read_steps', args, envOpts);
      assert.equal(errRes.isError, true, `Expected error for ${JSON.stringify(args)}`);
      assert.equal(JSON.parse(errRes.content[0].text).code, 'INVALID_ARGUMENT');
    }
  });
});

// ============================================================================
// 16. transcript_list_sessions
// ============================================================================
describe('16. transcript_list_sessions', () => {
  it('orders by reverse mtimeNs, filters query/workspace (Win vs POSIX), preserves >64KiB single-line, skips symlinks, fits <=4096B', (t) => {
    const { root, brainDir, envOpts } = makeSandbox(t);

    const oldFile = writeConversationLog(brainDir, 'conv-list-old', 'transcript_full.jsonl', [
      {
        step_index: 0,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T08:00:00Z',
        content: 'Active Workspaces: D:\\projects\\win-service\n\n<USER_REQUEST>\nFix Windows service retry.\n</USER_REQUEST>',
      },
    ]).filePath;

    const midFile = writeConversationLog(brainDir, 'conv-list-mid', 'transcript_full.jsonl', [
      {
        step_index: 0,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T09:00:00Z',
        workspace: '/srv/posix\\dir',
        content: 'Debug cache_budget_needle on POSIX workspace.',
      },
    ]).filePath;

    const singleLineBigPayload = `${JSON.stringify({
      step_index: 0,
      source: 'USER',
      type: 'USER_INPUT',
      created_at: '2026-12-01T10:00:00Z',
      content: `Active Workspaces: /srv/projects/bigline-app\n\n<USER_REQUEST>\nBIG_SINGLE_LINE_SESSION "escaped\\"quote"\n</USER_REQUEST> ${'x'.repeat(70000)}`,
    })}\n`;
    assert.ok(Buffer.byteLength(singleLineBigPayload, 'utf8') > 65536);
    const bigSingleFile = writeConversationLog(brainDir, 'conv-list-single-big', 'transcript_full.jsonl', singleLineBigPayload).filePath;

    const uncFile = writeConversationLog(brainDir, 'conv-list-unc', 'transcript_full.jsonl', [
      {
        step_index: 0,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T08:30:00Z',
        content: 'Active Workspaces: \\\\filesrv\\teamshare\\win-repo\n\n<USER_REQUEST>\nCheck UNC workspace normalization.\n</USER_REQUEST>',
      },
    ]).filePath;

    const emptyFile = writeConversationLog(brainDir, 'conv-list-empty', 'transcript_full.jsonl', '').filePath;

    // Distinct mtimes so ordering is deterministic: single-big > mid > unc > old > empty
    const baseSec = Math.floor(Date.now() / 1000) - 200;
    utimesSync(emptyFile, baseSec + 10, baseSec + 10);
    utimesSync(oldFile, baseSec + 20, baseSec + 20);
    utimesSync(uncFile, baseSec + 25, baseSec + 25);
    utimesSync(midFile, baseSec + 30, baseSec + 30);
    utimesSync(bigSingleFile, baseSec + 40, baseSec + 40);

    // Also place a symlinked session dir, symlinked file, invalid dir, and regular file in brainDir
    const outsideDir = join(root, 'outside-list');
    mkdirSync(join(outsideDir, '.system_generated', 'logs'), { recursive: true });
    writeFileSync(
      join(outsideDir, '.system_generated', 'logs', 'transcript_full.jsonl'),
      `${JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', content: 'OUTSIDE_SECRET_SESSION' })}\n`,
      'utf8',
    );
    const symDirOk = trySymlink(outsideDir, join(brainDir, 'conv-list-symdir'), 'dir');
    const symLogs = join(brainDir, 'conv-list-symfile', '.system_generated', 'logs');
    mkdirSync(symLogs, { recursive: true });
    const symFileOk = trySymlink(
      join(outsideDir, '.system_generated', 'logs', 'transcript_full.jsonl'),
      join(symLogs, 'transcript_full.jsonl'),
      'file',
    );
    mkdirSync(join(brainDir, '.hidden-invalid-conv'), { recursive: true });
    writeFileSync(join(brainDir, 'not-a-dir-entry.txt'), 'ignore', 'utf8');

    const listedDefault = listRecentSessions({}, envOpts);
    assert.equal(listedDefault.ok, true);
    assert.deepEqual(
      listedDefault.sessions.map(s => s.conversation_id),
      ['conv-list-single-big', 'conv-list-mid', 'conv-list-unc', 'conv-list-old'],
    );
    const bigEntry = listedDefault.sessions.find(s => s.conversation_id === 'conv-list-single-big');
    assert.ok(bigEntry.approx_steps >= 1);
    assert.ok(bigEntry.size_bytes > 65536);
    assert.ok(bigEntry.first_prompt.includes('BIG_SINGLE_LINE_SESSION'));
    assert.ok(bigEntry.workspaces.includes('/srv/projects/bigline-app'));

    // >64 KiB single-line session is discoverable by query, workspace filter, and cross-session search
    assert.deepEqual(
      listRecentSessions({ query: 'BIG_SINGLE_LINE_SESSION' }, envOpts).sessions.map(s => s.conversation_id),
      ['conv-list-single-big'],
    );
    assert.deepEqual(
      listRecentSessions({ workspace: '/srv/projects/bigline-app' }, envOpts).sessions.map(s => s.conversation_id),
      ['conv-list-single-big'],
    );
    const bigCross = searchAcrossSessions('BIG_SINGLE_LINE_SESSION', { workspace: '/srv/projects/bigline-app' }, envOpts);
    assert.deepEqual(bigCross.hits.map(h => h.conversation_id), ['conv-list-single-big']);

    if (symDirOk || symFileOk) {
      assert.equal(listedDefault.sessions.some(s => s.conversation_id.includes('sym')), false);
    }

    // include_empty: true surfaces empty session
    const listedWithEmpty = listRecentSessions({ include_empty: true }, envOpts);
    assert.deepEqual(
      listedWithEmpty.sessions.map(s => s.conversation_id),
      ['conv-list-single-big', 'conv-list-mid', 'conv-list-unc', 'conv-list-old', 'conv-list-empty'],
    );

    // Windows backslash, UNC path, vs POSIX slash workspace filter behavior
    const winBackslash = listRecentSessions({ workspace: 'D:\\projects\\win-service' }, envOpts);
    assert.deepEqual(winBackslash.sessions.map(s => s.conversation_id), ['conv-list-old']);

    const winForward = listRecentSessions({ workspace: 'D:/projects/win-service' }, envOpts);
    assert.deepEqual(winForward.sessions.map(s => s.conversation_id), ['conv-list-old']);

    const uncBackslash = listRecentSessions({ workspace: '\\\\filesrv\\teamshare\\win-repo' }, envOpts);
    assert.deepEqual(uncBackslash.sessions.map(s => s.conversation_id), ['conv-list-unc']);

    const posixMismatch = listRecentSessions({ workspace: '/srv/posix/dir' }, envOpts);
    assert.equal(posixMismatch.sessions.length, 0);

    const posixExactBackslash = listRecentSessions({ workspace: '/srv/posix\\dir' }, envOpts);
    assert.deepEqual(posixExactBackslash.sessions.map(s => s.conversation_id), ['conv-list-mid']);

    // query filter matches prompt/workspace/conversation_id
    assert.deepEqual(listRecentSessions({ query: 'cache_budget_needle' }, envOpts).sessions.map(s => s.conversation_id), ['conv-list-mid']);
    assert.deepEqual(listRecentSessions({ query: 'conv-list-old' }, envOpts).sessions.map(s => s.conversation_id), ['conv-list-old']);

    // EACCES discovery error must propagate partial: true on non-root POSIX
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const { brainDir: permBrain, envOpts: permOpts } = makeSandbox(t, 'agy-ts-list-eacces-');
      writeConversationLog(permBrain, 'conv-eacces-ok', 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Accessible session' },
      ]);
      writeConversationLog(permBrain, 'conv-eacces-locked', 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:01:00Z', content: 'Locked session' },
      ]);
      const lockedDir = join(permBrain, 'conv-eacces-locked');
      chmodSync(lockedDir, 0o000);
      try {
        const eaccesRes = listRecentSessions({}, permOpts);
        assert.equal(eaccesRes.ok, true);
        assert.equal(eaccesRes.partial, true);
        assert.ok(eaccesRes.total_scanned >= 2);
        assert.deepEqual(eaccesRes.sessions.map(s => s.conversation_id), ['conv-eacces-ok']);
      } finally {
        chmodSync(lockedDir, 0o700);
      }
    }

    // MAX_DISCOVERY_CANDIDATES (500) caps excessive brain directory scanning cleanly with partial: true
    assert.equal(MAX_DISCOVERY_CANDIDATES, 500);
    const { brainDir: capBrain, envOpts: capOpts } = makeSandbox(t, 'agy-ts-list-cap500-');
    for (let i = 0; i < 505; i += 1) {
      mkdirSync(join(capBrain, `conv-cap-${String(i).padStart(3, '0')}`), { recursive: true });
    }
    const capRes = listRecentSessions({}, capOpts);
    assert.equal(capRes.ok, true);
    assert.equal(capRes.partial, true);
    assert.deepEqual(capRes.sessions, []);

    // <= 4096 UTF-8 bytes valid JSON even on many sessions with oversized CJK prompts & workspaces
    const { brainDir: bigBrain, envOpts: bigOpts } = makeSandbox(t, 'agy-ts-list-budget-');
    const cjkPrompt = '超长中文会话列表提示词测试预算限制'.repeat(20);
    for (let i = 0; i < 20; i += 1) {
      writeConversationLog(bigBrain, `conv-budget-${String(i).padStart(2, '0')}`, 'transcript_full.jsonl', [
        {
          step_index: 0,
          source: 'USER',
          type: 'USER_INPUT',
          created_at: '2026-12-01T10:00:00Z',
          workspaces: [
            `/srv/projects/very-long-workspace-alpha-${i}-${'w'.repeat(100)}`,
            `/srv/projects/very-long-workspace-beta-${i}-${'w'.repeat(100)}`,
            `/srv/projects/very-long-workspace-gamma-${i}-${'w'.repeat(100)}`,
          ],
          content: cjkPrompt,
        },
      ]);
    }

    const listTool = executeToolCall('transcript_list_sessions', { limit: 30 }, bigOpts);
    assert.notEqual(listTool.isError, true);
    const listText = listTool.content[0].text;
    assert.ok(Buffer.byteLength(listText, 'utf8') <= MAX_RESPONSE_BYTES);
    const parsedList = JSON.parse(listText);
    assert.equal(parsedList.ok, true);
    assert.ok(parsedList.sessions.length >= 1);

    // Single oversized session forced through Phase 6 byte fitter remains valid <= 4096 bytes
    const hugeSingle = fitPayloadToByteLimit({
      ok: true,
      sessions: [{
        conversation_id: 'conv-oversized-single',
        updated_at: '2026-12-01T10:00:00Z',
        started_at: '2026-12-01T10:00:00Z',
        approx_steps: 10,
        size_bytes: 2048,
        first_prompt: '多字节中文标题'.repeat(600),
        workspaces: [
          `/srv/projects/w1-${'a'.repeat(140)}`,
          `/srv/projects/w2-${'b'.repeat(140)}`,
          `/srv/projects/w3-${'c'.repeat(140)}`,
        ],
      }],
      total_scanned: 1,
      partial: false,
    }, MAX_RESPONSE_BYTES);
    assert.ok(Buffer.byteLength(hugeSingle.text, 'utf8') <= MAX_RESPONSE_BYTES);
    assert.equal(JSON.parse(hugeSingle.text).ok, true);
  });
});

// ============================================================================
// 17. Cross-Session Search (conversation_id: "*")
// ============================================================================
describe('17. Cross-Session Search (conversation_id: "*")', () => {
  it('enforces wildcard validation guards, global Stage 1 precedence, and cold >25 MiB skip without empty sqlite', (t) => {
    const { brainDir, envOpts } = makeSandbox(t);

    // validateConversationId('*') strictly rejects '*'
    assert.throws(
      () => validateConversationId('*'),
      err => err && err.code === 'INVALID_CONVERSATION_ID',
    );

    // read_steps & timeline reject '*'
    for (const [tool, args] of [
      ['transcript_read_steps', { conversation_id: '*', start_step: 0, end_step: 1 }],
      ['transcript_timeline', { conversation_id: '*' }],
    ]) {
      const res = executeToolCall(tool, args, envOpts);
      assert.equal(res.isError, true);
      assert.equal(JSON.parse(res.content[0].text).code, 'INVALID_CONVERSATION_ID');
    }

    // search with '*' rejects after_step/before_step; single-session rejects max_sessions/workspace
    for (const args of [
      { conversation_id: '*', query: 'foo', after_step: 0 },
      { conversation_id: '*', query: 'foo', before_step: 5 },
      { conversation_id: 'conv-v11-a', query: 'foo', max_sessions: 3 },
      { conversation_id: 'conv-v11-a', query: 'foo', workspace: '/srv/projects/demo' },
    ]) {
      const res = executeToolCall('transcript_search', args, envOpts);
      assert.equal(res.isError, true);
      assert.equal(JSON.parse(res.content[0].text).code, 'INVALID_ARGUMENT');
    }

    // Global Stage 1 exact precedence over Stage 2 across sessions
    const olderExactFile = writeConversationLog(brainDir, '11111111-2222-4333-8444-555555555555', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T08:00:00Z', content: '这里记录了精确匹配的 压缩 流程。' },
    ]).filePath;
    const newerSynFile = writeConversationLog(brainDir, 'conv-v11-newer-syn', 'transcript_full.jsonl', [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T12:00:00Z', content: 'Recent compaction run completed and threw exception.' },
    ]).filePath;

    const baseSec = Math.floor(Date.now() / 1000) - 100;
    utimesSync(olderExactFile, baseSec + 10, baseSec + 10);
    utimesSync(newerSynFile, baseSec + 50, baseSec + 50);

    const globalExact = searchAcrossSessions('压缩', {}, envOpts);
    assert.equal(globalExact.ok, true);
    assert.equal(globalExact.cross_session, true);
    assert.equal(globalExact.match_mode, 'exact');
    assert.deepEqual(globalExact.hits.map(h => h.conversation_id), ['11111111-2222-4333-8444-555555555555']);

    // When Stage 1 has 0 hits across ALL sessions, Stage 2 expands globally
    const globalExpanded = searchAcrossSessions('报错', {}, envOpts);
    assert.equal(globalExpanded.match_mode, 'expanded');
    assert.deepEqual(globalExpanded.hits.map(h => h.conversation_id), ['conv-v11-newer-syn']);

    // Cold > 25 MiB file skipped cleanly WITHOUT creating empty .sqlite cache file (FTS & regex)
    const { brainDir: lgBrain, envOpts: lgOpts } = makeSandbox(t, 'agy-ts-cold25-');
    const step0 = `${JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'COLD_26MB_HEAD_PROMPT CROSS_SMALL_NEEDLE' })}\n`;
    const bigPadLen = 25 * 1024 * 1024 + 4096;
    const step1 = `${JSON.stringify({ step_index: 1, source: 'TOOL', type: 'GENERIC', created_at: '2026-12-01T10:01:00Z', content: 'p'.repeat(bigPadLen) })}\n`;
    const hugeFile = writeConversationLog(lgBrain, 'conv-cold-over-25mb', 'transcript_full.jsonl', step0 + step1).filePath;
    const smallFile = writeConversationLog(lgBrain, 'conv-small-valid', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T11:00:00Z', content: 'Found CROSS_SMALL_NEEDLE in normal session.' },
    ]).filePath;
    utimesSync(hugeFile, baseSec + 20, baseSec + 20);
    utimesSync(smallFile, baseSec + 30, baseSec + 30);

    const coldFts = searchAcrossSessions('CROSS_SMALL_NEEDLE', { max_sessions: 6 }, lgOpts);
    assert.equal(coldFts.ok, true);
    assert.equal(coldFts.skipped_large, 1);
    assert.equal(coldFts.partial, true);
    assert.equal(coldFts.sessions_searched, 1);
    assert.deepEqual(coldFts.hits.map(h => h.conversation_id), ['conv-small-valid']);

    const skippedDbPath = resolveCacheDbPath('conv-cold-over-25mb', lgOpts);
    assert.equal(existsSync(skippedDbPath), false);
    assert.equal(existsSync(`${skippedDbPath}-wal`), false);
    assert.equal(existsSync(`${skippedDbPath}-shm`), false);

    const coldRegex = searchAcrossSessions('CROSS_SMALL_NEEDLE', { mode: 'regex', max_sessions: 6 }, lgOpts);
    assert.equal(coldRegex.ok, true);
    assert.equal(coldRegex.skipped_large, 1);
    assert.equal(coldRegex.partial, true);
    assert.equal(coldRegex.sessions_searched, 1);
    assert.deepEqual(coldRegex.hits.map(h => h.conversation_id), ['conv-small-valid']);
    assert.equal(existsSync(skippedDbPath), false);
  });
});

// ============================================================================
// 18. Installer Swap Hardening & Rollback Safety
// ============================================================================
describe('18. Installer Swap Hardening & Rollback Safety', () => {
  it('rejects foreign non-empty target, verifies 4 eager tools & 10 src modules, and rolls back safely on failure', async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'agy-ts-swap-'));
    t.after(() => {
      rmSync(root, { recursive: true, force: true });
    });

    // Rejects non-empty foreign target without plugin.json
    const foreignNoManifest = join(root, 'foreign-no-manifest');
    mkdirSync(foreignNoManifest, { recursive: true });
    writeFileSync(join(foreignNoManifest, 'important.txt'), 'do-not-delete', 'utf8');
    assert.throws(
      () => installPlugin({ repoRoot: REPO_ROOT, targetDir: foreignNoManifest }),
      /Refusing to overwrite existing non-empty directory/,
    );
    assert.equal(readFileSync(join(foreignNoManifest, 'important.txt'), 'utf8'), 'do-not-delete');

    // Rejects non-empty foreign target with mismatched plugin.json name
    const foreignOtherPlugin = join(root, 'foreign-other-plugin');
    mkdirSync(foreignOtherPlugin, { recursive: true });
    writeFileSync(join(foreignOtherPlugin, 'plugin.json'), JSON.stringify({ name: 'other-plugin' }), 'utf8');
    writeFileSync(join(foreignOtherPlugin, 'keep.txt'), 'foreign-keep', 'utf8');
    assert.throws(
      () => installPlugin({ repoRoot: REPO_ROOT, targetDir: foreignOtherPlugin }),
      /Refusing to overwrite existing non-empty directory/,
    );
    assert.equal(readFileSync(join(foreignOtherPlugin, 'keep.txt'), 'utf8'), 'foreign-keep');

    // Rejects directory containing .git
    const foreignGitDir = join(root, 'foreign-git');
    mkdirSync(join(foreignGitDir, '.git'), { recursive: true });
    writeFileSync(join(foreignGitDir, 'plugin.json'), JSON.stringify({ name: PLUGIN_ID }), 'utf8');
    assert.throws(
      () => installPlugin({ repoRoot: REPO_ROOT, targetDir: foreignGitDir }),
      /\.git/,
    );

    // Fresh install retains mcp_config.json 4 eager:true tools and all 9 src/ modules
    const installParent = join(root, 'installs');
    const liveTarget = join(installParent, PLUGIN_ID);
    installPlugin({ repoRoot: REPO_ROOT, targetDir: liveTarget });

    const installedMcp = validateMcpConfig(join(liveTarget, 'mcp_config.json'));
    assert.deepEqual(
      Object.keys(installedMcp.mcpServers.fts.tools),
      ['transcript_search', 'transcript_read_steps', 'transcript_timeline', 'transcript_list_sessions'],
    );
    for (const toolCfg of Object.values(installedMcp.mcpServers.fts.tools)) {
      assert.equal(toolCfg.eager, true);
    }

    const expectedSrcModules = [
      'paths.mjs',
      'tokenizer.mjs',
      'extractor.mjs',
      'synonyms.mjs',
      'sessions.mjs',
      'cache-gc.mjs',
      'store.mjs',
      'tools.mjs',
      'mcp-server.mjs',
      'regex-worker.mjs',
    ];
    for (const modName of expectedSrcModules) {
      assert.equal(existsSync(join(liveTarget, 'src', modName)), true, `Missing src/${modName}`);
    }

    // validateMcpConfig rejects missing eager:true or missing tool
    const badMcpPath = join(root, 'bad-mcp.json');
    const badMcpObj = structuredClone(installedMcp);
    badMcpObj.mcpServers.fts.tools.transcript_list_sessions.eager = false;
    writeFileSync(badMcpPath, JSON.stringify(badMcpObj), 'utf8');
    assert.throws(() => validateMcpConfig(badMcpPath), /eager/);

    // Pre-swap staging failure preserves existing installation completely
    const brokenRepo = join(root, 'broken-repo');
    mkdirSync(join(brokenRepo, 'src'), { recursive: true });
    mkdirSync(join(brokenRepo, 'assets'), { recursive: true });
    writeFileSync(join(brokenRepo, 'plugin.json'), readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf8'), 'utf8');
    writeFileSync(join(brokenRepo, 'mcp_config.json'), readFileSync(join(REPO_ROOT, 'mcp_config.json'), 'utf8'), 'utf8');
    writeFileSync(join(brokenRepo, 'package.json'), readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'), 'utf8');
    writeFileSync(join(brokenRepo, 'assets', 'logo.svg'), '<svg/>', 'utf8');
    for (const modName of expectedSrcModules) {
      if (modName !== 'regex-worker.mjs') {
        writeFileSync(join(brokenRepo, 'src', modName), readFileSync(join(REPO_ROOT, 'src', modName), 'utf8'), 'utf8');
      }
    }

    const origManifest = JSON.parse(readFileSync(join(liveTarget, 'plugin.json'), 'utf8'));
    origManifest.version = '1.0.0-orig';
    writeFileSync(join(liveTarget, 'plugin.json'), JSON.stringify(origManifest), 'utf8');
    writeFileSync(join(liveTarget, 'assets', 'keep-sentinel.txt'), 'keep-orig-install', 'utf8');

    assert.throws(
      () => installPlugin({ repoRoot: brokenRepo, targetDir: liveTarget }),
      /regex-worker\.mjs/,
    );
    assert.equal(JSON.parse(readFileSync(join(liveTarget, 'plugin.json'), 'utf8')).version, '1.0.0-orig');
    assert.equal(readFileSync(join(liveTarget, 'assets', 'keep-sentinel.txt'), 'utf8'), 'keep-orig-install');
    assert.deepEqual(readdirSync(installParent), [PLUGIN_ID]);

    // Simulated swap, post-swap verify, fresh-install cleanup, and concurrent dev/ino mismatch guards
    const installModuleUrl = pathToFileURL(join(REPO_ROOT, 'scripts', 'install.mjs')).href;
    const buildHookFsCode = (mode) => `
      import * as realFs from 'node:fs';
      import { sep } from 'node:path';
      export * from 'node:fs';
      let swappedConcurrentOnce = false;
      let swapFailedOnce = false;
      export function renameSync(oldPath, newPath) {
        if (
          (${JSON.stringify(mode)} === 'swap' || ${JSON.stringify(mode)} === 'tamperedBackup')
          && String(oldPath).includes('.tmp-install-')
        ) {
          swapFailedOnce = true;
          const err = new Error('Simulated swap renameSync failure');
          err.code = 'EIO';
          throw err;
        }
        const res = realFs.renameSync(oldPath, newPath);
        if (
          ${JSON.stringify(mode)} === 'concurrentSwap'
          && String(oldPath).includes('.tmp-install-')
          && String(newPath).endsWith('target-concurrent-swap')
        ) {
          swappedConcurrentOnce = true;
        }
        return res;
      }
      export function lstatSync(targetPath, ...rest) {
        if (
          (${JSON.stringify(mode)} === 'postverify' || ${JSON.stringify(mode)} === 'freshPostverify')
          && String(targetPath).includes(sep + ${JSON.stringify(mode === 'freshPostverify' ? 'target-fresh-fail' : 'target-rollback-verify')} + sep + 'src' + sep + 'regex-worker.mjs')
        ) {
          throw new Error('Simulated post-swap verifyInstalledPayload failure');
        }
        const st = realFs.lstatSync(targetPath, ...rest);
        if (
          ${JSON.stringify(mode)} === 'concurrentSwap'
          && swappedConcurrentOnce
          && String(targetPath).endsWith(sep + 'target-concurrent-swap')
        ) {
          const spoofedIno = typeof st.ino === 'bigint' ? st.ino + 1n : st.ino + 1;
          return Object.create(st, {
            ino: { value: spoofedIno, enumerable: true },
            isSymbolicLink: { value: () => false },
            isDirectory: { value: () => true },
          });
        }
        if (
          ${JSON.stringify(mode)} === 'tamperedBackup'
          && swapFailedOnce
          && String(targetPath).includes('.tmp-backup-')
        ) {
          const spoofedIno = typeof st.ino === 'bigint' ? st.ino + 1n : st.ino + 1;
          return Object.create(st, {
            ino: { value: spoofedIno, enumerable: true },
            isSymbolicLink: { value: () => false },
            isDirectory: { value: () => true },
          });
        }
        return st;
      }
    `;

    const runHookedInstall = async (mode, fn) => {
      const queryTag = `rollbackMode=${mode}`;
      let hookHandle = null;
      if (typeof registerHooks === 'function') {
        hookHandle = registerHooks({
          resolve(specifier, context, nextResolve) {
            if (specifier === 'node:fs' && context.parentURL?.includes(queryTag)) {
              return {
                shortCircuit: true,
                url: `data:text/javascript,${encodeURIComponent(buildHookFsCode(mode))}`,
              };
            }
            return nextResolve(specifier, context);
          },
        });
      } else if (typeof register === 'function') {
        const loaderCode = `
          const fsUrl = ${JSON.stringify(`data:text/javascript,${encodeURIComponent(buildHookFsCode(mode))}`)};
          export async function resolve(specifier, context, nextResolve) {
            if (specifier === 'node:fs' && context.parentURL?.includes(${JSON.stringify(queryTag)})) {
              return { shortCircuit: true, url: fsUrl };
            }
            return nextResolve(specifier, context);
          }
        `;
        register(`data:text/javascript,${encodeURIComponent(loaderCode)}`);
      }
      try {
        const hookedInstall = await import(`${installModuleUrl}?${queryTag}`);
        return fn(hookedInstall);
      } finally {
        hookHandle?.deregister?.();
      }
    };

    for (const [mode, dirName] of [
      ['swap', 'target-rollback-swap'],
      ['postverify', 'target-rollback-verify'],
    ]) {
      const rbParent = join(root, `rb-parent-${mode}`);
      const rbTarget = join(rbParent, dirName);
      installPlugin({ repoRoot: REPO_ROOT, targetDir: rbTarget });
      const seededManifest = JSON.parse(readFileSync(join(rbTarget, 'plugin.json'), 'utf8'));
      seededManifest.version = '1.0.0-orig';
      writeFileSync(join(rbTarget, 'plugin.json'), JSON.stringify(seededManifest), 'utf8');
      writeFileSync(join(rbTarget, 'assets', 'keep-sentinel.txt'), 'keep-orig-install', 'utf8');

      await runHookedInstall(mode, (hookedInstall) => {
        assert.throws(
          () => hookedInstall.installPlugin({ repoRoot: REPO_ROOT, targetDir: rbTarget }),
          mode === 'swap' ? /Simulated swap renameSync failure/ : /Simulated post-swap verifyInstalledPayload failure/,
        );
      });

      assert.equal(JSON.parse(readFileSync(join(rbTarget, 'plugin.json'), 'utf8')).version, '1.0.0-orig');
      assert.equal(readFileSync(join(rbTarget, 'assets', 'keep-sentinel.txt'), 'utf8'), 'keep-orig-install');
      assert.deepEqual(readdirSync(rbParent), [dirName]);
    }

    // Fresh install (backupDir === null) where post-swap verify fails cleans up broken partial targetDir
    const freshFailParent = join(root, 'rb-parent-fresh');
    const freshFailTarget = join(freshFailParent, 'target-fresh-fail');
    await runHookedInstall('freshPostverify', (hookedInstall) => {
      assert.throws(
        () => hookedInstall.installPlugin({ repoRoot: REPO_ROOT, targetDir: freshFailTarget }),
        /Simulated post-swap verifyInstalledPayload failure/,
      );
    });
    assert.equal(existsSync(freshFailTarget), false);
    assert.deepEqual(readdirSync(freshFailParent), []);

    // Concurrent dev/ino mismatch after swap preserves backupDir and refuses deleting foreign target
    const concParent = join(root, 'rb-parent-concurrent');
    const concTarget = join(concParent, 'target-concurrent-swap');
    installPlugin({ repoRoot: REPO_ROOT, targetDir: concTarget });
    writeFileSync(join(concTarget, 'assets', 'keep-sentinel.txt'), 'keep-backup-safe', 'utf8');
    await runHookedInstall('concurrentSwap', (hookedInstall) => {
      assert.throws(
        () => hookedInstall.installPlugin({ repoRoot: REPO_ROOT, targetDir: concTarget }),
        /Preserved backup at/,
      );
    });
    const concEntries = readdirSync(concParent);
    const preservedBackup = concEntries.find(name => name.startsWith('.tmp-backup-'));
    assert.ok(preservedBackup, `Expected preserved backup dir in ${JSON.stringify(concEntries)}`);
    assert.equal(
      readFileSync(join(concParent, preservedBackup, 'assets', 'keep-sentinel.txt'), 'utf8'),
      'keep-backup-safe',
    );

    // Backup identity mismatch during rollback aborts restore and preserves backupDir intact
    const tamperedParent = join(root, 'rb-parent-tampered-backup');
    const tamperedTarget = join(tamperedParent, 'target-tampered-backup');
    installPlugin({ repoRoot: REPO_ROOT, targetDir: tamperedTarget });
    writeFileSync(join(tamperedTarget, 'assets', 'keep-sentinel.txt'), 'keep-tampered-backup', 'utf8');
    await runHookedInstall('tamperedBackup', (hookedInstall) => {
      assert.throws(
        () => hookedInstall.installPlugin({ repoRoot: REPO_ROOT, targetDir: tamperedTarget }),
        /identity changed unexpectedly.*Preserved backup at/,
      );
    });
    assert.equal(existsSync(tamperedTarget), false);
    const tamperedEntries = readdirSync(tamperedParent);
    const preservedTamperedBackup = tamperedEntries.find(name => name.startsWith('.tmp-backup-'));
    assert.ok(preservedTamperedBackup, `Expected preserved backup dir in ${JSON.stringify(tamperedEntries)}`);
    assert.equal(
      readFileSync(join(tamperedParent, preservedTamperedBackup, 'assets', 'keep-sentinel.txt'), 'utf8'),
      'keep-tampered-backup',
    );
  });
});

// ============================================================================
// 19. FTS5 CROSS JOIN Query Plan & Schema v5 Contentless Deduplication
// ============================================================================
describe('19. FTS5 CROSS JOIN Query Plan & Schema v5 Storage', () => {
  it('uses FTS5 virtual table as outer loop, deduplicates fts_text, upgrades v4->v5, and deletes contentless postings', (t) => {
    const { brainDir, envOpts } = makeSandbox(t, 'agy-ts-v5-');
    const convId = 'conv-v12-schema-v5';

    const records = [
      {
        step_index: 0,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:00:00Z',
        content: '<ADDITIONAL_METADATA>\nBOILERPLATE_ONLY_MARKER\n</ADDITIONAL_METADATA>',
      },
      {
        step_index: 1,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:01:00Z',
        content: '<USER_REQUEST>\nREAL_CLEANED_USER_NEEDLE 压缩部署检查\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nBOILERPLATE_SETTINGS_MARKER\n</USER_SETTINGS_CHANGE>',
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:02:00Z',
        content: 'Assistant response containing UNIQUE_PLANNER_NEEDLE and 压缩优化。',
      },
    ];
    for (let i = 3; i < 60; i += 1) {
      records.push({
        step_index: i,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:03:00Z',
        content: `Filler step ${i} without query match`,
      });
    }

    const { filePath } = writeConversationLog(brainDir, convId, 'transcript_full.jsonl', records);
    const syncRes = syncConversationIndex(convId, envOpts);
    assert.equal(syncRes.ok, true);

    const db = new DatabaseSync(syncRes.dbPath, { readOnly: true });
    const verRow = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
    assert.equal(verRow.value, '5');

    const ftsDef = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'steps_fts'").get();
    assert.match(ftsDef.sql, /content\s*=\s*''/);
    assert.match(ftsDef.sql, /contentless_delete\s*=\s*1/);

    // Production adaptive FROM helper drives from steps_fts on wide/unbounded windows and PK/noise index on narrow windows
    const wideClause = buildFtsFromClause(true, { afterStep: null, beforeStep: null, maxStepIndex: 59 });
    assert.match(wideClause, /\bCROSS JOIN steps s\b/);
    assert.match(
      buildFtsFromClause(true, { afterStep: null, beforeStep: 7500, maxStepIndex: 7857 }),
      /\bCROSS JOIN steps s\b/
    );
    const eqp = db
      .prepare(`EXPLAIN QUERY PLAN SELECT COUNT(*) AS cnt ${wideClause} WHERE steps_fts MATCH ? AND s.is_noise = 0`)
      .all('"UNIQUE_PLANNER_NEEDLE"');
    assert.ok(eqp.length >= 2);
    assert.match(eqp[0].detail, /SCAN steps_fts VIRTUAL TABLE/i);

    const upperNarrowClause = buildFtsFromClause(true, { afterStep: null, beforeStep: 3, maxStepIndex: 59 });
    assert.match(upperNarrowClause, /\bsteps_fts JOIN steps s\b/);
    const eqpUpperNarrow = db
      .prepare(`EXPLAIN QUERY PLAN SELECT COUNT(*) AS cnt ${upperNarrowClause} WHERE steps_fts MATCH ? AND s.is_noise = 0 AND s.step_index <= ?`)
      .all('"UNIQUE_PLANNER_NEEDLE"', 3);
    assert.match(eqpUpperNarrow[0].detail, /SEARCH s USING (?:COVERING INDEX idx_steps_noise_step|INTEGER PRIMARY KEY)/i);

    const rangeNarrowClause = buildFtsFromClause(true, { afterStep: 2, beforeStep: 5, maxStepIndex: 59 });
    assert.match(rangeNarrowClause, /\bsteps_fts JOIN steps s\b/);
    const eqpNarrow = db
      .prepare(`EXPLAIN QUERY PLAN SELECT COUNT(*) AS cnt ${rangeNarrowClause} WHERE steps_fts MATCH ? AND s.is_noise = 0 AND s.step_index >= ? AND s.step_index <= ?`)
      .all('"UNIQUE_PLANNER_NEEDLE"', 2, 5);
    assert.match(eqpNarrow[0].detail, /SEARCH s USING (?:COVERING INDEX idx_steps_noise_step|INTEGER PRIMARY KEY)/i);
    assert.equal(isNarrowStepWindow(null, 3, 7857), true);
    assert.equal(isNarrowStepWindow(null, 7500, 7857), false);

    // Deduplication check: identical PLANNER_RESPONSE stores NULL in fts_text; cleaned USER_INPUT stores non-null
    const row0 = db.prepare('SELECT raw_text, fts_text FROM steps WHERE step_index = 0').get();
    const row1 = db.prepare('SELECT raw_text, fts_text FROM steps WHERE step_index = 1').get();
    const row2 = db.prepare('SELECT raw_text, fts_text FROM steps WHERE step_index = 2').get();
    db.close();

    assert.equal(row0.fts_text, '');
    assert.ok(row0.raw_text.includes('BOILERPLATE_ONLY_MARKER'));
    assert.equal(row1.fts_text, 'REAL_CLEANED_USER_NEEDLE 压缩部署检查');
    assert.equal(row2.fts_text, null);

    // Empty cleaned USER_INPUT ('') must NOT fall back to raw_text in FTS or regex when include_system=false
    assert.equal(searchTranscript(convId, 'BOILERPLATE_ONLY_MARKER', {}, envOpts).totalMatches, 0);
    assert.equal(searchTranscript(convId, 'BOILERPLATE_ONLY_MARKER', { mode: 'regex' }, envOpts).totalMatches, 0);
    assert.equal(searchTranscript(convId, 'BOILERPLATE_SETTINGS_MARKER', {}, envOpts).totalMatches, 0);

    // Search, OR multi-branch & regex work transparently with COALESCE(fts_text, raw_text)
    const ftsOr = searchTranscript(convId, 'REAL_CLEANED_USER_NEEDLE OR UNIQUE_PLANNER_NEEDLE', {}, envOpts);
    assert.equal(ftsOr.totalMatches, 2);
    assert.deepEqual(ftsOr.hits.map(h => h.step_index).sort((a, b) => a - b), [1, 2]);

    const regexPlanner = searchTranscript(convId, 'UNIQUE_PLANNER_NEEDLE', { mode: 'regex' }, envOpts);
    assert.deepEqual(regexPlanner.hits.map(h => h.step_index), [2]);

    // Overwrite log (truncation rebuild) verifying contentless_delete removes stale postings
    writeFileSync(
      filePath,
      `${JSON.stringify({ step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:05:00Z', content: 'Replaced content REPLACED_V5_TOKEN' })}\n`,
      'utf8',
    );
    const afterReplace = searchTranscript(convId, 'UNIQUE_PLANNER_NEEDLE', {}, envOpts);
    assert.equal(afterReplace.totalMatches, 0);
    const afterNew = searchTranscript(convId, 'REPLACED_V5_TOKEN', {}, envOpts);
    assert.deepEqual(afterNew.hits.map(h => h.step_index), [2]);

    // Legacy v4 DB (no contentless_delete) auto-upgrades cleanly to Schema v5
    const convV4 = 'conv-v12-legacy-v4';
    writeConversationLog(brainDir, convV4, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'V4_TO_V5_TOKEN' },
    ]);
    const dbPathV4 = resolveCacheDbPath(convV4, envOpts);
    const seedV4 = new DatabaseSync(dbPathV4);
    seedV4.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE steps (
        step_index INTEGER PRIMARY KEY,
        source TEXT NOT NULL,
        type TEXT NOT NULL,
        created_at TEXT NOT NULL,
        raw_text TEXT NOT NULL,
        fts_text TEXT NOT NULL DEFAULT '',
        preview_text TEXT NOT NULL,
        files_json TEXT NOT NULL,
        is_noise INTEGER NOT NULL DEFAULT 0
      );
      CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61');
      INSERT INTO meta(key, value) VALUES ('schema_version', '4'), ('byte_offset', '10');
    `);
    seedV4.close();
    const syncV4 = syncConversationIndex(convV4, envOpts);
    assert.equal(syncV4.ok, true);
    assert.equal(syncV4.rebuilt, true);
    const verifyV5 = new DatabaseSync(dbPathV4, { readOnly: true });
    assert.equal(verifyV5.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value, '5');
    assert.equal(verifyV5.prepare("SELECT value FROM meta WHERE key = 'plugin_id'").get().value, 'agy-transcript-search');
    assert.equal(verifyV5.prepare("SELECT value FROM meta WHERE key = 'vacuum_pending'").get().value, '0');
    assert.match(verifyV5.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'steps_fts'").get().sql, /contentless_delete\s*=\s*1/);
    verifyV5.close();

    // Deferred vacuum_pending='1' (left by a timed-out partial rebuild) completes VACUUM on next sync
    const bloatDb = new DatabaseSync(dbPathV4);
    bloatDb.exec('CREATE TEMP TABLE _t (x TEXT);');
    const padRow = 'VACUUM_BLOAT_PAD_'.repeat(200);
    for (let k = 1; k <= 30; k += 1) {
      bloatDb.prepare('INSERT INTO steps VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 0)').run(k, 'MODEL', 'PLANNER_RESPONSE', '2026-12-01T10:01:00Z', padRow, 'pad', '[]');
    }
    bloatDb.exec('DELETE FROM steps WHERE step_index >= 1;');
    bloatDb.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('vacuum_pending', '1')").run();
    bloatDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const freelistBefore = bloatDb.prepare('PRAGMA freelist_count').get().freelist_count;
    bloatDb.close();
    assert.ok(freelistBefore > 0, 'Expected non-zero freelist pages before deferred VACUUM');

    const afterDeferredSync = syncConversationIndex(convV4, envOpts);
    assert.equal(afterDeferredSync.ok, true);
    const verifyVacuumed = new DatabaseSync(dbPathV4, { readOnly: true });
    assert.equal(verifyVacuumed.prepare("SELECT value FROM meta WHERE key = 'vacuum_pending'").get().value, '0');
    assert.equal(verifyVacuumed.prepare('PRAGMA freelist_count').get().freelist_count, 0);
    verifyVacuumed.close();

    // P2-3: Concurrent WAL reader blocking wal_checkpoint(TRUNCATE) must keep vacuum_pending='1' until unblocked
    const blockedFlagDb = new DatabaseSync(dbPathV4);
    blockedFlagDb.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('vacuum_pending', '1')").run();
    blockedFlagDb.close();
    const walPinReader = new DatabaseSync(dbPathV4, { readOnly: true });
    walPinReader.exec('BEGIN;');
    assert.ok(walPinReader.prepare('SELECT COUNT(*) AS c FROM steps').get().c >= 1);
    const syncedWhileBusy = syncConversationIndex(convV4, envOpts);
    assert.equal(syncedWhileBusy.ok, true);
    const checkPendingWhileBusy = new DatabaseSync(dbPathV4, { readOnly: true });
    assert.equal(checkPendingWhileBusy.prepare("SELECT value FROM meta WHERE key = 'vacuum_pending'").get().value, '1');
    checkPendingWhileBusy.close();
    try { walPinReader.exec('ROLLBACK;'); } catch {}
    walPinReader.close();

    const clearedAfterReaderExit = syncConversationIndex(convV4, envOpts);
    assert.equal(clearedAfterReaderExit.ok, true);
    const checkCleared = new DatabaseSync(dbPathV4, { readOnly: true });
    assert.equal(checkCleared.prepare("SELECT value FROM meta WHERE key = 'vacuum_pending'").get().value, '0');
    checkCleared.close();
  });
});

// ============================================================================
// 20. Automatic LRU Cache GC (src/cache-gc.mjs)
// ============================================================================
describe('20. Automatic LRU Cache GC', () => {
  it('evicts oldest owned DBs to 85% target, preserves foreign/active/symlinked files, bumps warm LRU, and keeps "*" safe', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'agy-ts-gc-'));
    const cacheDir = join(root, 'plugin_data', 'cache');
    const brainDir = join(root, 'brain');
    mkdirSync(cacheDir, { recursive: true });
    mkdirSync(brainDir, { recursive: true });
    t.after(() => {
      resetPruneThrottleForTests();
      rmSync(root, { recursive: true, force: true });
    });

    const baseSec = Math.floor(Date.now() / 1000) - 500;
    const createOwnedCacheDb = (name, padChars, mtimeOffsetSec, withWal = false) => {
      const p = join(cacheDir, name);
      const db = new DatabaseSync(p);
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE steps (
          step_index INTEGER PRIMARY KEY,
          source TEXT NOT NULL,
          type TEXT NOT NULL,
          created_at TEXT NOT NULL,
          raw_text TEXT NOT NULL,
          fts_text TEXT,
          preview_text TEXT NOT NULL,
          files_json TEXT NOT NULL,
          is_noise INTEGER NOT NULL DEFAULT 0
        );
        CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);
      `);
      db.prepare('INSERT INTO meta(key, value) VALUES (?, ?), (?, ?)').run('schema_version', '5', 'source_file', 'transcript_full.jsonl');
      db.prepare('INSERT INTO steps VALUES (0, ?, ?, ?, ?, NULL, ?, ?, 0)').run('USER', 'USER_INPUT', '2026-12-01T10:00:00Z', 'p'.repeat(padChars), 'p', '[]');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      db.close();
      if (withWal) {
        writeFileSync(`${p}-wal`, Buffer.alloc(16384, 0x62));
        writeFileSync(`${p}-shm`, Buffer.alloc(4096, 0x63));
        utimesSync(`${p}-wal`, baseSec + mtimeOffsetSec, baseSec + mtimeOffsetSec);
        utimesSync(`${p}-shm`, baseSec + mtimeOffsetSec, baseSec + mtimeOffsetSec);
      } else {
        rmSync(`${p}-wal`, { force: true });
        rmSync(`${p}-shm`, { force: true });
      }
      utimesSync(p, baseSec + mtimeOffsetSec, baseSec + mtimeOffsetSec);
      const size = statSync(p).size + (withWal ? statSync(`${p}-wal`).size + statSync(`${p}-shm`).size : 0);
      return { path: p, size };
    };

    // Foreign app SQLite DB, adversarial lookalike DB (bad schema/source_file), busy foreign DB, and non-SQLite file must NEVER be touched or count toward quota
    const foreignSqlite = join(cacheDir, 'foreign-app.sqlite');
    const foreignConn = new DatabaseSync(foreignSqlite);
    foreignConn.exec("CREATE TABLE user_notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO user_notes VALUES (1, 'important');");
    foreignConn.close();
    utimesSync(foreignSqlite, baseSec - 100, baseSec - 100);

    const adversarialForeign = join(cacheDir, 'adversarial-lookalike.sqlite');
    const advConn = new DatabaseSync(adversarialForeign);
    advConn.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE steps (id INTEGER PRIMARY KEY);
      CREATE TABLE steps_fts (x TEXT);
      INSERT INTO meta VALUES ('schema_version', '999'), ('source_file', 'notes.csv');
    `);
    advConn.close();
    utimesSync(adversarialForeign, baseSec - 100, baseSec - 100);

    const foreignBusy = join(cacheDir, 'foreign-busy.sqlite');
    const busyConn = new DatabaseSync(foreignBusy);
    busyConn.exec('CREATE TABLE user_data (id INTEGER PRIMARY KEY, body TEXT);');
    busyConn.exec('BEGIN IMMEDIATE;');
    utimesSync(foreignBusy, baseSec - 100, baseSec - 100);

    const foreignRaw = join(cacheDir, 'unrelated-raw.sqlite');
    writeFileSync(foreignRaw, 'not-a-sqlite-db', 'utf8');
    utimesSync(foreignRaw, baseSec - 100, baseSec - 100);

    const dbProtectedOldest = createOwnedCacheDb('protected-oldest.sqlite', 2000, 10, false);
    const dbSecondOldest = createOwnedCacheDb('second-oldest.sqlite', 24000, 20, true);
    const dbMid = createOwnedCacheDb('mid.sqlite', 24000, 30, false);
    const dbNewest = createOwnedCacheDb('newest.sqlite', 2000, 40, false);

    // Under-cap check with foreign/busy DBs present skips DB opens and preserves protected DBs
    const underCap = pruneCacheDir(cacheDir, {
      brainDir,
      maxCacheBytes: 0,
      maxCacheFiles: 20,
      protectedDbPath: dbProtectedOldest.path,
    });
    assert.equal(underCap.pruned, 0);
    assert.equal(existsSync(dbProtectedOldest.path), true);

    const totalInitial = dbProtectedOldest.size + dbSecondOldest.size + dbMid.size + dbNewest.size;
    // Set byte cap strictly below totalInitial so evicting second-oldest reaches <= 85% cap (protecting oldest)
    const byteCap = Math.max(dbProtectedOldest.size + dbMid.size + dbNewest.size + 1024, totalInitial - Math.floor(dbSecondOldest.size * 0.5));
    const pruneBytes = pruneCacheDir(cacheDir, {
      brainDir,
      maxCacheBytes: byteCap,
      maxCacheFiles: 0,
      protectedDbPath: dbProtectedOldest.path,
    });
    assert.ok(pruneBytes.pruned >= 1);
    assert.equal(existsSync(dbSecondOldest.path), false);
    assert.equal(existsSync(`${dbSecondOldest.path}-wal`), false);
    assert.equal(existsSync(`${dbSecondOldest.path}-shm`), false);
    assert.equal(existsSync(dbProtectedOldest.path), true);
    assert.equal(existsSync(dbNewest.path), true);
    assert.equal(existsSync(foreignSqlite), true);
    assert.equal(existsSync(adversarialForeign), true);
    assert.equal(existsSync(foreignBusy), true);
    assert.equal(existsSync(foreignRaw), true);

    try { busyConn.exec('ROLLBACK;'); } catch {}
    busyConn.close();

    // Even with a single owned DB left unprotected and active foreign DBs present, foreign DBs never inflate quota
    // Active WAL reader snapshot (BEGIN + SELECT) must block eviction via WAL->DELETE exclusive check
    const activeReaderConn = new DatabaseSync(dbMid.path);
    activeReaderConn.exec('BEGIN;');
    assert.equal(activeReaderConn.prepare('SELECT COUNT(*) AS c FROM steps').get().c, 1);
    try {
      const whileReading = pruneCacheDir(cacheDir, {
        brainDir,
        maxCacheBytes: 0,
        maxCacheFiles: 1,
        protectedDbPath: dbProtectedOldest.path,
      });
      assert.equal(existsSync(dbMid.path), true, 'DB with active WAL reader snapshot must NOT be evicted');
      assert.equal(existsSync(dbNewest.path), false, 'Idle newest unprotected DB is evicted instead');
      assert.ok(whileReading.kept >= 2);
    } finally {
      try { activeReaderConn.exec('ROLLBACK;'); } catch {}
      activeReaderConn.close();
    }

    // Active WAL write txn must also block eviction, and once released, real WAL DB + sidecars evict cleanly
    const activeConn = new DatabaseSync(dbMid.path);
    activeConn.exec('BEGIN IMMEDIATE;');
    try {
      const whileLocked = pruneCacheDir(cacheDir, {
        brainDir,
        maxCacheBytes: 0,
        maxCacheFiles: 1,
        protectedDbPath: dbProtectedOldest.path,
      });
      assert.equal(existsSync(dbMid.path), true, 'Locked active DB must NOT be unlinked by GC');
      assert.ok(whileLocked.kept >= 2);
    } finally {
      try { activeConn.exec('ROLLBACK;'); } catch {}
      activeConn.close();
    }

    // Now unlocked, file-count cap = 1 evicts remaining unprotected dbMid with zero leftover sidecar/journal files
    const pruneFiles = pruneCacheDir(cacheDir, {
      brainDir,
      maxCacheBytes: 0,
      maxCacheFiles: 1,
      protectedDbPath: dbProtectedOldest.path,
    });
    assert.equal(pruneFiles.pruned, 1);
    assert.equal(existsSync(dbMid.path), false);
    assert.equal(existsSync(`${dbMid.path}-wal`), false);
    assert.equal(existsSync(`${dbMid.path}-shm`), false);
    assert.equal(existsSync(`${dbMid.path}-journal`), false);
    assert.equal(existsSync(dbProtectedOldest.path), true);
    assert.equal(existsSync(foreignSqlite), true);
    assert.equal(existsSync(adversarialForeign), true);
    assert.equal(existsSync(foreignBusy), true);
    assert.equal(existsSync(foreignRaw), true);

    // 0/0 disables pruning
    const disabledRes = pruneCacheDir(cacheDir, { brainDir, maxCacheBytes: 0, maxCacheFiles: 0 });
    assert.equal(disabledRes.skipped, true);

    // Env var resolution
    const prevMb = process.env.AGY_TRANSCRIPT_CACHE_MAX_MB;
    const prevFiles = process.env.AGY_TRANSCRIPT_CACHE_MAX_FILES;
    try {
      process.env.AGY_TRANSCRIPT_CACHE_MAX_MB = '0';
      process.env.AGY_TRANSCRIPT_CACHE_MAX_FILES = '42';
      assert.deepEqual(resolveCachePruneLimits(), { maxCacheBytes: 0, maxCacheFiles: 42 });
      delete process.env.AGY_TRANSCRIPT_CACHE_MAX_MB;
      delete process.env.AGY_TRANSCRIPT_CACHE_MAX_FILES;
      assert.deepEqual(resolveCachePruneLimits(), {
        maxCacheBytes: DEFAULT_MAX_CACHE_BYTES,
        maxCacheFiles: DEFAULT_MAX_CACHE_FILES,
      });
    } finally {
      if (prevMb === undefined) delete process.env.AGY_TRANSCRIPT_CACHE_MAX_MB;
      else process.env.AGY_TRANSCRIPT_CACHE_MAX_MB = prevMb;
      if (prevFiles === undefined) delete process.env.AGY_TRANSCRIPT_CACHE_MAX_FILES;
      else process.env.AGY_TRANSCRIPT_CACHE_MAX_FILES = prevFiles;
    }

    // Rejects cache overlapping brainDir
    assert.throws(
      () => pruneCacheDir(brainDir, { brainDir, maxCacheBytes: 100 }),
      err => err && err.code === 'CACHE_BRAIN_OVERLAP',
    );

    // Rejects symlinked cache dir & never unlinks symlinked .sqlite target
    const outsideVictim = join(root, 'outside-victim.sqlite');
    writeFileSync(outsideVictim, 'keep-me-intact', 'utf8');
    const symSqlite = join(cacheDir, 'evil-link.sqlite');
    if (trySymlink(outsideVictim, symSqlite, 'file')) {
      pruneCacheDir(cacheDir, { brainDir, maxCacheBytes: 100, maxCacheFiles: 1, protectedDbPath: dbProtectedOldest.path });
      assert.equal(readFileSync(outsideVictim, 'utf8'), 'keep-me-intact');
      assert.equal(existsSync(symSqlite), true);
    }
    const symDir = join(root, 'sym-cache-dir');
    if (trySymlink(cacheDir, symDir, 'dir')) {
      assert.throws(
        () => pruneCacheDir(symDir, { brainDir, maxCacheBytes: 100 }),
        err => err && err.code === 'SYMLINK_NOT_ALLOWED',
      );
    }

    // syncConversationIndex throttle, warm LRU touch, and searchAcrossSessions("*") protection
    resetPruneThrottleForTests();
    const { brainDir: sBrain, envOpts: sEnv } = makeSandbox(t, 'agy-ts-sync-gc-');
    const f1 = writeConversationLog(sBrain, 'conv-gc-1', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'CROSS_GC_NEEDLE session one' },
    ]).filePath;
    const f2 = writeConversationLog(sBrain, 'conv-gc-2', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:01:00Z', content: 'CROSS_GC_NEEDLE session two' },
    ]).filePath;
    utimesSync(f1, baseSec + 10, baseSec + 10);
    utimesSync(f2, baseSec + 20, baseSec + 20);

    // Cross-session "*" search with maxCacheFiles=1 MUST NOT evict conv-gc-1 before querying it!
    const crossRes = searchAcrossSessions('CROSS_GC_NEEDLE', { max_sessions: 5 }, { ...sEnv, maxCacheFiles: 1, forcePrune: true });
    assert.equal(crossRes.totalMatches, 2);
    assert.deepEqual(crossRes.hits.map(h => h.conversation_id).sort(), ['conv-gc-1', 'conv-gc-2']);

    // Force older mtime on conv-gc-1 cache, verify warm hit bumps its LRU timestamp via touchCacheDbLru
    const db1Path = resolveCacheDbPath('conv-gc-1', sEnv);
    const db2Path = resolveCacheDbPath('conv-gc-2', sEnv);
    utimesSync(db1Path, baseSec + 5, baseSec + 5);
    utimesSync(db2Path, baseSec + 50, baseSec + 50);
    resetPruneThrottleForTests();
    const warmHit = searchTranscript('conv-gc-1', 'CROSS_GC_NEEDLE', {}, sEnv);
    assert.equal(warmHit.totalMatches, 1);
    assert.ok(statSync(db1Path).mtimeMs > (baseSec + 50) * 1000, 'Warm cache hit must bump LRU mtime above idle db2');

    // Prune down to 1 via maybePruneCacheDir(forcePrune:true): db1 (warm-bumped) MUST survive while db2 is evicted,
    // and the 5-min throttle timestamp is recorded for this cache directory.
    const afterWarmPrune = maybePruneCacheDir(resolveCacheDir(sEnv), {
      brainDir: sBrain,
      maxCacheBytes: 0,
      maxCacheFiles: 1,
      forcePrune: true,
    });
    assert.equal(afterWarmPrune.pruned, 1);
    assert.equal(existsSync(db1Path), true);
    assert.equal(existsSync(db2Path), false);

    // Re-seed db2 and verify 5-min throttle blocks immediate post-write GC until throttle resets
    syncConversationIndex('conv-gc-2', { ...sEnv, maxCacheFiles: 1 });
    assert.equal(existsSync(db1Path), true);
    resetPruneThrottleForTests();
    utimesSync(db1Path, baseSec + 5, baseSec + 5);
    writeConversationLog(sBrain, 'conv-gc-2', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:01:00Z', content: 'CROSS_GC_NEEDLE session two updated' },
    ]);
    syncConversationIndex('conv-gc-2', { ...sEnv, maxCacheFiles: 1 });
    assert.equal(existsSync(db1Path), false);
    assert.equal(existsSync(db2Path), true);

    // P1-2: keepOpen:true pins the open WAL connection across query stages so GC without protectedDbPath cannot evict it
    const f3 = writeConversationLog(sBrain, 'conv-gc-3', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:02:00Z', content: 'CROSS_GC_NEEDLE session three' },
    ]).filePath;
    utimesSync(f3, baseSec + 30, baseSec + 30);
    syncConversationIndex('conv-gc-3', { ...sEnv, skipCachePrune: true });
    const db3Path = resolveCacheDbPath('conv-gc-3', sEnv);
    utimesSync(db2Path, baseSec + 1, baseSec + 1);
    utimesSync(db3Path, baseSec + 60, baseSec + 60);

    const pinned = syncConversationIndex('conv-gc-2', {
      ...sEnv,
      keepOpen: true,
      skipCachePrune: true,
      skipTouchLru: true,
    });
    assert.ok(pinned.db && pinned.db.isOpen !== false);
    const gcWhilePinned = pruneCacheDir(resolveCacheDir(sEnv), {
      brainDir: sBrain,
      maxCacheBytes: 0,
      maxCacheFiles: 1,
    });
    assert.equal(existsSync(db2Path), true, 'Open keepOpen handle must block concurrent GC eviction');
    assert.equal(gcWhilePinned.pruned, 1);
    assert.equal(existsSync(db3Path), false);
    pinned.db.close();

    // Once handle is closed and another cache is synced, the idle older DB can be evicted normally
    syncConversationIndex('conv-gc-3', { ...sEnv, skipCachePrune: true });
    utimesSync(db2Path, baseSec + 1, baseSec + 1);
    utimesSync(db3Path, baseSec + 60, baseSec + 60);
    const gcAfterClose = pruneCacheDir(resolveCacheDir(sEnv), {
      brainDir: sBrain,
      maxCacheBytes: 0,
      maxCacheFiles: 1,
    });
    assert.equal(gcAfterClose.pruned, 1);
    assert.equal(existsSync(db2Path), false);
    assert.equal(existsSync(db3Path), true);
  });
});

// ============================================================================
// 21. v1.2.0 Prompt Cleaning, Subagents, Relaxation & Exact 4KB Packing
// ============================================================================
describe('21. v1.2.0 Cleaning, Subagent Filter, Relaxation & 4KB Packing', () => {
  it('strips USER_SETTINGS_CHANGE and harness trailing SYSTEM_MESSAGE outside USER_REQUEST only', () => {
    const wrapped = [
      '<USER_REQUEST>',
      'Actual prompt with <SYSTEM_MESSAGE>literal inside</SYSTEM_MESSAGE> kept.',
      '</USER_REQUEST>',
      '<USER_SETTINGS_CHANGE>',
      'Model changed to X',
      '</USER_SETTINGS_CHANGE>',
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system.',
      '',
      '<SYSTEM_MESSAGE>',
      'Subagent timeout notice',
      '</SYSTEM_MESSAGE>',
    ].join('\n');

    const cleaned = cleanUserPromptText(wrapped);
    assert.equal(cleaned, 'Actual prompt with <SYSTEM_MESSAGE>literal inside</SYSTEM_MESSAGE> kept.');

    // Literal SYSTEM_MESSAGE without harness preamble must NOT be stripped
    const literalOutside = 'Check <SYSTEM_MESSAGE>keep this block</SYSTEM_MESSAGE> carefully.';
    assert.equal(cleanUserPromptText(literalOutside), literalOutside);

    // Unpaired preamble must not disable scanning later valid preamble + SYSTEM_MESSAGE,
    // and two separate USER_REQUEST blocks must not swallow USER_SETTINGS_CHANGE in between.
    const multiComplex = [
      'Literal mention The following is a <SYSTEM_MESSAGE> not actually sent by the user. (no block)',
      '<USER_REQUEST>First prompt.</USER_REQUEST>',
      '<USER_SETTINGS_CHANGE>Model changed mid-turn</USER_SETTINGS_CHANGE>',
      '<USER_REQUEST>Second prompt.</USER_REQUEST>',
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user. Valid trailing notice.',
      '<SYSTEM_MESSAGE>\nActive Workspaces: /srv/injected\n</SYSTEM_MESSAGE>',
    ].join('\n');
    const cleanedComplex = cleanUserPromptText(multiComplex);
    assert.equal(cleanedComplex.includes('Model changed mid-turn'), false);
    assert.equal(cleanedComplex.includes('/srv/injected'), false);
    assert.ok(cleanedComplex.includes('First prompt.'));
    assert.ok(cleanedComplex.includes('Second prompt.'));

    // Two harness preambles with user prose between them must NOT swallow user prose,
    // and nested <SYSTEM_MESSAGE> blocks must strip completely cleanly.
    const doublePreambleWithProse = [
      'Literal preamble The following is a <SYSTEM_MESSAGE> not actually sent by the user.',
      'Important multi-line user question kept safe.',
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user. Notice.',
      '<SYSTEM_MESSAGE>',
      'Outer system wrapper',
      '<SYSTEM_MESSAGE>Inner nested system wrapper</SYSTEM_MESSAGE>',
      'Trailing injected text /srv/nested-evil',
      '</SYSTEM_MESSAGE>',
    ].join('\n');
    const cleanedDouble = cleanUserPromptText(doublePreambleWithProse);
    assert.ok(cleanedDouble.includes('Important multi-line user question kept safe.'));
    assert.equal(cleanedDouble.includes('/srv/nested-evil'), false);

    // Same-line double harness preamble with user prose in between MUST keep the prose
    const sameLineDoublePreamble =
      'Literal The following is a <SYSTEM_MESSAGE> not actually sent by the user. Keep these words. '
      + 'The following is a <SYSTEM_MESSAGE> not actually sent by the user. Notice.\n'
      + '<SYSTEM_MESSAGE>\nTrailing injected system block\n</SYSTEM_MESSAGE>';
    const cleanedSameLine = cleanUserPromptText(sameLineDoublePreamble);
    assert.ok(cleanedSameLine.includes('Keep these words.'));
    assert.equal(cleanedSameLine.includes('Trailing injected system block'), false);
  });

  it('filters skill/cache paths, deprioritizes bare home dirs, hides subagents by default, and retains session workspaces <=4096B', (t) => {
    const { brainDir, envOpts } = makeSandbox(t, 'agy-ts-v12-list-');
    const bareHome = ['', 'Users', 'demo'].join('/');
    const realProject = ['', 'Users', 'demo', 'projects', 'real-app'].join('/');
    const skillsPath = ['', 'Users', 'demo', '.gemini', 'config', 'skills', 'auto-swarm', 'SKILL.md'].join('/');
    const pluginSkillsPath = ['', 'Users', 'demo', '.gemini', 'config', 'plugins', 'agy-fast', 'skills', 'fast', 'SKILL.md'].join('/');
    const agentsSkillsPath = ['', 'Users', 'demo', '.agents', 'skills', 'code-review', 'SKILL.md'].join('/');
    const pluginSrcExplicit = ['', 'Users', 'demo', '.gemini', 'config', 'plugins', 'my-custom-plugin'].join('/');

    const mainFile = writeConversationLog(brainDir, 'conv-main-user', 'transcript_full.jsonl', [
      {
        step_index: 0,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:00:00Z',
        content: [
          `Active Workspaces: ${bareHome}, ${realProject}`,
          '<USER_REQUEST>',
          `Inspect ${skillsPath} and ${pluginSkillsPath} and ${agentsSkillsPath} SUBAGENT_CROSS_NEEDLE`,
          '</USER_REQUEST>',
          '<USER_SETTINGS_CHANGE>Model changed</USER_SETTINGS_CHANGE>',
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user. System note.\n\n<SYSTEM_MESSAGE>\nRehydrate\n</SYSTEM_MESSAGE>',
        ].join('\n'),
      },
    ]).filePath;

    const explicitPluginFile = writeConversationLog(brainDir, 'conv-explicit-plugin', 'transcript_full.jsonl', [
      {
        step_index: 0,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:01:00Z',
        workspaces: ['.agents/skills/tool', '.gemini/cache/abc', pluginSrcExplicit],
        content: [
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user. Note.',
          '<SYSTEM_MESSAGE>',
          '<SYSTEM_MESSAGE>nested inner system note</SYSTEM_MESSAGE>',
          'Active Workspaces: /srv/injected-fake',
          '</SYSTEM_MESSAGE>',
          '<USER_SETTINGS_CHANGE>changed</USER_SETTINGS_CHANGE>',
          `Active Workspaces: ${pluginSrcExplicit}`,
          '<USER_REQUEST>',
          `Develop custom plugin at ${realProject}/sub/.agents/skills/helper/SKILL.md.`,
          '</USER_REQUEST>',
        ].join('\n'),
      },
    ]).filePath;

    const subagentFile = writeConversationLog(brainDir, 'conv-subagent-worker', 'transcript_full.jsonl', [
      {
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-01T10:02:00Z',
        content: 'Subagent initial system prompt',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:02:05Z',
        content: 'Subagent internal execution step SUBAGENT_CROSS_NEEDLE',
      },
    ]).filePath;

    // Oversized >64 KiB first SYSTEM_MESSAGE followed by PLANNER_RESPONSE (must still be classified subagent!)
    const bigLineSubagent =
      `${JSON.stringify({ step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '2026-12-01T10:02:10Z', content: `Big subagent sys ${'z'.repeat(70000)}` })}\n`
      + `${JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:02:15Z', content: 'Big subagent tail planner' })}\n`;
    const bigSubagentFile = writeConversationLog(brainDir, 'conv-big-subagent', 'transcript_full.jsonl', bigLineSubagent).filePath;

    // Long head SYSTEM_MESSAGEs pushing real USER_INPUT into tail 16 KiB MUST remain visible user session!
    const headSysRecords = Array.from({ length: 12 }, (_, idx) => ({
      step_index: idx,
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      created_at: '2026-12-01T10:02:20Z',
      content: `Initial long system instruction chunk ${idx} ${'y'.repeat(6200)}`,
    }));
    headSysRecords.push({
      step_index: 12,
      source: 'USER',
      type: 'USER_INPUT',
      created_at: '2026-12-01T10:02:30Z',
      content: '<USER_REQUEST>\nReal user message in tail after 64KiB system banner\n</USER_REQUEST>',
    });
    const tailUserFile = writeConversationLog(brainDir, 'conv-tail-user', 'transcript_full.jsonl', headSysRecords).filePath;

    const plannerOnlyFile = writeConversationLog(brainDir, 'conv-planner-only', 'transcript_full.jsonl', [
      {
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:03:00Z',
        content: 'Synthetic planner-only session stays visible by default.',
      },
    ]).filePath;

    // SYSTEM_MESSAGE head (>64 KiB) + USER_INPUT in middle + PLANNER_RESPONSE tail (>16 KiB) MUST stay visible!
    const middleUserRecords = [
      ...Array.from({ length: 12 }, (_, idx) => ({
        step_index: idx,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-01T10:03:10Z',
        content: `Middle-scan head system block ${idx} ${'h'.repeat(6200)}`,
      })),
      {
        step_index: 12,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:03:20Z',
        content: '<USER_REQUEST>\nMIDDLE_USER_NEEDLE session question between head and tail\n</USER_REQUEST>',
      },
      ...Array.from({ length: 6 }, (_, idx) => ({
        step_index: 13 + idx,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:03:30Z',
        content: `Middle-scan tail planner response ${idx} ${'t'.repeat(3500)}`,
      })),
    ];
    const middleUserFile = writeConversationLog(brainDir, 'conv-middle-user', 'transcript_full.jsonl', middleUserRecords).filePath;

    // Oversized >64 KiB first line with USER_INPUT in tail MUST still preserve line-1 started_at and workspaces!
    const bigHeadTailUser =
      `${JSON.stringify({
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        created_at: '2025-11-11T08:09:10Z',
        workspaces: ['/srv/projects/line-one-workspace'],
        content: `Giant initial banner ${'b'.repeat(70000)}`,
      })}\n`
      + `${JSON.stringify({
        step_index: 1,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2025-11-11T08:10:00Z',
        content: '<USER_REQUEST>Tail user prompt after giant first line</USER_REQUEST>',
      })}\n`;
    const bigHeadTailFile = writeConversationLog(brainDir, 'conv-big-head-tail-user', 'transcript_full.jsonl', bigHeadTailUser).filePath;

    // P1-1: Long >64 KiB middle USER_INPUT whose content precedes "type":"USER_INPUT" must fail open even on exact 64 KiB prefix
    const longMiddleTypeLastRecords = [
      {
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-01T10:03:40Z',
        content: `Long middle head system ${'h'.repeat(70000)}`,
      },
      {
        step_index: 1,
        content: `MIDDLE_LONG_CONTENT_FIRST_NEEDLE ${'m'.repeat(180000)}`,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:03:50Z',
      },
      ...Array.from({ length: 6 }, (_, idx) => ({
        step_index: 2 + idx,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:04:00Z',
        content: `Long middle tail planner ${idx} ${'t'.repeat(3500)}`,
      })),
    ];
    const longMiddleTypeLastFile = writeConversationLog(
      brainDir,
      'conv-middle-long-content-first',
      'transcript_full.jsonl',
      longMiddleTypeLastRecords
    ).filePath;

    const baseSec = Math.floor(Date.now() / 1000) - 200;
    utimesSync(mainFile, baseSec + 10, baseSec + 10);
    utimesSync(explicitPluginFile, baseSec + 20, baseSec + 20);
    utimesSync(subagentFile, baseSec + 30, baseSec + 30);
    utimesSync(bigSubagentFile, baseSec + 32, baseSec + 32);
    utimesSync(tailUserFile, baseSec + 35, baseSec + 35);
    utimesSync(plannerOnlyFile, baseSec + 40, baseSec + 40);
    utimesSync(middleUserFile, baseSec + 45, baseSec + 45);
    utimesSync(longMiddleTypeLastFile, baseSec + 47, baseSec + 47);
    utimesSync(bigHeadTailFile, baseSec + 50, baseSec + 50);

    const defaultListed = listRecentSessions({ limit: 15 }, envOpts);
    assert.deepEqual(
      defaultListed.sessions.map(s => s.conversation_id),
      [
        'conv-big-head-tail-user',
        'conv-middle-long-content-first',
        'conv-middle-user',
        'conv-planner-only',
        'conv-tail-user',
        'conv-explicit-plugin',
        'conv-main-user',
      ],
    );
    const longMiddleCross = searchAcrossSessions('MIDDLE_LONG_CONTENT_FIRST_NEEDLE', { max_sessions: 10 }, envOpts);
    assert.equal(longMiddleCross.totalMatches, 1);
    assert.equal(longMiddleCross.hits[0].conversation_id, 'conv-middle-long-content-first');
    const middleEntry = defaultListed.sessions.find(s => s.conversation_id === 'conv-middle-user');
    assert.ok(middleEntry.first_prompt.includes('MIDDLE_USER_NEEDLE'));
    assert.equal(Object.hasOwn(middleEntry, 'is_subagent'), false);

    const bigHeadEntry = defaultListed.sessions.find(s => s.conversation_id === 'conv-big-head-tail-user');
    assert.equal(bigHeadEntry.started_at, '2025-11-11T08:09:10Z');
    assert.deepEqual(bigHeadEntry.workspaces, ['/srv/projects/line-one-workspace']);
    assert.ok(bigHeadEntry.first_prompt.includes('Tail user prompt after giant first line'));

    // Cross-session "*" search ALSO sees conv-middle-user
    const middleCross = searchAcrossSessions('MIDDLE_USER_NEEDLE', { max_sessions: 10 }, envOpts);
    assert.equal(middleCross.totalMatches, 1);
    assert.equal(middleCross.hits[0].conversation_id, 'conv-middle-user');
    const mainEntry = defaultListed.sessions.find(s => s.conversation_id === 'conv-main-user');
    assert.deepEqual(mainEntry.workspaces, [realProject]);
    assert.equal(Object.hasOwn(mainEntry, 'is_subagent'), false);

    const explicitEntry = defaultListed.sessions.find(s => s.conversation_id === 'conv-explicit-plugin');
    assert.equal(explicitEntry.workspaces.includes('.agents/skills/tool'), false);
    assert.equal(explicitEntry.workspaces.includes('.gemini/cache/abc'), false);
    assert.equal(explicitEntry.workspaces.includes('/srv/injected-fake'), false);
    assert.equal(explicitEntry.workspaces.includes(pluginSrcExplicit), true);

    const tailUserEntry = defaultListed.sessions.find(s => s.conversation_id === 'conv-tail-user');
    assert.ok(tailUserEntry.first_prompt.includes('Real user message in tail'));

    // include_subagents: true surfaces both normal and >64KiB first-line subagents tagged is_subagent: true
    const withSubagents = listRecentSessions({ limit: 10, include_subagents: true }, envOpts);
    assert.equal(withSubagents.sessions.find(s => s.conversation_id === 'conv-subagent-worker')?.is_subagent, true);
    assert.equal(withSubagents.sessions.find(s => s.conversation_id === 'conv-big-subagent')?.is_subagent, true);

    // Cross-session search skips promptless SYSTEM_MESSAGE subagent sessions
    const crossRes = searchAcrossSessions('SUBAGENT_CROSS_NEEDLE', { max_sessions: 10 }, envOpts);
    assert.deepEqual(crossRes.hits.map(h => h.conversation_id), ['conv-main-user']);

    // Fit budget for sessions preserves primary workspaces instead of clearing all workspaces to []
    const paddedSessions = Array.from({ length: 25 }, (_, i) => ({
      conversation_id: `conv-pad-${i}`,
      updated_at: '2026-12-01T10:00:00Z',
      started_at: '2026-12-01T09:00:00Z',
      approx_steps: 10,
      size_bytes: 1000,
      first_prompt: `中文提示词填充详情内容标题 ${i} `.repeat(8),
      workspaces: [`/srv/projects/primary-app-${i}`, `/srv/projects/secondary-app-${i}`],
    }));
    const packedSessions = fitPayloadToByteLimit(
      { ok: true, sessions: paddedSessions, total_scanned: 25, partial: false },
      MAX_RESPONSE_BYTES,
    );
    assert.ok(Buffer.byteLength(packedSessions.text, 'utf8') <= MAX_RESPONSE_BYTES);
    assert.ok(packedSessions.payload.sessions.length >= 1);
    for (const s of packedSessions.payload.sessions) {
      assert.equal(s.workspaces.length, 1, `Expected primary workspace preserved on ${s.conversation_id}`);
      assert.match(s.workspaces[0], /^\/srv\/projects\/primary-app-/);
    }

    // Binary search text packer utilizes >3600 bytes on large Chinese read_steps without wasting 0.65x chunks
    const packedSteps = fitPayloadToByteLimit(
      {
        ok: true,
        found: true,
        conversationId: 'conv-pack',
        startStep: 0,
        endStep: 2,
        totalSteps: 3,
        maxStepIndex: 2,
        maxChars: 3800,
        truncated: false,
        steps: [0, 1, 2].map(idx => ({
          step_index: idx,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-01T10:00:00Z',
          chars: 1200,
          content: `第${idx}步中文内容预算填充详情`.repeat(80),
          files: [],
          truncated: false,
        })),
      },
      MAX_RESPONSE_BYTES,
    );
    const packedBytes = Buffer.byteLength(packedSteps.text, 'utf8');
    assert.ok(packedBytes <= MAX_RESPONSE_BYTES);
    assert.ok(packedBytes >= 3600, `Expected binary-search packer to use >= 3600 bytes, got ${packedBytes}`);
    assert.equal(packedSteps.payload.steps.length, 3);
  });

  it('relaxes multi-branch multi-unit queries and removes punctuated/bare stopwords cleanly', (t) => {
    const multiRelax = buildRelaxedQueryPlan(parseSearchQueryPlan('the foo bar OR baz qux'));
    assert.equal(multiRelax.canRelax, true);
    assert.deepEqual(multiRelax.branches.map(b => b.rawBranch), ['foo', 'bar', 'baz', 'qux']);

    assert.equal(buildRelaxedQueryPlan(parseSearchQueryPlan('foo OR bar')).canRelax, false);
    assert.equal(buildRelaxedQueryPlan(parseSearchQueryPlan('Foo foo')).canRelax, false);

    const stopwordOnlySingle = buildRelaxedQueryPlan(parseSearchQueryPlan('the foo'));
    assert.equal(stopwordOnlySingle.canRelax, true);
    assert.deepEqual(stopwordOnlySingle.branches.map(b => b.rawBranch), ['foo']);

    // Punctuated stopword like "the, uniquezz" must still detect "the" and keep only "uniquezz"
    const punctStopword = buildRelaxedQueryPlan(parseSearchQueryPlan('the, uniquezz'));
    assert.equal(punctStopword.canRelax, true);
    assert.equal(punctStopword.truncated, false);
    assert.deepEqual(punctStopword.branches.map(b => b.rawBranch), ['uniquezz']);

    // >8 unique relaxed terms sets truncated: true and propagates branches_truncated: true in single & cross search
    const over8Relax = buildRelaxedQueryPlan(parseSearchQueryPlan('r1tok r2tok r3tok r4tok r5tok r6tok r7tok r8tok r9tok'));
    assert.equal(over8Relax.canRelax, true);
    assert.equal(over8Relax.truncated, true);
    assert.equal(over8Relax.branches.length, 8);

    const { brainDir: rBrain, envOpts: rEnv } = makeSandbox(t, 'agy-ts-relax-trunc-');
    writeConversationLog(rBrain, 'conv-relax-trunc', 'transcript_full.jsonl', [
      { step_index: 0, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:00Z', content: 'Contains r1tok only' },
    ]);
    const singleTrunc = searchTranscript('conv-relax-trunc', 'r1tok r2tok r3tok r4tok r5tok r6tok r7tok r8tok r9tok', {}, rEnv);
    assert.equal(singleTrunc.match_mode, 'relaxed');
    assert.equal(singleTrunc.branches_truncated, true);
    const crossTrunc = searchAcrossSessions('r1tok r2tok r3tok r4tok r5tok r6tok r7tok r8tok r9tok', {}, rEnv);
    assert.equal(crossTrunc.match_mode, 'relaxed');
    assert.equal(crossTrunc.branches_truncated, true);

    // Reclaims spare bytes on non-session responses even after Phase 5 slices tail rows
    const postSlicePack = fitPayloadToByteLimit(
      {
        ok: true,
        found: true,
        conversationId: 'conv-sparse',
        startStep: 0,
        endStep: 29,
        totalSteps: 30,
        maxStepIndex: 29,
        maxChars: 3800,
        truncated: false,
        steps: Array.from({ length: 30 }, (_, idx) => ({
          step_index: idx,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-01T10:00:00Z',
          chars: idx === 0 ? 1500 : 80,
          content: idx === 0 ? 'SPARSE_FIRST_LONG_CONTENT_'.repeat(30) : `short step ${idx} body`,
          files: [],
          truncated: false,
        })),
      },
      MAX_RESPONSE_BYTES,
    );
    const postSliceBytes = Buffer.byteLength(postSlicePack.text, 'utf8');
    assert.ok(postSliceBytes <= MAX_RESPONSE_BYTES);
    assert.ok(postSliceBytes >= 3800, `Expected post-slice reclaim >= 3800B, got ${postSliceBytes}`);
  });
});

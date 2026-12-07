import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { closeDbQuietly, openIndexDb } from '../src/index/db.mjs';
import { syncConversationSteps } from '../src/index/sync.mjs';
import { searchTranscripts } from '../src/search/fts.mjs';
import { expandTermSynonyms } from '../src/search/synonyms.mjs';
import {
  buildExpandedQueryPlan,
  buildRelaxedQueryPlan,
  extractCjkBigrams,
  parseSearchQueryPlan,
  segmentCjkForFts,
} from '../src/search/tokenizer.mjs';
import { makeDualSandbox, makeSandbox, writeTranscript } from './helpers/sandbox.mjs';

describe('FTS5 tokenizer, CJK/EN search, OR expansion & withholding contracts', () => {
  it('supports English, code identifiers, CJK 2-gram/3+ char/single char, Kana/Hangul, and no-space mixed matching', async (t) => {
    const { brainDir, envOpts } = makeSandbox(t, 'agy-ctx-sr-');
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
    const { brainDir, envOpts } = makeSandbox(t, 'agy-ctx-sr-');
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

    const orRes = await searchTranscripts({ conversation_id: convId, query: 'alpha_only OR beta_only' }, envOpts);
    assert.equal(orRes.match_mode, 'exact');
    assert.deepEqual(orRes.hits.map(h => h.step_index), [2]);

    const quotedOr = parseSearchQueryPlan('"alpha_only OR beta_only"');
    assert.equal(quotedOr.branches.length, 1);
    const lowerOr = parseSearchQueryPlan('alpha_only or beta_only');
    assert.equal(lowerOr.branches.length, 1);
    const literalOps = parseSearchQueryPlan('"NOT AND OR"');
    assert.equal(literalOps.branches.length, 1);

    const expRes = await searchTranscripts({ conversation_id: convId, query: '压缩' }, envOpts);
    assert.equal(expRes.match_mode, 'expanded');
    assert.deepEqual(expRes.hits.map(h => h.step_index), [0]);
    assert.ok(Array.isArray(expRes.expanded_terms) && expRes.expanded_terms.length >= 1);

    const relRes = await searchTranscripts({ conversation_id: convId, query: 'the nonexistent_xyz retries' }, envOpts);
    assert.equal(relRes.match_mode, 'relaxed');
    assert.deepEqual(relRes.hits.map(h => h.step_index), [1]);

    const zeroRes = await searchTranscripts({ conversation_id: convId, query: 'totally_absent_zzz_token' }, envOpts);
    assert.equal(zeroRes.total_matches, 0);
    assert.equal(zeroRes.match_mode, 'exact');
  });

  it('supports conversation_ids batch array, wildcard "*" with exclude_conversation_id, and global BM25 ranking', async (t) => {
    const { brainDir, envOpts } = makeSandbox(t, 'agy-ctx-sr-');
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

  it('enforces R25/R26 explicit conversation_ids withholding, source=all override, and post-sync FTS timeout', async (t) => {
    const { desktopRoot, cliRoot, envOpts: dualOpts } = makeDualSandbox(t, 'agy-ctx-r25-sr-');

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
    ]);
    const allOverCli = await searchTranscripts({ conversation_id: snapCid, source: 'all', query: 'Desktop snapshot' }, { ...dualOpts, source: 'cli' });
    assert.equal(allOverCli.ok, true);
    assert.equal(allOverCli.hits.length, 2);

    const postTimeoutCid = 'r26-post-sync-timeout';
    writeTranscript(desktopRoot, postTimeoutCid, [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T11:00:00Z', content: 'Pre-synced FTS target token' },
    ]);
    const preOpen = openIndexDb(dualOpts);
    try { syncConversationSteps(preOpen.db, postTimeoutCid, { ...dualOpts, source: 'desktop' }); }
    finally { closeDbQuietly(preOpen.db); }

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

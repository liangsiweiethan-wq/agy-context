import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { parseJsonlBuffer } from '../src/core/jsonl.mjs';
import { probeHeadTailMeta } from '../src/core/probe.mjs';
import {
  isGenuineCorruptionError,
  isSqliteBusyOrLocked,
  quarantineCorruptDb,
  recoverCorruptDbSafely,
} from '../src/core/sqlite.mjs';
import {
  listSessions,
  lookupForkParentFromCatalog,
  refreshSessionCatalog,
} from '../src/index/catalog.mjs';
import {
  EMPTY_SHA256,
  SCHEMA_VERSION,
  closeDbQuietly,
  inspectSchemaState,
  openIndexDb,
  openIndexDbReadOnly,
  pruneIndexedStepsIfNeeded,
  touchSessionAccess,
} from '../src/index/db.mjs';
import { syncConversationSteps } from '../src/index/sync.mjs';

function trySymlink(target, linkPath, type) {
  try {
    symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (process.platform === 'win32' && err && (err.code === 'EPERM' || err.code === 'EACCES')) return false;
    throw err;
  }
}

function makeDualSandbox(t, prefix = 'agy-ctx-catsync-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const desktopRoot = join(root, 'desktop-brain');
  const cliRoot = join(root, 'cli-brain');
  const dataDir = join(root, 'plugin_data');
  mkdirSync(desktopRoot, { recursive: true });
  mkdirSync(cliRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const brainRoots = [
    { kind: 'desktop', dir: desktopRoot },
    { kind: 'cli', dir: cliRoot },
  ];
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return { root, desktopRoot, cliRoot, dataDir, brainRoots, envOpts: { brainRoots, dataDir } };
}

function writeTranscript(brainDir, convId, filename, records, mtimeSec = null) {
  const logsDir = join(brainDir, convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const filePath = join(logsDir, filename);
  const body = Array.isArray(records)
    ? `${records.map(r => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')}\n`
    : records;
  writeFileSync(filePath, body, 'utf8');
  if (mtimeSec !== null) {
    utimesSync(filePath, mtimeSec, mtimeSec);
  }
  return filePath;
}

describe('catalog & incremental sync contracts', () => {
  it('indexes >500 Desktop+CLI sessions without truncation, skips unchanged mtime/size, and cleans removed sessions', (t) => {
    const { desktopRoot, cliRoot, envOpts } = makeDualSandbox(t);
    const baseSec = 1_764_600_000;

    // 310 desktop + 250 cli = 560 sessions (> 500 legacy limit)
    for (let i = 0; i < 310; i += 1) {
      writeTranscript(
        desktopRoot,
        `desk-${String(i).padStart(4, '0')}`,
        'transcript_full.jsonl',
        [
          {
            step_index: 0,
            source: 'USER',
            type: 'USER_INPUT',
            created_at: '2026-12-01T10:00:00Z',
            content: `<USER_REQUEST>\nDesktop task ${i}\n</USER_REQUEST>`,
          },
        ],
        baseSec + i,
      );
    }
    for (let i = 0; i < 250; i += 1) {
      writeTranscript(
        cliRoot,
        `cli-${String(i).padStart(4, '0')}`,
        'transcript.jsonl',
        [
          {
            step_index: 0,
            source: 'USER',
            type: 'USER_INPUT',
            created_at: '2026-12-01T11:00:00Z',
            content: `<USER_REQUEST>\nCLI task ${i}\n</USER_REQUEST>`,
          },
        ],
        baseSec + 500 + i,
      );
    }

    const { db } = openIndexDb(envOpts);
    try {
      const first = refreshSessionCatalog(db, envOpts);
      assert.equal(first.total_scanned, 560);
      assert.equal(first.added, 560);
      assert.equal(first.removed, 0);

      // Second run with unchanged mtime/size must skip all parsing
      const second = refreshSessionCatalog(db, envOpts);
      assert.equal(second.total_scanned, 560);
      assert.equal(second.added, 0);
      assert.equal(second.updated, 0);
      assert.equal(second.removed, 0);

      // Sync one session and then delete its source folder -> removed cleanly from sessions & steps
      syncConversationSteps(db, 'desk-0000', envOpts);
      assert.equal(
        db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE conversation_id = ?').get('desk-0000').cnt,
        1,
      );
      rmSync(join(desktopRoot, 'desk-0000'), { recursive: true, force: true });

      const third = refreshSessionCatalog(db, envOpts);
      assert.equal(third.removed, 1);
      assert.equal(
        db.prepare('SELECT COUNT(*) AS cnt FROM sessions WHERE conversation_id = ?').get('desk-0000').cnt,
        0,
      );
      assert.equal(
        db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE conversation_id = ?').get('desk-0000').cnt,
        0,
      );
    } finally {
      closeDbQuietly(db);
    }

    const cliList = listSessions({ source: 'cli', limit: 50, query: 'cli-0249' }, envOpts);
    assert.equal(cliList.ok, true);
    assert.equal(cliList.sessions.length, 1);
    assert.equal(cliList.sessions[0].conversation_id, 'cli-0249');
    assert.equal(cliList.sessions[0].source_root, 'cli');

    const earliestDesk = listSessions({ source: 'desktop', query: 'desk-0001' }, envOpts);
    assert.equal(earliestDesk.sessions.length, 1);
    assert.equal(earliestDesk.sessions[0].conversation_id, 'desk-0001');
  });

  it('filters promptless subagents by default while keeping long-banner sessions with user turns', (t) => {
    const { desktopRoot, envOpts } = makeDualSandbox(t);

    writeTranscript(desktopRoot, 'conv-user-normal', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Normal user prompt' },
    ]);

    writeTranscript(desktopRoot, 'conv-subagent-only', 'transcript_full.jsonl', [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '2026-12-01T10:01:00Z', content: 'Worker boot prompt' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:05Z', content: 'Worker done' },
    ]);

    const bigHeadWithUser = [
      ...Array.from({ length: 12 }, (_, idx) => ({
        step_index: idx,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-01T10:02:00Z',
        content: `System banner ${idx} ${'x'.repeat(6500)}`,
      })),
      {
        step_index: 12,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:02:10Z',
        content: '<USER_REQUEST>\nReal user turn in middle\n</USER_REQUEST>',
      },
      ...Array.from({ length: 5 }, (_, idx) => ({
        step_index: 13 + idx,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:02:20Z',
        content: `Tail planner response ${idx} ${'y'.repeat(4000)}`,
      })),
    ];
    writeTranscript(desktopRoot, 'conv-middle-user', 'transcript_full.jsonl', bigHeadWithUser);

    const hidden = listSessions({ limit: 20 }, envOpts);
    const hiddenIds = hidden.sessions.map(s => s.conversation_id);
    assert.ok(hiddenIds.includes('conv-user-normal'));
    assert.ok(hiddenIds.includes('conv-middle-user'));
    assert.equal(hiddenIds.includes('conv-subagent-only'), false);

    const shown = listSessions({ limit: 20, include_subagents: true }, envOpts);
    const subRow = shown.sessions.find(s => s.conversation_id === 'conv-subagent-only');
    assert.ok(subRow);
    assert.equal(subRow.is_subagent, true);
  });

  it('syncs in 200-step batches, holds back partial trailing JSONL, and rebuilds on truncation/same-size rewrite', (t) => {
    const { desktopRoot, envOpts } = makeDualSandbox(t);
    const convId = 'conv-sync-flow';

    const batchRows = Array.from({ length: 450 }, (_, i) => ({
      step_index: i,
      source: i % 2 === 0 ? 'USER' : 'MODEL',
      type: i % 2 === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE',
      created_at: '2026-12-01T12:00:00Z',
      content: `Batch step ${i} payload token_${i}`,
    }));

    const tpath = writeTranscript(desktopRoot, convId, 'transcript_full.jsonl', batchRows, 1_764_600_100);
    const partialTail = '{"step_index":450,"source":"USER","type":"USER_INPUT","content":"incomplete';
    appendFileSync(tpath, partialTail, 'utf8');
    const beforeMtimeMs = statSync(tpath).mtimeMs;

    const { db } = openIndexDb(envOpts);
    try {
      const s1 = syncConversationSteps(db, convId, envOpts);
      assert.equal(s1.ok, true);
      assert.equal(s1.found, true);
      assert.equal(s1.added_steps, 450);
      assert.equal(s1.total_steps, 450);
      assert.equal(s1.max_step_index, 449);
      assert.equal(s1.byte_offset, statSync(tpath).size - Buffer.byteLength(partialTail, 'utf8'));
      assert.equal(statSync(tpath).mtimeMs, beforeMtimeMs);

      // Complete the trailing line -> incremental append picks up step 450 only
      appendFileSync(tpath, ' completed_tail"}\n', 'utf8');
      const s2 = syncConversationSteps(db, convId, envOpts);
      assert.equal(s2.rebuilt, false);
      assert.equal(s2.added_steps, 1);
      assert.equal(s2.total_steps, 451);

      // Truncate/shrink file -> triggers automatic full rebuild
      writeTranscript(
        desktopRoot,
        convId,
        'transcript_full.jsonl',
        [
          { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T12:10:00Z', content: 'shrunk_v1' },
        ],
        1_764_600_200,
      );
      const s3 = syncConversationSteps(db, convId, envOpts);
      assert.equal(s3.rebuilt, true);
      assert.equal(s3.total_steps, 1);

      // Same-size rewrite with updated mtime_ns -> triggers automatic full rebuild
      const lineA = `${JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T12:10:00Z', content: 'AAAA_1111' })}\n`;
      const lineB = `${JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T12:10:00Z', content: 'BBBB_2222' })}\n`;
      assert.equal(Buffer.byteLength(lineA, 'utf8'), Buffer.byteLength(lineB, 'utf8'));
      writeTranscript(desktopRoot, convId, 'transcript_full.jsonl', lineA, 1_764_600_300);
      syncConversationSteps(db, convId, envOpts);

      writeTranscript(desktopRoot, convId, 'transcript_full.jsonl', lineB, 1_764_600_350);
      const s4 = syncConversationSteps(db, convId, envOpts);
      assert.equal(s4.rebuilt, true);
      const stored = db.prepare('SELECT raw_text FROM steps WHERE conversation_id = ?').get(convId);
      assert.equal(stored.raw_text, 'BBBB_2222');

      // Upgrade from transcript.jsonl -> transcript_full.jsonl rebuilds cleanly
      const upId = 'conv-upgrade-full';
      writeTranscript(desktopRoot, upId, 'transcript.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T12:00:00Z', content: 'compact only' },
      ], 1_764_600_400);
      const u1 = syncConversationSteps(db, upId, envOpts);
      assert.equal(u1.source_file, 'transcript.jsonl');

      writeTranscript(desktopRoot, upId, 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T12:00:00Z', content: 'full upgraded step 0' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T12:00:05Z', content: 'full upgraded step 1' },
      ], 1_764_600_410);
      const u2 = syncConversationSteps(db, upId, envOpts);
      assert.equal(u2.rebuilt, true);
      assert.equal(u2.source_file, 'transcript_full.jsonl');
      assert.equal(u2.total_steps, 2);

      // Expired deadline returns timed_out & partial cleanly on unsynced work
      writeTranscript(desktopRoot, 'conv-timeout-sync', 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T12:00:00Z', content: 'timeout check' },
      ], 1_764_600_420);
      const timedOutSync = syncConversationSteps(db, 'conv-timeout-sync', { ...envOpts, deadlineAt: Date.now() - 1 });
      assert.equal(timedOutSync.timed_out, true);
      assert.equal(timedOutSync.partial, true);
    } finally {
      closeDbQuietly(db);
    }
  });

  it('prunes LRU steps with incremental_vacuum while keeping sessions catalog rows and protectedIds intact', (t) => {
    const { desktopRoot, envOpts } = makeDualSandbox(t);
    const pad = 'lru_step_payload_'.repeat(300);

    for (const cid of ['conv-lru-old', 'conv-lru-mid', 'conv-lru-protected']) {
      writeTranscript(desktopRoot, cid, 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: `${cid} ${pad}` },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: `${cid} reply ${pad}` },
      ]);
    }

    const { db, db_path } = openIndexDb(envOpts);
    try {
      refreshSessionCatalog(db, envOpts);
      syncConversationSteps(db, 'conv-lru-old', envOpts);
      syncConversationSteps(db, 'conv-lru-mid', envOpts);
      syncConversationSteps(db, 'conv-lru-protected', envOpts);

      // Force deterministic LRU ordering
      db.prepare('UPDATE sessions SET last_accessed_ms = ? WHERE conversation_id = ?').run(100, 'conv-lru-old');
      db.prepare('UPDATE sessions SET last_accessed_ms = ? WHERE conversation_id = ?').run(200, 'conv-lru-mid');
      touchSessionAccess(db, ['conv-lru-protected']);

      const pruneRes = pruneIndexedStepsIfNeeded(db, db_path, {
        ...envOpts,
        maxCacheBytes: 1024,
        protectedIds: ['conv-lru-protected'],
      });
      assert.ok(pruneRes);

      // Sessions catalog rows remain intact!
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM sessions').get().cnt, 3);
      // Old unprotected session steps were cleared, while protected session steps stayed
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE conversation_id = ?').get('conv-lru-old').cnt, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE conversation_id = ?').get('conv-lru-protected').cnt, 2);
      assert.equal(db.prepare('SELECT indexed_steps FROM sessions WHERE conversation_id = ?').get('conv-lru-old').indexed_steps, 0);
    } finally {
      closeDbQuietly(db);
    }
  });

  it('recovers automatically from corrupt index.sqlite without touching source transcript files', (t) => {
    const { desktopRoot, envOpts } = makeDualSandbox(t);
    const tpath = writeTranscript(
      desktopRoot,
      'conv-corrupt-source',
      'transcript_full.jsonl',
      [{ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'untouched source' }],
      1_764_600_400,
    );
    const beforeSource = readFileSync(tpath, 'utf8');
    const beforeMtime = statSync(tpath).mtimeMs;

    const first = openIndexDb(envOpts);
    const dbPath = first.db_path;
    closeDbQuietly(first.db);

    // Corrupt index.sqlite header
    writeFileSync(dbPath, 'not a valid sqlite database payload!!!', 'utf8');

    const recovered = openIndexDb(envOpts);
    try {
      assert.equal(existsSync(recovered.db_path), true);
      const ref = refreshSessionCatalog(recovered.db, envOpts);
      assert.equal(ref.added, 1);
    } finally {
      closeDbQuietly(recovered.db);
    }

    assert.equal(readFileSync(tpath, 'utf8'), beforeSource);
    assert.equal(statSync(tpath).mtimeMs, beforeMtime);
  });

  it('resolves fork lineage via read-only index.sqlite catalog lookup (<4 hops)', (t) => {
    const { desktopRoot, envOpts, brainRoots } = makeDualSandbox(t);
    writeTranscript(desktopRoot, 'parent-fork', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Origin prompt' },
      { step_index: 49, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:05:00Z', content: 'Last parent turn' },
    ]);
    writeTranscript(desktopRoot, 'child-fork', 'transcript_full.jsonl', [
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
    writeTranscript(desktopRoot, 'p-other-ws', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', metadata: { workspace: '/work/repo-b' }, content: 'Other repo' },
      { step_index: 49, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:04:00Z', content: 'End other' },
    ]);
    writeTranscript(desktopRoot, 'p-future-step', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', metadata: { workspace: '/work/repo-a' }, content: 'Started early' },
      { step_index: 49, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T12:00:00Z', content: 'Too late' },
    ]);
    writeTranscript(desktopRoot, 'p-valid-ws', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', metadata: { workspace: '/work/repo-a' }, content: 'Right repo' },
      { step_index: 49, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:04:30Z', content: 'Valid boundary' },
    ]);
    writeTranscript(desktopRoot, 'child-ws', 'transcript_full.jsonl', [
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

  it('distinguishes extended SQLite busy vs corrupt codes, rebuilds v1->v2 with CASCADE, guards unsupported schema tags, detects mid-file rewrites, and stops pruning on WAL busy', (t) => {
    // 1. Extended SQLite codes (& 0xff: 5/6 busy vs 11/26 corrupt)
    assert.equal(isSqliteBusyOrLocked({ errcode: 5 }), true);
    assert.equal(isSqliteBusyOrLocked({ errcode: 517 }), true); // SQLITE_BUSY_SNAPSHOT (2<<8 | 5)
    assert.equal(isSqliteBusyOrLocked({ errcode: 262 }), true); // SQLITE_LOCKED_SHAREDCACHE (1<<8 | 6)
    assert.equal(isGenuineCorruptionError({ errcode: 517 }), false);
    assert.equal(isGenuineCorruptionError({ errcode: 262 }), false);
    assert.equal(isGenuineCorruptionError({ errcode: 11 }), true);
    assert.equal(isGenuineCorruptionError({ errcode: 267 }), true); // SQLITE_CORRUPT_VTAB (1<<8 | 11)
    assert.equal(isGenuineCorruptionError({ errcode: 26 }), true);

    const { desktopRoot, dataDir, envOpts } = makeDualSandbox(t, 'agy-ctx-gate1-cat-');

    // 2. Unsupported schema tags ('99', '2.1', '3-alpha') throw UNSUPPORTED_SCHEMA_VERSION without dropping DB
    const dbPath = join(dataDir, 'index.sqlite');
    for (const unsupportedTag of ['99', '2.1', '3-alpha']) {
      const futureDb = new DatabaseSync(dbPath);
      try {
        futureDb.exec(`
          CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE sessions (conversation_id TEXT PRIMARY KEY, source_root TEXT NOT NULL, source_file TEXT NOT NULL, source_dev TEXT NOT NULL, source_ino TEXT NOT NULL, mtime_ns TEXT NOT NULL, size_bytes INTEGER NOT NULL, started_at TEXT NOT NULL, updated_at TEXT NOT NULL, first_step INTEGER NOT NULL DEFAULT 0, first_epoch_ms INTEGER, approx_steps INTEGER NOT NULL DEFAULT 0, indexed_steps INTEGER NOT NULL DEFAULT 0, max_step INTEGER NOT NULL DEFAULT -1, indexed_offset INTEGER NOT NULL DEFAULT 0, prefix_sha256 TEXT NOT NULL DEFAULT '', first_prompt TEXT NOT NULL DEFAULT '', workspaces_json TEXT NOT NULL DEFAULT '[]', is_subagent INTEGER NOT NULL DEFAULT 0, last_accessed_ms INTEGER NOT NULL DEFAULT 0);
          CREATE TABLE steps (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, step_index INTEGER NOT NULL, source TEXT NOT NULL, type TEXT NOT NULL, created_at TEXT NOT NULL, raw_text TEXT NOT NULL, fts_text TEXT, preview_text TEXT NOT NULL, files_json TEXT NOT NULL, is_noise INTEGER NOT NULL DEFAULT 0, UNIQUE(conversation_id, step_index));
          CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);
          CREATE TABLE step_embeddings (step_id INTEGER PRIMARY KEY, model TEXT NOT NULL, dims INTEGER NOT NULL, vec BLOB NOT NULL);
          INSERT INTO meta(key, value) VALUES ('schema_version', '${unsupportedTag}'), ('marker', 'keep-me');
        `);
      } finally {
        futureDb.close();
      }
      assert.throws(
        () => openIndexDb(envOpts),
        err => err && err.code === 'UNSUPPORTED_SCHEMA_VERSION',
      );
      const checkPreserved = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.equal(checkPreserved.prepare("SELECT value FROM meta WHERE key = 'marker'").get().value, 'keep-me');
      } finally {
        checkPreserved.close();
      }
      rmSync(dbPath, { force: true });
    }

    // 3. v1 -> v2 cleanly drops & rebuilds derived cache inside BEGIN IMMEDIATE and enforces ON DELETE CASCADE
    const v1Db = new DatabaseSync(dbPath);
    try {
      v1Db.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE sessions (conversation_id TEXT PRIMARY KEY, source_root TEXT NOT NULL, source_file TEXT NOT NULL, source_dev TEXT NOT NULL, source_ino TEXT NOT NULL, mtime_ns TEXT NOT NULL, size_bytes INTEGER NOT NULL, started_at TEXT NOT NULL, updated_at TEXT NOT NULL, first_step INTEGER NOT NULL DEFAULT 0, first_epoch_ms INTEGER, approx_steps INTEGER NOT NULL DEFAULT 0, indexed_steps INTEGER NOT NULL DEFAULT 0, max_step INTEGER NOT NULL DEFAULT -1, indexed_offset INTEGER NOT NULL DEFAULT 0, first_prompt TEXT NOT NULL DEFAULT '', workspaces_json TEXT NOT NULL DEFAULT '[]', is_subagent INTEGER NOT NULL DEFAULT 0, last_accessed_ms INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE steps (id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, step_index INTEGER NOT NULL, source TEXT NOT NULL, type TEXT NOT NULL, created_at TEXT NOT NULL, raw_text TEXT NOT NULL, fts_text TEXT, preview_text TEXT NOT NULL, files_json TEXT NOT NULL, is_noise INTEGER NOT NULL DEFAULT 0, UNIQUE(conversation_id, step_index));
        CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);
        CREATE TABLE step_embeddings (step_id INTEGER PRIMARY KEY, model TEXT NOT NULL, dims INTEGER NOT NULL, vec BLOB NOT NULL);
        INSERT INTO meta(key, value) VALUES ('schema_version', '1');
        INSERT INTO steps(id, conversation_id, step_index, source, type, created_at, raw_text, fts_text, preview_text, files_json, is_noise)
          VALUES (1, 'c1', 0, 'USER', 'USER_INPUT', '2026-12-01T00:00:00Z', 'hi', NULL, 'hi', '[]', 0);
        INSERT INTO step_embeddings(step_id, model, dims, vec) VALUES (1, 'm', 1, X'0000803f'), (999, 'm', 1, X'0000803f');
      `);
    } finally {
      v1Db.close();
    }
    const rebuilt = openIndexDb(envOpts);
    try {
      assert.equal(SCHEMA_VERSION, '2');
      assert.equal(rebuilt.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value, '2');
      assert.equal(rebuilt.db.prepare('SELECT COUNT(*) AS c FROM steps').get().c, 0);
      assert.equal(rebuilt.db.prepare('SELECT COUNT(*) AS c FROM step_embeddings').get().c, 0);

      // Verify ON DELETE CASCADE removes child step_embeddings when a fresh parent step is deleted
      const inserted = rebuilt.db.prepare(`
        INSERT INTO steps(conversation_id, step_index, source, type, created_at, raw_text, fts_text, preview_text, files_json, is_noise)
        VALUES ('c2', 0, 'USER', 'USER_INPUT', '2026-12-01T00:00:00Z', 'fresh step', 'fresh step', 'fresh step', '[]', 0)
      `).run();
      const freshId = Number(inserted.lastInsertRowid);
      rebuilt.db.prepare("INSERT INTO step_embeddings(step_id, model, dims, vec) VALUES (?, 'm', 1, X'0000803f')").run(freshId);
      assert.equal(rebuilt.db.prepare('SELECT COUNT(*) AS c FROM step_embeddings').get().c, 1);

      rebuilt.db.prepare('DELETE FROM steps WHERE id = ?').run(freshId);
      assert.equal(rebuilt.db.prepare('SELECT COUNT(*) AS c FROM step_embeddings').get().c, 0);
    } finally {
      closeDbQuietly(rebuilt.db);
    }

    // 4. Full-prefix SHA-256 detects mid-file rewrite between 4KiB head and 4KiB tail even when total byte length matches
    const prefixRows = Array.from({ length: 60 }, (_, i) => ({
      step_index: i,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T10:00:00Z',
      content: `Step_${String(i).padStart(3, '0')}_` + 'A'.repeat(180),
    }));
    const tpath = writeTranscript(desktopRoot, 'conv-mid-hash', 'transcript_full.jsonl', prefixRows, 1_764_600_500);
    const openMid = openIndexDb(envOpts);
    try {
      const s1 = syncConversationSteps(openMid.db, 'conv-mid-hash', envOpts);
      assert.equal(s1.total_steps, 60);

      // Mutate step 30 (well past 4KiB head and well before 4KiB tail) with identical byte length, then append one line
      const mutatedRows = prefixRows.map((r, idx) => (idx === 30 ? { ...r, content: `Step_030_` + 'B'.repeat(180) } : r));
      mutatedRows.push({
        step_index: 60,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:01:00Z',
        content: 'appended trigger',
      });
      writeTranscript(desktopRoot, 'conv-mid-hash', 'transcript_full.jsonl', mutatedRows, 1_764_600_510);

      const s2 = syncConversationSteps(openMid.db, 'conv-mid-hash', envOpts);
      assert.equal(s2.rebuilt, true);
      const step30 = openMid.db.prepare('SELECT raw_text FROM steps WHERE conversation_id = ? AND step_index = 30').get('conv-mid-hash');
      assert.ok(step30.raw_text.includes('BBBB'));

      // 5. WAL-busy reader snapshot stops pruneIndexedStepsIfNeeded cleanly
      const reader = new DatabaseSync(openMid.db_path);
      try {
        reader.exec('BEGIN; SELECT COUNT(*) FROM sessions;');
        // Write a fresh WAL frame while reader pins an older snapshot
        writeTranscript(desktopRoot, 'conv-wal-pin', 'transcript_full.jsonl', [
          { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:02:00Z', content: 'wal pin payload '.repeat(200) },
        ]);
        syncConversationSteps(openMid.db, 'conv-wal-pin', envOpts);

        openMid.db.exec('PRAGMA busy_timeout = 50;');
        const pruneBusy = pruneIndexedStepsIfNeeded(openMid.db, openMid.db_path, {
          ...envOpts,
          maxCacheBytes: 1024,
        });
        assert.equal(pruneBusy.skipped, true);
        assert.equal(pruneBusy.pruned_sessions, 0);
        assert.equal(openMid.db.prepare('SELECT COUNT(*) AS c FROM steps WHERE conversation_id = ?').get('conv-mid-hash').c, 61);
      } finally {
        try { reader.exec('ROLLBACK;'); } catch {}
        reader.close();
      }
    } finally {
      closeDbQuietly(openMid.db);
    }
  });

  it('enforces Gate 2 serialized corrupt DB recovery, resume timeout hash preservation, and ENOENT/partial root catalog safety', (t) => {
    const { desktopRoot, cliRoot, dataDir, envOpts } = makeDualSandbox(t, 'agy-ctx-gate2-cat-');

    // 1. recoverCorruptDbSafely: double-check healthy DB reuse + max-1 .corrupt-* retention + lock cleanup
    const recDbPath = join(dataDir, 'gate2-recover.sqlite');
    const verifyOpenFn = (p) => {
      const db = new DatabaseSync(p);
      try {
        db.exec('CREATE TABLE IF NOT EXISTS probe (k TEXT PRIMARY KEY); SELECT COUNT(*) FROM probe;');
        return db;
      } catch (err) {
        try { db.close(); } catch {}
        throw err;
      }
    };

    // First corrupt DB -> quarantined once, lockfile removed
    writeFileSync(recDbPath, 'not-a-sqlite-db-1', 'utf8');
    const rec1 = recoverCorruptDbSafely(recDbPath, verifyOpenFn);
    rec1.close();
    assert.equal(existsSync(`${recDbPath}.quarantine.lock`), false);
    const corruptBackups1 = readdirSync(dataDir).filter(f => f.startsWith('gate2-recover.sqlite.corrupt-'));
    assert.equal(corruptBackups1.length, 1);

    // Double-check reuse when peer already repaired DB: zero new .corrupt-* backups
    const reused = recoverCorruptDbSafely(recDbPath, verifyOpenFn);
    reused.close();
    const corruptBackupsAfterReuse = readdirSync(dataDir).filter(f => f.startsWith('gate2-recover.sqlite.corrupt-'));
    assert.deepEqual(corruptBackupsAfterReuse, corruptBackups1);

    // Second genuine corruption retains at most 1 recent .corrupt-* backup
    writeFileSync(recDbPath, 'not-a-sqlite-db-2', 'utf8');
    const rec2 = recoverCorruptDbSafely(recDbPath, verifyOpenFn);
    rec2.close();
    const corruptBackups2 = readdirSync(dataDir).filter(f => f.startsWith('gate2-recover.sqlite.corrupt-'));
    assert.equal(corruptBackups2.length, 1);

    // 2. sync.mjs incremental resume hash timeout preserves valid prefix_sha256 (never writes 'EMPTY')
    const resumeCid = 'conv-resume-timeout';
    const baseRecords = Array.from({ length: 10 }, (_, i) => ({
      step_index: i,
      source: i % 2 === 0 ? 'USER' : 'MODEL',
      type: i % 2 === 0 ? 'USER_INPUT' : 'PLANNER_RESPONSE',
      created_at: '2026-12-01T10:00:00Z',
      content: `Resume check step ${i}`,
    }));
    const resumePath = writeTranscript(desktopRoot, resumeCid, 'transcript_full.jsonl', baseRecords, 1_764_600_600);

    const { db } = openIndexDb(envOpts);
    try {
      const initialSync = syncConversationSteps(db, resumeCid, envOpts);
      assert.equal(initialSync.total_steps, 10);
      const beforeRow = db.prepare('SELECT indexed_offset, prefix_sha256 FROM sessions WHERE conversation_id = ?').get(resumeCid);
      assert.equal(beforeRow.prefix_sha256.length, 64);

      appendFileSync(
        resumePath,
        `${JSON.stringify({ step_index: 10, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:01:00Z', content: 'Appended after pause' })}\n`,
        'utf8',
      );
      const timedOutSync = syncConversationSteps(db, resumeCid, { ...envOpts, deadlineAt: 0 });
      assert.equal(timedOutSync.found, true);
      assert.equal(timedOutSync.partial, true);
      assert.equal(timedOutSync.timed_out, true);
      assert.equal(timedOutSync.did_write, false);

      const afterTimeoutRow = db.prepare('SELECT indexed_offset, prefix_sha256 FROM sessions WHERE conversation_id = ?').get(resumeCid);
      assert.equal(afterTimeoutRow.indexed_offset, beforeRow.indexed_offset);
      assert.equal(afterTimeoutRow.prefix_sha256, beforeRow.prefix_sha256);

      const recoveredSync = syncConversationSteps(db, resumeCid, envOpts);
      assert.equal(recoveredSync.rebuilt, false);
      assert.equal(recoveredSync.timed_out, false);
      assert.equal(recoveredSync.total_steps, 11);

      // 3. catalog.mjs preserves existing rows on ENOENT root and partial deadline
      writeTranscript(cliRoot, 'cli-keep', 'transcript.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T11:00:00Z', content: 'Keep across missing cli root' },
      ]);
      const fullCat = refreshSessionCatalog(db, envOpts);
      assert.equal(fullCat.partial, false);
      assert.ok(db.prepare('SELECT conversation_id FROM sessions WHERE conversation_id = ?').get('cli-keep'));

      // Remove cliRoot (ENOENT) -> cli-keep row must NOT be deleted when cli root cannot be scanned
      rmSync(cliRoot, { recursive: true, force: true });
      refreshSessionCatalog(db, envOpts);
      assert.ok(db.prepare('SELECT conversation_id FROM sessions WHERE conversation_id = ?').get('cli-keep'));

      // Recreate cliRoot with a new session, then interrupt refreshSessionCatalog with deadlineAt: 0
      writeTranscript(cliRoot, 'cli-new-partial', 'transcript.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T12:00:00Z', content: 'Should wait for full scan' },
      ]);
      const partialCat = refreshSessionCatalog(db, { ...envOpts, deadlineAt: 0 });
      assert.equal(partialCat.partial, true);
      assert.ok(db.prepare('SELECT conversation_id FROM sessions WHERE conversation_id = ?').get('cli-keep'));
      assert.equal(db.prepare('SELECT conversation_id FROM sessions WHERE conversation_id = ?').get('cli-new-partial'), undefined);

      // Normal refresh picks up cli-new-partial cleanly
      const finalCat = refreshSessionCatalog(db, envOpts);
      assert.equal(finalCat.partial, false);
      assert.ok(db.prepare('SELECT conversation_id FROM sessions WHERE conversation_id = ?').get('cli-new-partial'));
    } finally {
      closeDbQuietly(db);
    }
  });

  it('enforces R3 lock ownership, EMPTY_SHA256 single-pass hash, partial meta skip, and preferred-root protection', (t) => {
    const { desktopRoot, cliRoot, dataDir, envOpts } = makeDualSandbox(t, 'agy-ctx-r3-cat-');

    // 1. recoverCorruptDbSafely: live-PID lock non-theft (never steal by age) + dead-PID .reap cleanup
    const lockDbPath = join(dataDir, 'r3-lock.sqlite');
    const lockPath = `${lockDbPath}.quarantine.lock`;
    const verifyOpenFn = (p) => {
      const db = new DatabaseSync(p);
      try {
        db.exec('CREATE TABLE IF NOT EXISTS probe (k TEXT PRIMARY KEY); SELECT COUNT(*) FROM probe;');
        return db;
      } catch (err) {
        try { db.close(); } catch {}
        throw err;
      }
    };

    // Live PID lock backdated 1 hour MUST NOT be stolen
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'live-owner' }), 'utf8');
    const oldSec = Math.floor(Date.now() / 1000) - 3600;
    utimesSync(lockPath, oldSec, oldSec);
    assert.throws(
      () => recoverCorruptDbSafely(lockDbPath, verifyOpenFn, { lockTimeoutMs: 40 }),
      err => err && err.code === 'DB_QUARANTINE_LOCK_TIMEOUT',
    );
    assert.equal(existsSync(lockPath), true);
    rmSync(lockPath, { force: true });

    // Dead PID lock (from exited child) is safely reaped via .reap and cleaned up
    const childRes = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
    assert.equal(childRes.status, 0);
    const deadPid = Number(childRes.stdout.trim());
    assert.ok(Number.isInteger(deadPid) && deadPid > 0);
    writeFileSync(lockPath, JSON.stringify({ pid: deadPid, token: 'dead-owner' }), 'utf8');
    const recoveredAfterDead = recoverCorruptDbSafely(lockDbPath, verifyOpenFn);
    recoveredAfterDead.close();
    assert.equal(existsSync(lockPath), false);
    assert.equal(existsSync(`${lockPath}.reap`), false);

    const { db } = openIndexDb(envOpts);
    try {
      // 2. 0-byte transcript stores EMPTY_SHA256 (not 'EMPTY')
      writeTranscript(desktopRoot, 'conv-empty-sha', 'transcript_full.jsonl', '');
      const emptySync = syncConversationSteps(db, 'conv-empty-sha', envOpts);
      assert.equal(emptySync.total_steps, 0);
      const emptyRow = db.prepare('SELECT indexed_offset, prefix_sha256 FROM sessions WHERE conversation_id = ?').get('conv-empty-sha');
      assert.equal(emptyRow.indexed_offset, 0);
      assert.equal(emptyRow.prefix_sha256, EMPTY_SHA256);
      assert.notEqual(emptyRow.prefix_sha256, 'EMPTY');

      // 3. Single-pass BOM + CRLF + trailing valid line sync matches exact raw prefix bytes
      const crlfPayload = `\ufeff${JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'BOM CRLF' })}\r\n${JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:01Z', content: 'tail without nl' })}`;
      const crlfPath = writeTranscript(desktopRoot, 'conv-crlf-hash', 'transcript_full.jsonl', crlfPayload);
      const crlfSync = syncConversationSteps(db, 'conv-crlf-hash', envOpts);
      assert.equal(crlfSync.total_steps, 2);
      const crlfRow = db.prepare('SELECT indexed_offset, prefix_sha256 FROM sessions WHERE conversation_id = ?').get('conv-crlf-hash');
      const expectedDigest = createHash('sha256').update(readFileSync(crlfPath).subarray(0, crlfRow.indexed_offset)).digest('hex');
      assert.equal(crlfRow.prefix_sha256, expectedDigest);

      // 4. meta.partial / expired deadline skips inserting incomplete sessions row
      writeTranscript(desktopRoot, 'conv-partial-meta', 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Should not insert partial meta' },
      ]);
      const partialRes = syncConversationSteps(db, 'conv-partial-meta', { ...envOpts, deadlineAt: 0 });
      assert.equal(partialRes.partial, true);
      assert.equal(partialRes.timed_out, true);
      assert.equal(db.prepare('SELECT conversation_id FROM sessions WHERE conversation_id = ?').get('conv-partial-meta'), undefined);

      // 5. Missing/ENOENT preferred desktop root does NOT allow CLI fallback to overwrite shared session/steps
      writeTranscript(desktopRoot, 'shared-pref', 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>\nDesktop authoritative\n</USER_REQUEST>' },
      ]);
      writeTranscript(cliRoot, 'shared-pref', 'transcript.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T09:00:00Z', content: '<USER_REQUEST>\nCLI lower priority\n</USER_REQUEST>' },
      ]);
      refreshSessionCatalog(db, envOpts);
      syncConversationSteps(db, 'shared-pref', envOpts);
      assert.equal(db.prepare('SELECT source_root FROM sessions WHERE conversation_id = ?').get('shared-pref').source_root, 'desktop');

      rmSync(desktopRoot, { recursive: true, force: true });
      refreshSessionCatalog(db, envOpts);
      const preservedRow = db.prepare('SELECT source_root, first_prompt FROM sessions WHERE conversation_id = ?').get('shared-pref');
      assert.equal(preservedRow.source_root, 'desktop');
      assert.ok(preservedRow.first_prompt.includes('Desktop authoritative'));
      const preservedStep = db.prepare('SELECT raw_text FROM steps WHERE conversation_id = ? AND step_index = 0').get('shared-pref');
      assert.ok(preservedStep.raw_text.includes('Desktop authoritative'));
    } finally {
      closeDbQuietly(db);
    }
  });

  it('enforces R4 blank/bad-tail prefix_sha256 invariant, source-switch metadata refresh, full-column schema check, and probe short-read', (t) => {
    const { desktopRoot, cliRoot, dataDir, envOpts } = makeDualSandbox(t, 'agy-ctx-r4-cat-');

    const { db } = openIndexDb(envOpts);
    try {
      // 1. Transcript ending with record\n\n and record\n{bad}\n stores exact prefix_sha256 === sha256(file[0..indexed_offset]) and resumes with rebuilt: false
      const rec0 = JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'First line' });
      const rec1 = JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:00:05Z', content: 'Second line' });
      for (const [cid, suffix] of [
        ['conv-blank-tail', '\n'],
        ['conv-bad-tail', '{bad json}\n'],
      ]) {
        const tp = writeTranscript(desktopRoot, cid, 'transcript_full.jsonl', `${rec0}\n${suffix}`);
        const s1 = syncConversationSteps(db, cid, envOpts);
        assert.equal(s1.total_steps, 1);
        const row1 = db.prepare('SELECT indexed_offset, prefix_sha256 FROM sessions WHERE conversation_id = ?').get(cid);
        const expectedSha = createHash('sha256').update(readFileSync(tp).subarray(0, row1.indexed_offset)).digest('hex');
        assert.equal(row1.prefix_sha256, expectedSha);

        appendFileSync(tp, `${rec1}\n`, 'utf8');
        const s2 = syncConversationSteps(db, cid, envOpts);
        assert.equal(s2.rebuilt, false);
        assert.equal(s2.total_steps, 2);
      }

      // 2. Shared-ID cli -> desktop and desktop -> cli sync refreshes full session metadata cleanly
      writeTranscript(cliRoot, 'shared-meta-r4', 'transcript.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T09:00:00Z', content: '<USER_REQUEST>\nCLI prompt alpha /srv/cli-proj/a.mjs\n</USER_REQUEST>' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T09:01:00Z', tool_calls: [{ name: 'edit_file', args: { Path: '/srv/cli-proj/a.mjs' } }] },
        { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T09:02:00Z', content: 'cli step 2' },
      ]);
      writeTranscript(desktopRoot, 'shared-meta-r4', 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>\nDesktop prompt beta /srv/desk-proj/b.mjs\n</USER_REQUEST>' },
      ]);

      syncConversationSteps(db, 'shared-meta-r4', { ...envOpts, source: 'cli' });
      const metaCli = db.prepare('SELECT source_root, first_prompt, workspaces_json, approx_steps FROM sessions WHERE conversation_id = ?').get('shared-meta-r4');
      assert.equal(metaCli.source_root, 'cli');
      assert.ok(metaCli.first_prompt.includes('CLI prompt alpha'));
      assert.ok(metaCli.workspaces_json.includes('/srv/cli-proj'));
      assert.equal(metaCli.approx_steps, 3);

      syncConversationSteps(db, 'shared-meta-r4', { ...envOpts, source: 'desktop' });
      const metaDesk = db.prepare('SELECT source_root, first_prompt, workspaces_json, approx_steps FROM sessions WHERE conversation_id = ?').get('shared-meta-r4');
      assert.equal(metaDesk.source_root, 'desktop');
      assert.ok(metaDesk.first_prompt.includes('Desktop prompt beta'));
      assert.equal(metaDesk.first_prompt.includes('CLI prompt alpha'), false);
      assert.ok(metaDesk.workspaces_json.includes('/srv/desk-proj'));
      assert.equal(metaDesk.workspaces_json.includes('/srv/cli-proj'), false);
      assert.equal(metaDesk.approx_steps, 1);

      syncConversationSteps(db, 'shared-meta-r4', { ...envOpts, source: 'cli' });
      const metaBack = db.prepare('SELECT source_root, first_prompt, approx_steps FROM sessions WHERE conversation_id = ?').get('shared-meta-r4');
      assert.equal(metaBack.source_root, 'cli');
      assert.ok(metaBack.first_prompt.includes('CLI prompt alpha'));
      assert.equal(metaBack.approx_steps, 3);
    } finally {
      closeDbQuietly(db);
    }

    // 3. Nearly-complete v2 DB missing sessions.size_bytes fails inspectSchemaState and rebuilds cleanly
    const dbMissingColPath = join(dataDir, 'index.sqlite');
    rmSync(dbMissingColPath, { force: true });
    const badColDb = new DatabaseSync(dbMissingColPath);
    try {
      badColDb.exec(`
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE sessions (
          conversation_id TEXT PRIMARY KEY, source_root TEXT NOT NULL, source_file TEXT NOT NULL,
          source_dev TEXT NOT NULL, source_ino TEXT NOT NULL, mtime_ns TEXT NOT NULL,
          started_at TEXT NOT NULL, updated_at TEXT NOT NULL,
          first_step INTEGER NOT NULL DEFAULT 0, first_epoch_ms INTEGER, approx_steps INTEGER NOT NULL DEFAULT 0,
          indexed_steps INTEGER NOT NULL DEFAULT 0, max_step INTEGER NOT NULL DEFAULT -1,
          indexed_offset INTEGER NOT NULL DEFAULT 0, prefix_sha256 TEXT NOT NULL DEFAULT '',
          first_prompt TEXT NOT NULL DEFAULT '', workspaces_json TEXT NOT NULL DEFAULT '[]',
          is_subagent INTEGER NOT NULL DEFAULT 0, last_accessed_ms INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE steps (
          id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, step_index INTEGER NOT NULL,
          source TEXT NOT NULL, type TEXT NOT NULL, created_at TEXT NOT NULL, raw_text TEXT NOT NULL,
          fts_text TEXT, preview_text TEXT NOT NULL, files_json TEXT NOT NULL,
          is_noise INTEGER NOT NULL DEFAULT 0, UNIQUE(conversation_id, step_index)
        );
        CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);
        CREATE TABLE step_embeddings (
          step_id INTEGER PRIMARY KEY, model TEXT NOT NULL, dims INTEGER NOT NULL, vec BLOB NOT NULL,
          FOREIGN KEY(step_id) REFERENCES steps(id) ON DELETE CASCADE
        );
        CREATE INDEX idx_steps_conv_noise_step ON steps(conversation_id, is_noise, step_index);
        CREATE INDEX idx_sessions_updated ON sessions(mtime_ns);
        INSERT INTO meta VALUES ('schema_version', '2');
      `);
      const stBad = inspectSchemaState(badColDb);
      assert.equal(stBad.schemaComplete, false);
      assert.equal(stBad.colsOk, false);
    } finally {
      badColDb.close();
    }
    const rebuiltOk = openIndexDb(envOpts);
    try {
      const stGood = inspectSchemaState(rebuiltOk.db);
      assert.equal(stGood.schemaComplete, true);
      assert.equal(stGood.colsOk, true);
      assert.equal(stGood.indexesOk, true);
    } finally {
      closeDbQuietly(rebuiltOk.db);
    }

    // 4. probeHeadTailMeta detects short reads and quarantineCorruptDb tolerates read-only old .corrupt-* backup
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

    const qDbPath = join(dataDir, 'q-resilient.sqlite');
    const oldBackup = `${qDbPath}.corrupt-100-1`;
    writeFileSync(oldBackup, 'old-readonly-backup', 'utf8');
    chmodSync(oldBackup, 0o444);
    t.after(() => { try { chmodSync(oldBackup, 0o600); } catch {} });
    writeFileSync(qDbPath, 'corrupt-active-db', 'utf8');
    const moved = quarantineCorruptDb(qDbPath);
    assert.equal(moved.length, 1);
    assert.equal(existsSync(qDbPath), false);
    assert.equal(existsSync(moved[0].to), true);
  });

  it('enforces R5 index/meta schema validation, explicit source="cli" shared-ID discovery, and timed-out bad-tail hash parity', (t) => {
    const { desktopRoot, cliRoot, dataDir, envOpts } = makeDualSandbox(t, 'agy-ctx-r5-cat-');

    // 1. Missing meta columns, missing UNIQUE(conversation_id, step_index), and decoy idx_steps_conv_noise_step fail inspectSchemaState and rebuild
    const dbPath = join(dataDir, 'index.sqlite');
    const validSql = `
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE sessions (
        conversation_id TEXT PRIMARY KEY, source_root TEXT NOT NULL, source_file TEXT NOT NULL,
        source_dev TEXT NOT NULL, source_ino TEXT NOT NULL, mtime_ns TEXT NOT NULL, size_bytes INTEGER NOT NULL,
        started_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        first_step INTEGER NOT NULL DEFAULT 0, first_epoch_ms INTEGER, approx_steps INTEGER NOT NULL DEFAULT 0,
        indexed_steps INTEGER NOT NULL DEFAULT 0, max_step INTEGER NOT NULL DEFAULT -1,
        indexed_offset INTEGER NOT NULL DEFAULT 0, prefix_sha256 TEXT NOT NULL DEFAULT '',
        first_prompt TEXT NOT NULL DEFAULT '', workspaces_json TEXT NOT NULL DEFAULT '[]',
        is_subagent INTEGER NOT NULL DEFAULT 0, last_accessed_ms INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE steps (
        id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, step_index INTEGER NOT NULL,
        source TEXT NOT NULL, type TEXT NOT NULL, created_at TEXT NOT NULL, raw_text TEXT NOT NULL,
        fts_text TEXT, preview_text TEXT NOT NULL, files_json TEXT NOT NULL,
        is_noise INTEGER NOT NULL DEFAULT 0, UNIQUE(conversation_id, step_index)
      );
      CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);
      CREATE TABLE step_embeddings (
        step_id INTEGER PRIMARY KEY, model TEXT NOT NULL, dims INTEGER NOT NULL, vec BLOB NOT NULL,
        FOREIGN KEY(step_id) REFERENCES steps(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_steps_conv_noise_step ON steps(conversation_id, is_noise, step_index);
      CREATE INDEX idx_sessions_updated ON sessions(mtime_ns);
      INSERT INTO meta VALUES ('schema_version', '2');
    `;
    const brokenVariants = [
      {
        sql: validSql
          .replace('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);', 'CREATE TABLE meta (k TEXT PRIMARY KEY);')
          .replace("INSERT INTO meta VALUES ('schema_version', '2');", "INSERT INTO meta VALUES ('x');"),
        expectColOk: false,
      },
      { sql: validSql.replace(', UNIQUE(conversation_id, step_index)', ''), expectIndexOk: false },
      {
        sql: validSql.replace(
          'CREATE INDEX idx_steps_conv_noise_step ON steps(conversation_id, is_noise, step_index);',
          'CREATE INDEX idx_steps_conv_noise_step ON steps(conversation_id);',
        ),
        expectIndexOk: false,
      },
      {
        sql: `${validSql.replace(', UNIQUE(conversation_id, step_index)', '')} CREATE UNIQUE INDEX idx_steps_partial_uniq ON steps(conversation_id, step_index) WHERE is_noise = 0;`,
        expectIndexOk: false,
      },
      {
        sql: validSql.replace(
          "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);",
          "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, tokenize='unicode61', content='', contentless_delete=1);",
        ),
        expectFtsOk: false,
      },
      {
        sql: validSql.replace('contentless_delete=1', 'contentless_delete=0'),
        expectFtsOk: false,
      },
      {
        sql: validSql.replace(
          "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);",
          "CREATE TABLE steps_fts (raw_text TEXT CHECK ('unicode61' != '' AND 'contentless_delete=1' != ''), cjk_bigrams TEXT);",
        ),
        expectFtsOk: false,
      },
      {
        sql: validSql,
        defensiveOffSql: 'DELETE FROM steps_fts_data WHERE id = 10;',
        expectFtsOk: false,
      },
      {
        sql: validSql,
        defensiveOffSql: 'DROP TABLE IF EXISTS steps_fts_idx;',
        expectFtsOk: false,
      },
    ];
    for (const v of brokenVariants) {
      rmSync(dbPath, { force: true });
      const badDb = new DatabaseSync(dbPath);
      let prepared = true;
      try {
        badDb.exec(v.sql);
        if (v.defensiveOffSql) {
          if (typeof badDb.enableDefensive === 'function') {
            badDb.enableDefensive(false);
            badDb.exec(v.defensiveOffSql);
          } else {
            prepared = false;
          }
        }
        if (prepared) {
          const st = inspectSchemaState(badDb);
          assert.equal(st.schemaComplete, false);
          if (v.expectColOk === false) assert.equal(st.colsOk, false);
          if (v.expectIndexOk === false) assert.equal(st.indexesOk, false);
          if (v.expectFtsOk === false) {
            assert.equal(st.ftsOk, false);
            assert.equal(st.readableStructure, false);
          }
        }
      } finally {
        badDb.close();
      }
      if (!prepared) continue;
      const rebuilt = openIndexDb(envOpts);
      try {
        const stOk = inspectSchemaState(rebuilt.db);
        assert.equal(stOk.schemaComplete, true);
        assert.equal(stOk.colsOk, true);
        assert.equal(stOk.indexesOk, true);
      } finally {
        closeDbQuietly(rebuilt.db);
      }
    }

    // 2. Explicit source='cli' catalog discovery returns shared-ID CLI transcript even when desktop row was previously cached
    writeTranscript(desktopRoot, 'shared-r5-scope', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>\nDesktop cached prompt\n</USER_REQUEST>' },
    ]);
    writeTranscript(cliRoot, 'shared-r5-scope', 'transcript.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T11:00:00Z', content: '<USER_REQUEST>\nCLI scoped prompt\n</USER_REQUEST>' },
    ]);
    const listAll1 = listSessions({ source: 'all' }, envOpts);
    assert.equal(listAll1.sessions.find(s => s.conversation_id === 'shared-r5-scope')?.source_root, 'desktop');

    const listCli = listSessions({ source: 'cli' }, envOpts);
    const cliHit = listCli.sessions.find(s => s.conversation_id === 'shared-r5-scope');
    assert.equal(cliHit?.source_root, 'cli');
    assert.ok(cliHit?.first_prompt.includes('CLI scoped prompt'));

    // source='all' recovers desktop precedence cleanly
    const listAll2 = listSessions({ source: 'all' }, envOpts);
    assert.equal(listAll2.sessions.find(s => s.conversation_id === 'shared-r5-scope')?.source_root, 'desktop');

    // 3. Trailing malformed lines with batchSize: 10 leave rec1 pending until deterministic injectable clock expires, committing valid boundary hash and resuming cleanly
    const rec0 = JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T12:00:00Z', content: 'Valid head before malformed tail' });
    const rec1 = JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T12:01:00Z', content: 'Pending record committed on timeout' });
    const rec2 = JSON.stringify({ step_index: 2, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T12:02:00Z', content: 'Appended after timeout' });
    const badLine = '{"step_index":99,"bad":\n';
    const cidBigBad = 'conv-r5-hash-invariant';
    const tpBigBad = writeTranscript(desktopRoot, cidBigBad, 'transcript_full.jsonl', `${rec0}\n`);
    const rec0Bytes = Buffer.byteLength(`${rec0}\n`, 'utf8');
    const rec1Bytes = Buffer.byteLength(`${rec1}\n`, 'utf8');

    const openedTimeout = openIndexDb(envOpts);
    try {
      const sInit = syncConversationSteps(openedTimeout.db, cidBigBad, envOpts);
      assert.equal(sInit.total_steps, 1);

      appendFileSync(tpBigBad, `${rec1}\n${badLine.repeat(10)}`, 'utf8');
      let nowCalls = 0;
      const resTimed = syncConversationSteps(openedTimeout.db, cidBigBad, {
        ...envOpts,
        batchSize: 10,
        deadlineAt: 100,
        now: () => {
          // 6 deadline checks occur in sync prelude/batch before malformed tail reads trigger timeout cleanly
          nowCalls += 1;
          return nowCalls <= 6 ? 0 : 101;
        },
      });
      assert.equal(resTimed.timed_out, true);
      const rowAfter = openedTimeout.db.prepare('SELECT indexed_offset, prefix_sha256 FROM sessions WHERE conversation_id = ?').get(cidBigBad);
      assert.equal(rowAfter.indexed_offset, rec0Bytes + rec1Bytes);
      assert.equal(
        rowAfter.prefix_sha256,
        createHash('sha256').update(readFileSync(tpBigBad).subarray(0, rowAfter.indexed_offset)).digest('hex'),
      );

      appendFileSync(tpBigBad, `${rec2}\n`, 'utf8');
      const resResume = syncConversationSteps(openedTimeout.db, cidBigBad, envOpts);
      assert.equal(resResume.rebuilt, false);
      assert.equal(resResume.total_steps, 3);
    } finally {
      closeDbQuietly(openedTimeout.db);
    }
  });

  it('openIndexDbReadOnly rejects brain-overlapping dataDir and symlinked dataDir/db/wal/shm before opening SQLite', (t) => {
    const { root, desktopRoot, dataDir } = makeDualSandbox(t, 'agy-ctx-r12-ro-');
    writeTranscript(desktopRoot, 'r12-ro-seed', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Seed WAL db' },
    ]);
    const seeded = openIndexDb({ brainDir: desktopRoot, dataDir });
    try {
      syncConversationSteps(seeded.db, 'r12-ro-seed', { brainDir: desktopRoot, dataDir });
    } finally {
      closeDbQuietly(seeded.db);
    }

    const overlapDir = join(desktopRoot, 'overlap-data');
    mkdirSync(overlapDir, { recursive: true });
    const overlapDb = join(overlapDir, 'index.sqlite');
    copyFileSync(seeded.db_path, overlapDb);
    assert.throws(
      () => openIndexDbReadOnly({ brainDir: desktopRoot, dataDir: overlapDir }),
      (err) => err?.code === 'CACHE_BRAIN_OVERLAP',
    );
    assert.equal(existsSync(`${overlapDb}-shm`), false);

    const symRoot = join(root, 'r12-symlinks');
    mkdirSync(symRoot, { recursive: true });
    const targetDb = join(symRoot, 'target.sqlite');
    const dummySidecar = join(symRoot, 'dummy.sidecar');
    copyFileSync(seeded.db_path, targetDb);
    writeFileSync(dummySidecar, '', 'utf8');

    const symDataDir = join(symRoot, 'sym-data-dir');
    if (trySymlink(dataDir, symDataDir, 'dir')) {
      assert.throws(
        () => openIndexDbReadOnly({ brainDir: desktopRoot, dataDir: symDataDir }),
        (err) => err?.code === 'SYMLINK_NOT_ALLOWED',
      );
    }

    const caseDb = join(symRoot, 'case-db');
    mkdirSync(caseDb, { recursive: true });
    if (trySymlink(targetDb, join(caseDb, 'index.sqlite'), 'file')) {
      assert.throws(
        () => openIndexDbReadOnly({ brainDir: desktopRoot, dataDir: caseDb }),
        (err) => err?.code === 'SYMLINK_NOT_ALLOWED',
      );
    }

    for (const suffix of ['-wal', '-shm']) {
      const caseSidecar = join(symRoot, `case${suffix}`);
      mkdirSync(caseSidecar, { recursive: true });
      copyFileSync(targetDb, join(caseSidecar, 'index.sqlite'));
      if (trySymlink(dummySidecar, join(caseSidecar, `index.sqlite${suffix}`), 'file')) {
        assert.throws(
          () => openIndexDbReadOnly({ brainDir: desktopRoot, dataDir: caseSidecar }),
          (err) => err?.code === 'SYMLINK_NOT_ALLOWED',
        );
      }
    }

    const caseOrphanWal = join(symRoot, 'case-orphan-wal');
    mkdirSync(caseOrphanWal, { recursive: true });
    if (trySymlink(dummySidecar, join(caseOrphanWal, 'index.sqlite-wal'), 'file')) {
      assert.throws(
        () => openIndexDbReadOnly({ brainDir: desktopRoot, dataDir: caseOrphanWal }),
        (err) => err?.code === 'SYMLINK_NOT_ALLOWED',
      );
    }
  });

  it('rejects missing max_step and multi-hop backward epoch violations in heuristic lookupForkParentFromCatalog', (t) => {
    const { desktopRoot, envOpts, brainRoots } = makeDualSandbox(t, 'agy-ctx-r8-hops-');
    const row = (step, at, ws) => ({
      step_index: step, source: ws ? 'USER' : 'MODEL', type: ws ? 'USER_INPUT' : 'PLANNER_RESPONSE',
      created_at: at, ...(ws ? { metadata: { workspace: ws } } : {}), content: `step ${step}`,
    });
    const childEpoch = Date.parse('2026-12-01T10:05:05Z');
    writeTranscript(desktopRoot, 'child-hops', 'transcript_full.jsonl', [row(50, '2026-12-01T10:05:05Z', '/work/repo-a')]);
    // Same workspace but never reaches boundary step 49
    writeTranscript(desktopRoot, 'p-missing-max', 'transcript_full.jsonl', [row(0, '2026-12-01T10:00:00Z', '/work/repo-a'), row(30, '2026-12-01T10:03:00Z')]);

    const lookup = (childWorkspaces) => {
      const { db } = openIndexDb(envOpts);
      try {
        refreshSessionCatalog(db, envOpts);
        return lookupForkParentFromCatalog(db, 'child-hops', 50, childEpoch, brainRoots, { childWorkspaces });
      } finally { closeDbQuietly(db); }
    };
    assert.equal(lookup(['/work/repo-a']), null);

    // Parent starts at step 20; hop 2 (needPrev = 19) must pick gp-good and reject gp-future whose first epoch is after the parent started (+5000 ms tolerance exceeded)
    writeTranscript(desktopRoot, 'p-mid', 'transcript_full.jsonl', [row(20, '2026-12-01T10:01:00Z', '/work/repo-a'), row(49, '2026-12-01T10:05:00Z')]);
    writeTranscript(desktopRoot, 'gp-future', 'transcript_full.jsonl', [row(0, '2026-12-01T10:20:00Z', '/work/repo-a'), row(19, '2026-12-01T10:21:00Z')]);
    writeTranscript(desktopRoot, 'gp-good', 'transcript_full.jsonl', [row(0, '2026-12-01T09:50:00Z', '/work/repo-a'), row(19, '2026-12-01T10:00:30Z')]);

    const chain = lookup(['/work/repo-a']);
    assert.deepEqual(chain?.map((a) => a.cid), ['gp-good', 'p-mid']);
    assert.deepEqual(chain.map((a) => [a.min_step, a.max_step]), [[0, 19], [20, 49]]);
    assert.equal(chain.some((a) => a.cid === 'p-missing-max' || a.cid === 'gp-future'), false);
  });

  it('incremental syncConversationSteps promotes previously promptless SYSTEM_MESSAGE subagent when USER_INPUT appends', (t) => {
    const { desktopRoot, envOpts } = makeDualSandbox(t, 'agy-ctx-r13-promote-');
    const cid = 'promote-subagent-to-user';
    const filePath = writeTranscript(desktopRoot, cid, 'transcript_full.jsonl', [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '2026-12-01T10:00:00Z', content: 'Worker boot' },
    ]);

    const { db: seedDb } = openIndexDb(envOpts);
    try {
      const seedSync = syncConversationSteps(seedDb, cid, envOpts);
      assert.equal(seedSync.total_steps, 1);
      assert.equal(seedDb.prepare('SELECT is_subagent, first_prompt FROM sessions WHERE conversation_id = ?').get(cid)?.is_subagent, 1);
    } finally {
      closeDbQuietly(seedDb);
    }

    const firstList = listSessions({}, envOpts);
    assert.equal(firstList.sessions.some((s) => s.conversation_id === cid), false);
    assert.equal(listSessions({ include_subagents: true }, envOpts).sessions.some((s) => s.conversation_id === cid), true);

    appendFileSync(
      filePath,
      `${JSON.stringify({ step_index: 1, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:05:00Z', metadata: { workspace: '/work/promoted-app' }, content: '<USER_REQUEST>\nPromote subagent session\n</USER_REQUEST>' })}\n`,
      'utf8',
    );
    const { db } = openIndexDb(envOpts);
    try {
      const syncRes = syncConversationSteps(db, cid, envOpts);
      assert.equal(syncRes.rebuilt, false);
      assert.equal(syncRes.added_steps, 1);
      const row = db.prepare('SELECT is_subagent, first_prompt, workspaces_json FROM sessions WHERE conversation_id = ?').get(cid);
      assert.equal(row.is_subagent, 0);
      assert.ok(row.first_prompt.includes('Promote subagent session'));
      assert.ok(JSON.parse(row.workspaces_json).includes('/work/promoted-app'));
    } finally {
      closeDbQuietly(db);
    }

    const secondList = listSessions({}, envOpts);
    const promoted = secondList.sessions.find((s) => s.conversation_id === cid);
    assert.ok(promoted);
    assert.equal(promoted.is_subagent, undefined);
    assert.ok(promoted.first_prompt.includes('Promote subagent session'));
    assert.ok(promoted.workspaces.includes('/work/promoted-app'));
  });

  it('preserves middle-batch workspaces across multi-batch rebuild and updated_at across trailing blank lines', (t) => {
    const { desktopRoot, envOpts } = makeDualSandbox(t, 'agy-ctx-r14-batch-');
    const midCid = 'multi-batch-mid-ws';
    const midPath = writeTranscript(desktopRoot, midCid, 'transcript_full.jsonl', [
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
    const blankPath = writeTranscript(desktopRoot, blankCid, 'transcript_full.jsonl', [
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
    const beforeSyncListed = listSessions({}, envOpts).sessions.find((s) => s.conversation_id === blankCid);
    assert.equal(beforeSyncListed?.updated_at, '2026-12-01T10:05:00Z');
    const { db: db3 } = openIndexDb(envOpts);
    try {
      syncConversationSteps(db3, blankCid, { ...envOpts, batchSize: 1 });
      const row = db3.prepare('SELECT updated_at, is_subagent FROM sessions WHERE conversation_id = ?').get(blankCid);
      assert.equal(row.is_subagent, 0);
      assert.equal(row.updated_at, '2026-12-01T10:05:00Z');
    } finally {
      closeDbQuietly(db3);
    }
    const afterSyncListed = listSessions({}, envOpts).sessions.find((s) => s.conversation_id === blankCid);
    assert.equal(afterSyncListed?.updated_at, '2026-12-01T10:05:00Z');

    // Claude R17 P1-1 + GPT R17 P2-1: >16KB final line must never regress updated_at or approx_steps to head values
    const longTailCid = 'long-tail-no-head-regress';
    const longTailPath = writeTranscript(desktopRoot, longTailCid, 'transcript_full.jsonl', [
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
    try {
      syncConversationSteps(dbLong, longTailCid, envOpts);
    } finally {
      closeDbQuietly(dbLong);
    }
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

    // R18: 66 KiB head + 20 KiB tail line must stay visible with exact approx_steps=2
    const tail20kCid = 'tail-66k-head-20k-tail';
    const tail20kPath = writeTranscript(desktopRoot, tail20kCid, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: `Head ${'H'.repeat(66 * 1024)}` },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:30:00Z', content: `Tail ${'T'.repeat(20 * 1024)}` },
    ]);
    const tTail20k = Math.floor(Date.parse('2026-12-01T10:35:00Z') / 1000);
    utimesSync(tail20kPath, tTail20k, tTail20k);
    const tail20kListed = listSessions({}, envOpts).sessions.find((s) => s.conversation_id === tail20kCid);
    assert.ok(tail20kListed);
    assert.equal(tail20kListed.approx_steps, 2);
    assert.equal(tail20kListed.updated_at, '2026-12-01T10:30:00Z');

    // R18: >16 KiB trailing blank overflow beyond 64 KiB head must still read real last record
    const blankOverflowCid = 'tail-blank-overflow-gt16k';
    const blankOverflowPath = writeTranscript(desktopRoot, blankOverflowCid, 'transcript_full.jsonl', [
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

    // R19: >1 MiB transcript tail scan must not pass chunkStart as parseJsonlBuffer buffer index and skips metadata-less EOF object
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
    const bigTailPath = writeTranscript(desktopRoot, bigTailCid, 'transcript_full.jsonl', bigSteps);
    const tFutureBig = Math.floor(Date.parse('2026-12-08T00:00:00Z') / 1000);
    utimesSync(bigTailPath, tFutureBig, tFutureBig);
    const bigTailListed = listSessions({}, envOpts).sessions.find((s) => s.conversation_id === bigTailCid);
    assert.ok(bigTailListed);
    assert.equal(bigTailListed.approx_steps, 901);
    assert.equal(bigTailListed.updated_at, '2026-12-03T15:00:00Z');
  });

  it('enforces R25 hardlink rejection, same-size mtime-preserving rewrite detection, grow-rewrite catalog reset, and listSessions deadline budget', (t) => {
    const { desktopRoot, dataDir, envOpts } = makeDualSandbox(t, 'agy-ctx-r25-cat-');

    // 1. Hardlink rejection across openIndexDb, openIndexDbReadOnly, and quarantineCorruptDb
    const brainDecoyDir = join(desktopRoot, 'hl-decoy', '.system_generated', 'logs');
    mkdirSync(brainDecoyDir, { recursive: true });
    const brainDecoyPath = join(brainDecoyDir, 'transcript.jsonl');
    writeFileSync(brainDecoyPath, 'BRAIN_IMMUTABLE_PAYLOAD\n', 'utf8');
    chmodSync(brainDecoyPath, 0o644);
    const beforeBrainMode = statSync(brainDecoyPath).mode & 0o777;

    const hlDataDir = join(dataDir, '..', 'plugin_data_hl');
    mkdirSync(hlDataDir, { recursive: true });
    const hlDbPath = join(hlDataDir, 'index.sqlite');
    linkSync(brainDecoyPath, hlDbPath);
    assert.throws(() => openIndexDb({ brainRoots: [{ kind: 'desktop', dir: desktopRoot }], dataDir: hlDataDir }), err => err?.code === 'HARDLINK_NOT_ALLOWED');
    assert.throws(() => openIndexDbReadOnly({ brainRoots: [{ kind: 'desktop', dir: desktopRoot }], dataDir: hlDataDir }), err => err?.code === 'HARDLINK_NOT_ALLOWED');
    assert.throws(() => quarantineCorruptDb(hlDbPath), err => err?.code === 'HARDLINK_NOT_ALLOWED');
    assert.equal(readFileSync(brainDecoyPath, 'utf8'), 'BRAIN_IMMUTABLE_PAYLOAD\n');
    assert.equal(statSync(brainDecoyPath).mode & 0o777, beforeBrainMode);

    // 2. Same-size in-place rewrite with preserved mtime triggers hash-verified rebuild
    const sameMtimeCid = 'r25-same-size-mtime';
    const fixedSec = 1_764_700_000;
    const sameMtimePath = writeTranscript(desktopRoot, sameMtimeCid, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'SAME_MTIME_OLD_ALPHA' },
    ], fixedSec);
    const { db } = openIndexDb(envOpts);
    try {
      const seedSync = syncConversationSteps(db, sameMtimeCid, envOpts);
      assert.equal(seedSync.total_steps, 1);
      const stBefore = statSync(sameMtimePath);

      writeTranscript(desktopRoot, sameMtimeCid, 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'SAME_MTIME_NEW_OMEGA' },
      ], fixedSec);
      utimesSync(sameMtimePath, stBefore.atime, stBefore.mtime);
      assert.equal(statSync(sameMtimePath).size, stBefore.size);

      const resync = syncConversationSteps(db, sameMtimeCid, envOpts);
      assert.equal(resync.rebuilt, true);
      assert.equal(resync.did_write, true);
      const rowText = db.prepare('SELECT raw_text FROM steps WHERE conversation_id = ? AND step_index = 0').get(sameMtimeCid)?.raw_text;
      assert.equal(rowText, 'SAME_MTIME_NEW_OMEGA');

      // 3. Same-inode rewrite+grow updates first_prompt and resets old workspaces during refreshSessionCatalog
      const rwCid = 'r25-grow-rewrite-cat';
      const rwPath = writeTranscript(desktopRoot, rwCid, 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T08:00:00Z', content: '<USER_REQUEST>\nOld prompt alpha /opt/old-work/stale-repo\n</USER_REQUEST>' },
      ], fixedSec + 10);
      syncConversationSteps(db, rwCid, envOpts);
      writeFileSync(rwPath, [
        JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-02T08:00:00Z', content: `<USER_REQUEST>\nFresh prompt beta /opt/new-work/fresh-repo ${'Z'.repeat(160)}\n</USER_REQUEST>` }),
      ].join('\n') + '\n', 'utf8');
      refreshSessionCatalog(db, envOpts);
      const sessRow = db.prepare('SELECT first_prompt, workspaces_json, indexed_steps FROM sessions WHERE conversation_id = ?').get(rwCid);
      assert.equal(sessRow.indexed_steps, 0);
      assert.ok(sessRow.first_prompt.includes('Fresh prompt beta'));
      assert.equal(sessRow.first_prompt.includes('Old prompt alpha'), false);
      assert.equal(sessRow.workspaces_json.includes('stale-repo'), false);
    } finally {
      closeDbQuietly(db);
    }

    // 4. listSessions honors deadlineAt budget and reports partial: true
    const timedSessions = listSessions({}, { ...envOpts, deadlineAt: 0 });
    assert.equal(timedSessions.ok, true);
    assert.equal(timedSessions.partial, true);
  });

  it('enforces R26 sidecar/lock hardlinks, catalog-first mtime-preserving rewrite reset, and oversized record skip', async (t) => {
    const { desktopRoot, dataDir, envOpts } = makeDualSandbox(t, 'agy-ctx-r26-');

    // 1. Hardlinks on -wal, -shm, -journal, and .quarantine.lock are rejected
    const brainKeepDir = join(desktopRoot, 'hl-sidecar-brain', '.system_generated', 'logs');
    mkdirSync(brainKeepDir, { recursive: true });
    const brainKeep = join(brainKeepDir, 'transcript.jsonl');
    writeFileSync(brainKeep, 'BRAIN_SIDECAR_KEEP\n', 'utf8');

    for (const suffix of ['-wal', '-shm', '-journal']) {
      const sd = join(dataDir, '..', `hl-side-${suffix.slice(1)}`);
      mkdirSync(sd, { recursive: true });
      const dbP = join(sd, 'index.sqlite');
      const seeded = openIndexDb({ brainRoots: [{ kind: 'desktop', dir: desktopRoot }], dataDir: sd });
      closeDbQuietly(seeded.db);
      const sidePath = `${dbP}${suffix}`;
      if (existsSync(sidePath)) unlinkSync(sidePath);
      linkSync(brainKeep, sidePath);
      assert.throws(() => openIndexDb({ brainRoots: [{ kind: 'desktop', dir: desktopRoot }], dataDir: sd }), err => err?.code === 'HARDLINK_NOT_ALLOWED');
    }

    const lockDir = join(dataDir, '..', 'hl-lock-dir');
    mkdirSync(lockDir, { recursive: true });
    const lockDb = join(lockDir, 'index.sqlite');
    writeFileSync(lockDb, 'corrupt', 'utf8');
    linkSync(brainKeep, `${lockDb}.quarantine.lock`);
    assert.throws(() => recoverCorruptDbSafely(lockDb, () => {}), err => err?.code === 'HARDLINK_NOT_ALLOWED');
    assert.equal(readFileSync(brainKeep, 'utf8'), 'BRAIN_SIDECAR_KEEP\n');

    // 2. Catalog-first & wildcard same-size preserved-mtime rewrite refreshes without prior sync
    const fixedSec = 1_764_800_000;
    const catCid = 'r26-cat-same-size-mtime';
    const catPath = writeTranscript(desktopRoot, catCid, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T08:00:00Z', content: '<USER_REQUEST>\nCatAlphaPrompt /opt/r26-old-ws/projA/app.mjs\n</USER_REQUEST>' },
    ], fixedSec);
    assert.ok(listSessions({}, envOpts).sessions.find(s => s.conversation_id === catCid));
    const stCat = statSync(catPath);
    writeTranscript(desktopRoot, catCid, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T08:00:00Z', content: '<USER_REQUEST>\nCatOmegaPrompt /opt/r26-new-ws/projA/app.mjs\n</USER_REQUEST>' },
    ], fixedSec);
    utimesSync(catPath, stCat.atime, stCat.mtime);
    assert.equal(statSync(catPath).size, stCat.size);

    const refreshedCat = listSessions({}, envOpts).sessions.find(s => s.conversation_id === catCid);
    assert.ok(refreshedCat.first_prompt.includes('CatOmegaPrompt'));
    assert.equal(refreshedCat.workspaces.some(w => w.includes('r26-new-ws')), true);
    assert.equal(refreshedCat.workspaces.some(w => w.includes('r26-old-ws')), false);

    const { searchTranscripts } = await import('../src/search/fts.mjs');
    const oldWsSearch = await searchTranscripts({ conversation_id: '*', workspace: 'r26-old-ws', query: 'CatOmegaPrompt' }, envOpts);
    assert.equal(oldWsSearch.hits.length, 0);
    const newWsSearch = await searchTranscripts({ conversation_id: '*', workspace: 'r26-new-ws', query: 'CatOmegaPrompt' }, envOpts);
    assert.equal(newWsSearch.hits.length, 1);

    // 3. Oversized JSONL record (> maxRecordBytes) skipped in O(1) memory with partial=true & intact hash
    const ovCid = 'r26-oversized-record';
    writeTranscript(desktopRoot, ovCid, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T09:00:00Z', content: 'Normal step zero' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T09:01:00Z', content: `HUGE_SKIP_RECORD ${'X'.repeat(900)}` },
      { step_index: 2, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T09:02:00Z', content: 'Normal step two' },
    ], fixedSec + 5);
    const { db } = openIndexDb(envOpts);
    try {
      const ovRes = syncConversationSteps(db, ovCid, { ...envOpts, maxRecordBytes: 512 });
      assert.equal(ovRes.ok, true);
      assert.equal(ovRes.partial, true);
      assert.ok(ovRes.skipped_lines >= 1);
      assert.equal(ovRes.total_steps, 2);
      const keptSteps = db.prepare('SELECT step_index FROM steps WHERE conversation_id = ? ORDER BY step_index ASC').all(ovCid).map(r => r.step_index);
      assert.deepEqual(keptSteps, [0, 2]);
      const warmupRes = syncConversationSteps(db, ovCid, { ...envOpts, maxRecordBytes: 512 });
      assert.equal(warmupRes.ok, true);
      assert.equal(warmupRes.rebuilt, false);
      assert.equal(warmupRes.did_write, false);
    } finally {
      closeDbQuietly(db);
    }
  });

  it('survives >MAX_SAFE_INTEGER last_insert_rowid and skips tombstones on brand-new step inserts', (t) => {
    const { desktopRoot, dataDir, envOpts } = makeDualSandbox(t, 'agy-ctx-bigint-fts-');
    const cidA = 'bigint-fts-alpha';
    const cidB = 'bigint-fts-beta';
    writeTranscript(desktopRoot, cidA, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'OldAlphaToken before overwrite' },
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:01:00Z', content: 'FreshAlphaToken after overwrite' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:02:00Z', content: 'SecondBrandNewStep content' },
    ]);

    const { db, db_path } = openIndexDb(envOpts);
    try {
      db.exec('CREATE TEMP TABLE _high_rowid_probe (id INTEGER PRIMARY KEY)');
      const bump = db.prepare('INSERT INTO _high_rowid_probe(id) VALUES (?)');
      bump.setReadBigInts(true);
      bump.run(9_011_047_545_438_208n);

      const syncRes = syncConversationSteps(db, cidA, envOpts);
      assert.equal(syncRes.ok, true);
      assert.equal(syncRes.total_steps, 2);

      const oldHits = db.prepare("SELECT rowid FROM steps_fts WHERE steps_fts MATCH 'OldAlphaToken'").all();
      const newHits = db.prepare("SELECT rowid FROM steps_fts WHERE steps_fts MATCH 'FreshAlphaToken'").all();
      assert.equal(oldHits.length, 0);
      assert.equal(newHits.length, 1);

      bump.run(9_011_047_545_438_209n);
      writeTranscript(desktopRoot, cidB, 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T11:00:00Z', content: 'BetaCatalogEntry content' },
      ]);
      const cat = refreshSessionCatalog(db, envOpts);
      assert.equal(cat.added >= 1, true);
      touchSessionAccess(db, [cidA, cidB]);
      bump.run(9_011_047_545_438_210n);
      syncConversationSteps(db, cidB, envOpts);
      bump.run(9_011_047_545_438_211n);
      const pruned = pruneIndexedStepsIfNeeded(db, db_path, { ...envOpts, maxCacheBytes: 1, targetBytes: 1, protectedIds: [cidB] });
      assert.equal(pruned.pruned_sessions, 1);
    } finally {
      closeDbQuietly(db);
    }
  });
});

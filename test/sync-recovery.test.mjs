import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import {
  isGenuineCorruptionError,
  isSqliteBusyOrLocked,
  quarantineCorruptDb,
  recoverCorruptDbSafely,
} from '../src/core/sqlite.mjs';
import { refreshSessionCatalog } from '../src/index/catalog.mjs';
import {
  SCHEMA_VERSION,
  closeDbQuietly,
  inspectSchemaState,
  openIndexDb,
  openIndexDbReadOnly,
} from '../src/index/db.mjs';
import { syncConversationSteps } from '../src/index/sync.mjs';
import { createVerifyOpenFn } from './helpers/index-fixtures.mjs';
import { makeDualSandbox, trySymlink, writeTranscriptFile } from './helpers/sandbox.mjs';

describe('index.sqlite corrupt quarantine, schema migration & read-only symlink guards', () => {
  it('recovers automatically from corrupt index.sqlite without touching source transcript files', (t) => {
    const { desktopRoot, envOpts } = makeDualSandbox(t, 'agy-ctx-corrupt-');
    const tpath = writeTranscriptFile(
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

    writeFileSync(dbPath, 'not a valid sqlite database payload!!!', 'utf8');

    const recovered = openIndexDb(envOpts);
    try {
      assert.equal(existsSync(recovered.db_path), true);
      assert.equal(refreshSessionCatalog(recovered.db, envOpts).added, 1);
    } finally {
      closeDbQuietly(recovered.db);
    }

    assert.equal(readFileSync(tpath, 'utf8'), beforeSource);
    assert.equal(statSync(tpath).mtimeMs, beforeMtime);
  });

  it('distinguishes extended SQLite busy vs corrupt codes, rebuilds v1->v2 with CASCADE, and guards unsupported schema tags', (t) => {
    assert.equal(isSqliteBusyOrLocked({ errcode: 5 }), true);
    assert.equal(isSqliteBusyOrLocked({ errcode: 517 }), true);
    assert.equal(isSqliteBusyOrLocked({ errcode: 262 }), true);
    assert.equal(isGenuineCorruptionError({ errcode: 517 }), false);
    assert.equal(isGenuineCorruptionError({ errcode: 262 }), false);
    assert.equal(isGenuineCorruptionError({ errcode: 11 }), true);
    assert.equal(isGenuineCorruptionError({ errcode: 267 }), true);
    assert.equal(isGenuineCorruptionError({ errcode: 26 }), true);

    const { dataDir, envOpts } = makeDualSandbox(t, 'agy-ctx-gate1-cat-');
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
      assert.throws(() => openIndexDb(envOpts), err => err && err.code === 'UNSUPPORTED_SCHEMA_VERSION');
      const checkPreserved = new DatabaseSync(dbPath, { readOnly: true });
      try {
        assert.equal(checkPreserved.prepare("SELECT value FROM meta WHERE key = 'marker'").get().value, 'keep-me');
      } finally {
        checkPreserved.close();
      }
      rmSync(dbPath, { force: true });
    }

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
  });

  it('enforces serialized corrupt DB recovery: reuse, max-1 .corrupt-*, live-PID lock non-theft, dead-PID .reap, and read-only backup', (t) => {
    const { dataDir } = makeDualSandbox(t, 'agy-ctx-rec-');
    const verifyOpenFn = createVerifyOpenFn();

    const recDbPath = join(dataDir, 'gate2-recover.sqlite');
    writeFileSync(recDbPath, 'not-a-sqlite-db-1', 'utf8');
    recoverCorruptDbSafely(recDbPath, verifyOpenFn).close();
    assert.equal(existsSync(`${recDbPath}.quarantine.lock`), false);
    const corruptBackups1 = readdirSync(dataDir).filter(f => f.startsWith('gate2-recover.sqlite.corrupt-'));
    assert.equal(corruptBackups1.length, 1);

    recoverCorruptDbSafely(recDbPath, verifyOpenFn).close();
    assert.deepEqual(readdirSync(dataDir).filter(f => f.startsWith('gate2-recover.sqlite.corrupt-')), corruptBackups1);

    writeFileSync(recDbPath, 'not-a-sqlite-db-2', 'utf8');
    recoverCorruptDbSafely(recDbPath, verifyOpenFn).close();
    assert.equal(readdirSync(dataDir).filter(f => f.startsWith('gate2-recover.sqlite.corrupt-')).length, 1);

    const lockDbPath = join(dataDir, 'r3-lock.sqlite');
    const lockPath = `${lockDbPath}.quarantine.lock`;
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'live-owner' }), 'utf8');
    const oldSec = Math.floor(Date.now() / 1000) - 3600;
    utimesSync(lockPath, oldSec, oldSec);
    assert.throws(
      () => recoverCorruptDbSafely(lockDbPath, verifyOpenFn, { lockTimeoutMs: 40 }),
      err => err && err.code === 'DB_QUARANTINE_LOCK_TIMEOUT',
    );
    assert.equal(existsSync(lockPath), true);
    rmSync(lockPath, { force: true });

    const childRes = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
    assert.equal(childRes.status, 0);
    const deadPid = Number(childRes.stdout.trim());
    assert.ok(Number.isInteger(deadPid) && deadPid > 0);
    writeFileSync(lockPath, JSON.stringify({ pid: deadPid, token: 'dead-owner' }), 'utf8');
    recoverCorruptDbSafely(lockDbPath, verifyOpenFn).close();
    assert.equal(existsSync(lockPath), false);
    assert.equal(existsSync(`${lockPath}.reap`), false);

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

  it('enforces missing sessions.size_bytes inspectSchemaState rebuild and openIndexDbReadOnly overlap/symlink rejection', (t) => {
    const { root, desktopRoot, dataDir, envOpts } = makeDualSandbox(t, 'agy-ctx-r12-ro-');

    const dbMissingColPath = join(dataDir, 'index.sqlite');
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

    writeTranscriptFile(desktopRoot, 'r12-ro-seed', 'transcript_full.jsonl', [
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
    assert.throws(() => openIndexDbReadOnly({ brainDir: desktopRoot, dataDir: overlapDir }), (err) => err?.code === 'CACHE_BRAIN_OVERLAP');
    assert.equal(existsSync(`${overlapDb}-shm`), false);

    const symRoot = join(root, 'r12-symlinks');
    mkdirSync(symRoot, { recursive: true });
    const targetDb = join(symRoot, 'target.sqlite');
    const dummySidecar = join(symRoot, 'dummy.sidecar');
    copyFileSync(seeded.db_path, targetDb);
    writeFileSync(dummySidecar, '', 'utf8');

    const symDataDir = join(symRoot, 'sym-data-dir');
    if (trySymlink(dataDir, symDataDir, 'dir')) {
      assert.throws(() => openIndexDbReadOnly({ brainDir: desktopRoot, dataDir: symDataDir }), (err) => err?.code === 'SYMLINK_NOT_ALLOWED');
    }

    const caseDb = join(symRoot, 'case-db');
    mkdirSync(caseDb, { recursive: true });
    if (trySymlink(targetDb, join(caseDb, 'index.sqlite'), 'file')) {
      assert.throws(() => openIndexDbReadOnly({ brainDir: desktopRoot, dataDir: caseDb }), (err) => err?.code === 'SYMLINK_NOT_ALLOWED');
    }

    for (const suffix of ['-wal', '-shm']) {
      const caseSidecar = join(symRoot, `case${suffix}`);
      mkdirSync(caseSidecar, { recursive: true });
      copyFileSync(targetDb, join(caseSidecar, 'index.sqlite'));
      if (trySymlink(dummySidecar, join(caseSidecar, `index.sqlite${suffix}`), 'file')) {
        assert.throws(() => openIndexDbReadOnly({ brainDir: desktopRoot, dataDir: caseSidecar }), (err) => err?.code === 'SYMLINK_NOT_ALLOWED');
      }
    }

    const caseOrphanWal = join(symRoot, 'case-orphan-wal');
    mkdirSync(caseOrphanWal, { recursive: true });
    if (trySymlink(dummySidecar, join(caseOrphanWal, 'index.sqlite-wal'), 'file')) {
      assert.throws(() => openIndexDbReadOnly({ brainDir: desktopRoot, dataDir: caseOrphanWal }), (err) => err?.code === 'SYMLINK_NOT_ALLOWED');
    }
  });
});

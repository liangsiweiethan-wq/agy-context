import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { closeDbQuietly, openIndexDb } from '../src/index/db.mjs';
import { syncConversationSteps } from '../src/index/sync.mjs';
import { runDoctor } from '../src/mcp/server.mjs';
import { makeTempDir, trySymlink, writeTranscript } from './helpers/sandbox.mjs';

describe('MCP runDoctor symlink, brain overlap, guard DB & spoof safety', () => {
  it('runDoctor rejects brain-overlapping dataDir and symlinked dataDir/db/wal/shm before opening SQLite', (t) => {
    const root = makeTempDir(t, 'agy-ctx-r12-doc-');
    const brainDir = join(root, 'brain');
    const seedDataDir = join(root, 'seed-data');
    mkdirSync(brainDir, { recursive: true });
    writeTranscript(brainDir, 'r12-doc-seed', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Doctor seed' },
    ]);
    const seeded = openIndexDb({ brainDir, dataDir: seedDataDir });
    try {
      syncConversationSteps(seeded.db, 'r12-doc-seed', { brainDir, dataDir: seedDataDir });
    } finally {
      closeDbQuietly(seeded.db);
    }

    const overlapDir = join(brainDir, 'overlap-data');
    mkdirSync(overlapDir, { recursive: true });
    const overlapDb = join(overlapDir, 'index.sqlite');
    copyFileSync(seeded.db_path, overlapDb);
    const docOverlap = runDoctor({ brainDir, dataDir: overlapDir, env: {} });
    assert.equal(docOverlap.ok, false);
    assert.equal(docOverlap.outside_brain_dirs, false);
    assert.equal(docOverlap.databases.index_sqlite.schema_version, null);
    assert.equal(docOverlap.databases.index_sqlite.schema_ok, false);
    assert.equal(docOverlap.databases.index_sqlite.schema_error, 'CACHE_BRAIN_OVERLAP');
    assert.equal(existsSync(`${overlapDb}-shm`), false);

    const symRoot = join(root, 'symlinks');
    mkdirSync(symRoot, { recursive: true });
    const targetDb = join(symRoot, 'target.sqlite');
    const dummySidecar = join(symRoot, 'dummy.sidecar');
    copyFileSync(seeded.db_path, targetDb);
    writeFileSync(dummySidecar, '', 'utf8');

    const symDataDir = join(symRoot, 'sym-data-dir');
    if (trySymlink(seedDataDir, symDataDir, 'dir')) {
      const docSymDir = runDoctor({ brainDir, dataDir: symDataDir, env: {} });
      assert.equal(docSymDir.ok, false);
      assert.equal(docSymDir.databases.index_sqlite.schema_ok, false);
      assert.equal(docSymDir.databases.index_sqlite.schema_error, 'SYMLINK_NOT_ALLOWED');
    }

    const caseDb = join(symRoot, 'case-db');
    mkdirSync(caseDb, { recursive: true });
    if (trySymlink(targetDb, join(caseDb, 'index.sqlite'), 'file')) {
      const docSymDb = runDoctor({ brainDir, dataDir: caseDb, env: {} });
      assert.equal(docSymDb.ok, false);
      assert.equal(docSymDb.databases.index_sqlite.schema_ok, false);
      assert.equal(docSymDb.databases.index_sqlite.schema_error, 'SYMLINK_NOT_ALLOWED');
    }

    for (const suffix of ['-wal', '-shm']) {
      const caseSidecar = join(symRoot, `case${suffix}`);
      mkdirSync(caseSidecar, { recursive: true });
      copyFileSync(targetDb, join(caseSidecar, 'index.sqlite'));
      if (trySymlink(dummySidecar, join(caseSidecar, `index.sqlite${suffix}`), 'file')) {
        const docSidecar = runDoctor({ brainDir, dataDir: caseSidecar, env: {} });
        assert.equal(docSidecar.ok, false);
        assert.equal(docSidecar.databases.index_sqlite.schema_ok, false);
        assert.equal(docSidecar.databases.index_sqlite.schema_error, 'SYMLINK_NOT_ALLOWED');
      }
    }

    const caseOrphanWal = join(symRoot, 'case-orphan-wal');
    mkdirSync(caseOrphanWal, { recursive: true });
    if (trySymlink(dummySidecar, join(caseOrphanWal, 'index.sqlite-wal'), 'file')) {
      const docOrphanWal = runDoctor({ brainDir, dataDir: caseOrphanWal, env: {} });
      assert.equal(docOrphanWal.ok, false);
      assert.equal(docOrphanWal.databases.index_sqlite.schema_ok, false);
      assert.equal(docOrphanWal.databases.index_sqlite.schema_error, 'SYMLINK_NOT_ALLOWED');
    }
  });

  it('runDoctor detects corrupt/incomplete/NOT-NULL/int-PK guard_state, R18-R19 FTS/FK spoofs, and multi-root overlap', (t) => {
    const symRoot = makeTempDir(t, 'agy-ctx-r18-doc-');
    const brainDir = join(symRoot, 'brain');
    mkdirSync(brainDir, { recursive: true });

    const caseDirGuard = join(symRoot, 'case-dir-guard');
    mkdirSync(join(caseDirGuard, 'guard.sqlite'), { recursive: true });
    const docBadGuard = runDoctor({ brainDir, dataDir: caseDirGuard, env: {} });
    assert.equal(docBadGuard.ok, false);
    assert.equal(docBadGuard.databases.guard_sqlite.exists, false);
    assert.equal(docBadGuard.databases.guard_sqlite.error, 'INVALID_DATA_FILE');
    assert.equal(docBadGuard.databases.guard_sqlite.guard_ok, false);
    assert.equal(docBadGuard.databases.guard_sqlite.guard_error, 'INVALID_DATA_FILE');

    const badAncestorFile = join(symRoot, 'not-a-dir');
    writeFileSync(badAncestorFile, 'file', 'utf8');
    const docEnotdir = runDoctor({ brainDir, dataDir: join(badAncestorFile, 'gate14'), env: {} });
    assert.equal(docEnotdir.ok, false);
    assert.equal(docEnotdir.databases.index_sqlite.schema_ok, false);
    assert.equal(docEnotdir.databases.index_sqlite.schema_error, 'INVALID_DATA_DIR');
    assert.equal(docEnotdir.databases.guard_sqlite.guard_ok, false);
    assert.equal(docEnotdir.databases.guard_sqlite.guard_error, 'INVALID_DATA_DIR');

    const caseCorruptGuard = join(symRoot, 'case-corrupt-guard');
    mkdirSync(caseCorruptGuard, { recursive: true });
    writeFileSync(join(caseCorruptGuard, 'guard.sqlite'), 'not a sqlite database\n', 'utf8');
    const docCorruptGuard = runDoctor({ brainDir, dataDir: caseCorruptGuard, env: {} });
    assert.equal(docCorruptGuard.ok, false);
    assert.equal(docCorruptGuard.databases.guard_sqlite.exists, true);
    assert.equal(docCorruptGuard.databases.guard_sqlite.guard_ok, false);
    assert.equal(docCorruptGuard.databases.guard_sqlite.guard_error, 'CORRUPT_OR_INCOMPLETE_GUARD_DB');

    const caseIncompleteGuard = join(symRoot, 'case-incomplete-guard');
    mkdirSync(caseIncompleteGuard, { recursive: true });
    const incGuardDb = new DatabaseSync(join(caseIncompleteGuard, 'guard.sqlite'));
    try {
      incGuardDb.exec(`
        CREATE TABLE guard_state (
          conversation_id TEXT PRIMARY KEY, last_checkpoint INTEGER, checked_offset INTEGER NOT NULL DEFAULT 0,
          active_tokens INTEGER NOT NULL DEFAULT 0, warned_tier INTEGER NOT NULL DEFAULT 0,
          compaction_count INTEGER NOT NULL DEFAULT 0, source_file TEXT NOT NULL DEFAULT '',
          source_dev TEXT NOT NULL DEFAULT '', source_ino TEXT NOT NULL DEFAULT '',
          prefix_sha256 TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
        );
      `);
    } finally { incGuardDb.close(); }
    const docIncompleteGuard = runDoctor({ brainDir, dataDir: caseIncompleteGuard, env: {} });
    assert.equal(docIncompleteGuard.ok, false);
    assert.equal(docIncompleteGuard.databases.guard_sqlite.guard_ok, false);
    assert.equal(docIncompleteGuard.databases.guard_sqlite.guard_error, 'CORRUPT_OR_INCOMPLETE_GUARD_DB');

    const caseCommentSpoof = join(symRoot, 'case-comment-spoof');
    const { db: dbSpoof } = openIndexDb({ brainDir, dataDir: caseCommentSpoof, env: {} });
    closeDbQuietly(dbSpoof);
    const spoofDb = new DatabaseSync(join(caseCommentSpoof, 'index.sqlite'));
    try {
      spoofDb.exec(`
        DROP TABLE steps_fts;
        CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, content='', tokenize='unicode61' /* contentless_delete=1 */);
      `);
    } finally { spoofDb.close(); }
    const docSpoof = runDoctor({ brainDir, dataDir: caseCommentSpoof, env: {} });
    assert.equal(docSpoof.ok, false);
    assert.equal(docSpoof.databases.index_sqlite.schema_ok, false);
    assert.equal(docSpoof.databases.index_sqlite.schema_error, 'CORRUPT_OR_INCOMPLETE_SCHEMA');

    const caseCompFk = join(symRoot, 'case-composite-fk');
    const { db: dbComp } = openIndexDb({ brainDir, dataDir: caseCompFk, env: {} });
    closeDbQuietly(dbComp);
    const compDb = new DatabaseSync(join(caseCompFk, 'index.sqlite'));
    try {
      compDb.exec(`
        DROP TABLE step_embeddings;
        CREATE UNIQUE INDEX idx_test_id_step ON steps(id, step_index);
        CREATE TABLE step_embeddings (
          step_id INTEGER PRIMARY KEY, model TEXT NOT NULL, dims INTEGER NOT NULL, vec BLOB NOT NULL,
          FOREIGN KEY(step_id, dims) REFERENCES steps(id, step_index) ON DELETE CASCADE
        );
      `);
    } finally { compDb.close(); }
    const docCompFk = runDoctor({ brainDir, dataDir: caseCompFk, env: {} });
    assert.equal(docCompFk.ok, false);
    assert.equal(docCompFk.databases.index_sqlite.schema_ok, false);
    assert.equal(docCompFk.databases.index_sqlite.schema_error, 'CORRUPT_OR_INCOMPLETE_SCHEMA');

    const caseExtraNotNullGuard = join(symRoot, 'case-extra-notnull-guard');
    mkdirSync(caseExtraNotNullGuard, { recursive: true });
    const extraGuardDb = new DatabaseSync(join(caseExtraNotNullGuard, 'guard.sqlite'));
    try {
      extraGuardDb.exec(`
        CREATE TABLE guard_state (
          conversation_id TEXT PRIMARY KEY, last_checkpoint INTEGER, checked_offset INTEGER NOT NULL DEFAULT 0,
          active_tokens INTEGER NOT NULL DEFAULT 0, warned_tier INTEGER NOT NULL DEFAULT 0,
          compaction_count INTEGER NOT NULL DEFAULT 0, source_file TEXT NOT NULL DEFAULT '',
          source_dev TEXT NOT NULL DEFAULT '', source_ino TEXT NOT NULL DEFAULT '',
          prefix_sha256 TEXT NOT NULL DEFAULT '', fork_ancestors_json TEXT,
          last_notice_json TEXT, updated_at TEXT NOT NULL, extra_blocker TEXT NOT NULL
        );
      `);
    } finally { extraGuardDb.close(); }
    const docExtraNotNull = runDoctor({ brainDir, dataDir: caseExtraNotNullGuard, env: {} });
    assert.equal(docExtraNotNull.ok, false);
    assert.equal(docExtraNotNull.databases.guard_sqlite.guard_ok, false);
    assert.equal(docExtraNotNull.databases.guard_sqlite.guard_error, 'CORRUPT_OR_INCOMPLETE_GUARD_DB');

    const caseCoreOnlyGuard = join(symRoot, 'case-core-only-guard');
    mkdirSync(caseCoreOnlyGuard, { recursive: true });
    const coreOnlyDb = new DatabaseSync(join(caseCoreOnlyGuard, 'guard.sqlite'));
    try {
      coreOnlyDb.exec(`
        CREATE TABLE guard_state (
          conversation_id TEXT PRIMARY KEY, last_checkpoint INTEGER, checked_offset INTEGER NOT NULL DEFAULT 0,
          active_tokens INTEGER NOT NULL DEFAULT 0, warned_tier INTEGER NOT NULL DEFAULT 0,
          compaction_count INTEGER NOT NULL DEFAULT 0, fork_ancestors_json TEXT,
          last_notice_json TEXT, updated_at TEXT NOT NULL
        );
      `);
    } finally { coreOnlyDb.close(); }
    const docCoreOnly = runDoctor({ brainDir, dataDir: caseCoreOnlyGuard, env: {} });
    assert.equal(docCoreOnly.ok, true);
    assert.equal(docCoreOnly.databases.guard_sqlite.guard_ok, true);
    assert.equal(docCoreOnly.databases.guard_sqlite.guard_needs_migration, true);

    for (const [label, ddl] of [
      ['case-quoted-col-spoof', `CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, "contentless_delete = 1", content='', tokenize='unicode61');`],
      ['case-quoted-opt-spoof', `CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, content='', tokenize="unicode61 tokenchars 'contentless_delete=1'");`],
    ]) {
      const spoofDir = join(symRoot, label);
      const { db: dbS } = openIndexDb({ brainDir, dataDir: spoofDir, env: {} });
      closeDbQuietly(dbS);
      const rawS = new DatabaseSync(join(spoofDir, 'index.sqlite'));
      try { rawS.exec(`DROP TABLE steps_fts; ${ddl}`); } finally { rawS.close(); }
      const docS = runDoctor({ brainDir, dataDir: spoofDir, env: {} });
      assert.equal(docS.ok, false, label);
      assert.equal(docS.databases.index_sqlite.schema_ok, false, label);
      assert.equal(docS.databases.index_sqlite.schema_error, 'CORRUPT_OR_INCOMPLETE_SCHEMA', label);
    }

    const caseExtraFk = join(symRoot, 'case-extra-fk');
    const { db: dbExtraFk } = openIndexDb({ brainDir, dataDir: caseExtraFk, env: {} });
    closeDbQuietly(dbExtraFk);
    const extraFkDb = new DatabaseSync(join(caseExtraFk, 'index.sqlite'));
    try {
      extraFkDb.exec(`
        DROP TABLE step_embeddings;
        CREATE TABLE step_embeddings (
          step_id INTEGER PRIMARY KEY REFERENCES steps(id) ON DELETE CASCADE,
          model TEXT NOT NULL, dims INTEGER NOT NULL REFERENCES steps(id), vec BLOB NOT NULL
        );
      `);
    } finally { extraFkDb.close(); }
    const docExtraFk = runDoctor({ brainDir, dataDir: caseExtraFk, env: {} });
    assert.equal(docExtraFk.ok, false);
    assert.equal(docExtraFk.databases.index_sqlite.schema_ok, false);
    assert.equal(docExtraFk.databases.index_sqlite.schema_error, 'CORRUPT_OR_INCOMPLETE_SCHEMA');

    const caseNotNullNotice = join(symRoot, 'case-notnull-notice-guard');
    mkdirSync(caseNotNullNotice, { recursive: true });
    const noticeGuardDb = new DatabaseSync(join(caseNotNullNotice, 'guard.sqlite'));
    try {
      noticeGuardDb.exec(`
        CREATE TABLE guard_state (
          conversation_id TEXT PRIMARY KEY, last_checkpoint INTEGER, checked_offset INTEGER NOT NULL DEFAULT 0,
          active_tokens INTEGER NOT NULL DEFAULT 0, warned_tier INTEGER NOT NULL DEFAULT 0,
          compaction_count INTEGER NOT NULL DEFAULT 0, source_file TEXT NOT NULL DEFAULT '',
          source_dev TEXT NOT NULL DEFAULT '', source_ino TEXT NOT NULL DEFAULT '',
          prefix_sha256 TEXT NOT NULL DEFAULT '', fork_ancestors_json TEXT,
          last_notice_json TEXT NOT NULL, updated_at TEXT NOT NULL
        );
      `);
    } finally { noticeGuardDb.close(); }
    const docNoticeGuard = runDoctor({ brainDir, dataDir: caseNotNullNotice, env: {} });
    assert.equal(docNoticeGuard.ok, false);
    assert.equal(docNoticeGuard.databases.guard_sqlite.guard_ok, false);
    assert.equal(docNoticeGuard.databases.guard_sqlite.guard_error, 'CORRUPT_OR_INCOMPLETE_GUARD_DB');

    const caseIntPkGuard = join(symRoot, 'case-int-pk-guard');
    mkdirSync(caseIntPkGuard, { recursive: true });
    const intPkDb = new DatabaseSync(join(caseIntPkGuard, 'guard.sqlite'));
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
      `);
    } finally { intPkDb.close(); }
    const docIntPkGuard = runDoctor({ brainDir, dataDir: caseIntPkGuard, env: {} });
    assert.equal(docIntPkGuard.ok, false);
    assert.equal(docIntPkGuard.databases.guard_sqlite.guard_ok, false);
    assert.equal(docIntPkGuard.databases.guard_sqlite.guard_error, 'CORRUPT_OR_INCOMPLETE_GUARD_DB');

    const altAppData = join(symRoot, 'alt-app-data');
    const nestedAppBrainData = join(altAppData, 'brain', 'doctor-sub');
    mkdirSync(nestedAppBrainData, { recursive: true });
    const docMultiBrain = runDoctor({ env: { AGY_CONTEXT_BRAIN_DIR: brainDir, ANTIGRAVITY_APP_DATA_DIR: altAppData, AGY_CONTEXT_DATA_DIR: nestedAppBrainData } });
    assert.equal(docMultiBrain.ok, false);
    assert.equal(docMultiBrain.databases.index_sqlite.schema_error, 'CACHE_BRAIN_OVERLAP');
    assert.equal(docMultiBrain.databases.guard_sqlite.guard_error, 'CACHE_BRAIN_OVERLAP');
  });
});

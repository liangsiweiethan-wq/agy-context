import assert from 'node:assert/strict';
import { chmodSync, linkSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import {
  claimGuardCheckpoint,
  closeGuardDbQuietly,
  getGuardState,
  openGuardDb,
  saveGuardState,
} from '../src/guard/state.mjs';
import { makeTempDir } from './helpers/sandbox.mjs';

describe('guard.sqlite schema self-healing, overlap & hardlink protection', () => {
  it('openGuardDb self-heals incomplete/blocker/int-PK schemas and blocks brain overlap and hardlinks', (t) => {
    const root = makeTempDir(t, 'agy-ctx-r17-heal-');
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
  });
});

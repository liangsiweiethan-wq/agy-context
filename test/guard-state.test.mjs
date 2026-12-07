import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { EMPTY_SHA256 } from '../src/index/db.mjs';
import { scanTranscript } from '../src/guard/rehydrate.mjs';
import {
  claimGuardCheckpoint,
  closeGuardDbQuietly,
  getGuardState,
  openGuardDb,
  saveGuardState,
} from '../src/guard/state.mjs';
import { makeTempDir } from './helpers/sandbox.mjs';

describe('guard.sqlite CAS state persistence, inode tracking & transaction rollback', () => {
  it('14. Enforces Gate 2 CAS claim/save guards and WRITE_GRACE_MS write timeouts', (t) => {
    const tmp = makeTempDir(t, 'agy-ctx-guard-cas-');
    const dataDir = join(tmp, 'plugin_data');

    const dbA = openGuardDb({ dataDir });
    const dbB = openGuardDb({ dataDir });
    try {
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
  });

  it('15. Enforces R3 inode-aware CAS on allowReset, EMPTY_SHA256 on 0-byte scan, and read-only openGuardDb', (t) => {
    const tmp = makeTempDir(t, 'agy-ctx-guard-inode-');
    const brainDir = join(tmp, 'brain');
    const dataDir = join(tmp, 'plugin_data');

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

    const emptyTpath = join(brainDir, 'cid-empty-sha', '.system_generated', 'logs', 'transcript.jsonl');
    mkdirSync(join(emptyTpath, '..'), { recursive: true });
    writeFileSync(emptyTpath, '', 'utf8');
    const emptyScan = scanTranscript(emptyTpath, {});
    assert.equal(emptyScan.new_offset, 0);
    assert.equal(emptyScan.prefix_sha256, EMPTY_SHA256);
    assert.notEqual(emptyScan.prefix_sha256, 'EMPTY');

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
  });

  it('claimGuardCheckpoint and saveGuardState abort and roll back before COMMIT when deadline expires mid-tx', (t) => {
    const root = makeTempDir(t, 'agy-ctx-r13-tx-');
    const brainDir = join(root, 'brain');
    const dataDir = join(root, 'plugin_data');
    mkdirSync(brainDir, { recursive: true });
    const db = openGuardDb({ brainDir, dataDir, env: {} });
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
});

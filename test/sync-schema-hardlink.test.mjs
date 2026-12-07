import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { quarantineCorruptDb, recoverCorruptDbSafely } from '../src/core/sqlite.mjs';
import { closeDbQuietly, inspectSchemaState, openIndexDb, openIndexDbReadOnly } from '../src/index/db.mjs';
import { VALID_V2_INDEX_SQL } from './helpers/index-fixtures.mjs';
import { makeDualSandbox } from './helpers/sandbox.mjs';

describe('index.sqlite schema validation & hardlink protection', () => {
  it('enforces R5 index/meta schema validation across broken schema & FTS5 variants', (t) => {
    const { dataDir, envOpts } = makeDualSandbox(t, 'agy-ctx-r5-schema-');
    const dbPath = join(dataDir, 'index.sqlite');
    const brokenVariants = [
      {
        sql: VALID_V2_INDEX_SQL
          .replace('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);', 'CREATE TABLE meta (k TEXT PRIMARY KEY);')
          .replace("INSERT INTO meta VALUES ('schema_version', '2');", "INSERT INTO meta VALUES ('x');"),
        expectColOk: false,
      },
      { sql: VALID_V2_INDEX_SQL.replace(', UNIQUE(conversation_id, step_index)', ''), expectIndexOk: false },
      {
        sql: VALID_V2_INDEX_SQL.replace(
          'CREATE INDEX idx_steps_conv_noise_step ON steps(conversation_id, is_noise, step_index);',
          'CREATE INDEX idx_steps_conv_noise_step ON steps(conversation_id);',
        ),
        expectIndexOk: false,
      },
      {
        sql: `${VALID_V2_INDEX_SQL.replace(', UNIQUE(conversation_id, step_index)', '')} CREATE UNIQUE INDEX idx_steps_partial_uniq ON steps(conversation_id, step_index) WHERE is_noise = 0;`,
        expectIndexOk: false,
      },
      {
        sql: VALID_V2_INDEX_SQL.replace(
          "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);",
          "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, tokenize='unicode61', content='', contentless_delete=1);",
        ),
        expectFtsOk: false,
      },
      { sql: VALID_V2_INDEX_SQL.replace('contentless_delete=1', 'contentless_delete=0'), expectFtsOk: false },
      {
        sql: VALID_V2_INDEX_SQL.replace(
          "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);",
          "CREATE TABLE steps_fts (raw_text TEXT CHECK ('unicode61' != '' AND 'contentless_delete=1' != ''), cjk_bigrams TEXT);",
        ),
        expectFtsOk: false,
      },
      { sql: VALID_V2_INDEX_SQL, defensiveOffSql: 'DELETE FROM steps_fts_data WHERE id = 10;', expectFtsOk: false },
      { sql: VALID_V2_INDEX_SQL, defensiveOffSql: 'DROP TABLE IF EXISTS steps_fts_idx;', expectFtsOk: false },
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
  });

  it('enforces R25 & R26 hardlink rejection across index.sqlite, sidecars (-wal/-shm/-journal), and .quarantine.lock', (t) => {
    const { desktopRoot, dataDir } = makeDualSandbox(t, 'agy-ctx-r25-hl-');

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
  });
});

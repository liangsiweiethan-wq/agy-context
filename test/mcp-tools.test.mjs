import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { SCHEMA_VERSION } from '../src/core/config.mjs';
import { closeDbQuietly, openIndexDb } from '../src/index/db.mjs';
import { syncConversationSteps } from '../src/index/sync.mjs';
import { createMcpServer, runDoctor } from '../src/mcp/server.mjs';
import { executeToolCall } from '../src/mcp/tools.mjs';
import { VALID_V2_INDEX_SQL } from './helpers/index-fixtures.mjs';
import { makeSandbox, writeTranscript } from './helpers/sandbox.mjs';

describe('MCP tool schema diagnostics, SQLITE_BUSY & dynamic annotations', () => {
  it('enforces Gate 2 strict runDoctor schema version checks (v2, v1, unsupported tags)', (t) => {
    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-gate2-doc-');
    const opened = openIndexDb({ brainDir, dataDir });
    closeDbQuietly(opened.db);
    const docV2 = runDoctor({ brainDir, dataDir, env: {} });
    assert.equal(docV2.ok, true);
    assert.equal(docV2.databases.index_sqlite.schema_version, SCHEMA_VERSION);
    assert.equal(docV2.databases.index_sqlite.schema_ok, true);
    assert.equal(docV2.databases.index_sqlite.schema_needs_rebuild, false);

    const dbPath = join(dataDir, 'index.sqlite');
    const dbMut = new DatabaseSync(dbPath);
    try {
      dbMut.prepare("UPDATE meta SET value = '1' WHERE key = 'schema_version'").run();
    } finally {
      dbMut.close();
    }
    const docV1 = runDoctor({ brainDir, dataDir, env: {} });
    assert.equal(docV1.ok, false);
    assert.equal(docV1.databases.index_sqlite.schema_version, '1');
    assert.equal(docV1.databases.index_sqlite.schema_ok, false);
    assert.equal(docV1.databases.index_sqlite.schema_needs_rebuild, true);
    assert.equal(docV1.databases.index_sqlite.schema_error, 'LEGACY_SCHEMA_NEEDS_REBUILD');

    for (const badTag of ['0', '02', '2.1']) {
      const dbBad = new DatabaseSync(dbPath);
      try {
        dbBad.prepare('UPDATE meta SET value = ? WHERE key = ?').run(badTag, 'schema_version');
      } finally {
        dbBad.close();
      }
      const docBad = runDoctor({ brainDir, dataDir, env: {} });
      assert.equal(docBad.ok, false);
      assert.equal(docBad.databases.index_sqlite.schema_version, badTag);
      assert.equal(docBad.databases.index_sqlite.schema_ok, false);
      assert.equal(docBad.databases.index_sqlite.schema_error, 'UNSUPPORTED_SCHEMA_VERSION');
    }
  });

  it('enforces R3 strict --doctor schema completeness, SQLITE_BUSY handling, and corrupt FTS5 b-tree detection', (t) => {
    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-r3-doc-');
    const dbPath = join(dataDir, 'index.sqlite');

    const fakeV2 = new DatabaseSync(dbPath);
    try {
      fakeV2.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schema_version', '2');");
    } finally {
      fakeV2.close();
    }
    const docIncomplete = runDoctor({ brainDir, dataDir, env: {} });
    assert.equal(docIncomplete.ok, false);
    assert.equal(docIncomplete.databases.index_sqlite.schema_version, '2');
    assert.equal(docIncomplete.databases.index_sqlite.schema_ok, false);
    assert.equal(docIncomplete.databases.index_sqlite.schema_needs_rebuild, true);
    assert.equal(docIncomplete.databases.index_sqlite.schema_error, 'CORRUPT_OR_INCOMPLETE_SCHEMA');

    rmSync(dbPath, { force: true });
    const lockDb = new DatabaseSync(dbPath);
    try {
      lockDb.exec("PRAGMA journal_mode = DELETE; CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schema_version', '2');");
      lockDb.exec('BEGIN EXCLUSIVE;');
      const docBusy = runDoctor({ brainDir, dataDir, env: {} });
      assert.equal(docBusy.ok, false);
      assert.equal(docBusy.databases.index_sqlite.schema_ok, false);
      assert.equal(docBusy.databases.index_sqlite.schema_busy, true);
      assert.equal(docBusy.databases.index_sqlite.schema_error, 'SQLITE_BUSY');
    } finally {
      try { lockDb.exec('ROLLBACK;'); } catch {}
      lockDb.close();
    }

    const brokenVariants = [
      VALID_V2_INDEX_SQL.replace('size_bytes INTEGER NOT NULL,', ''),
      VALID_V2_INDEX_SQL
        .replace('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);', 'CREATE TABLE meta (k TEXT PRIMARY KEY);')
        .replace("INSERT INTO meta VALUES ('schema_version', '2');", "INSERT INTO meta VALUES ('x');"),
      VALID_V2_INDEX_SQL.replace(', UNIQUE(conversation_id, step_index)', ''),
      VALID_V2_INDEX_SQL.replace(
        'CREATE INDEX idx_steps_conv_noise_step ON steps(conversation_id, is_noise, step_index);',
        'CREATE INDEX idx_steps_conv_noise_step ON steps(conversation_id);',
      ),
      `${VALID_V2_INDEX_SQL.replace(', UNIQUE(conversation_id, step_index)', '')} CREATE UNIQUE INDEX idx_steps_partial_uniq ON steps(conversation_id, step_index) WHERE is_noise = 0;`,
      VALID_V2_INDEX_SQL.replace(
        "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);",
        "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, tokenize='unicode61', content='', contentless_delete=1);",
      ),
      VALID_V2_INDEX_SQL.replace('contentless_delete=1', 'contentless_delete=0'),
      VALID_V2_INDEX_SQL.replace(
        "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);",
        "CREATE TABLE steps_fts (raw_text TEXT CHECK ('unicode61' != '' AND 'contentless_delete=1' != ''), cjk_bigrams TEXT);",
      ),
      VALID_V2_INDEX_SQL.replace('step_id INTEGER PRIMARY KEY,', 'step_id INTEGER NOT NULL,'),
      VALID_V2_INDEX_SQL.replace('conversation_id TEXT PRIMARY KEY,', 'conversation_id TEXT NOT NULL,'),
      VALID_V2_INDEX_SQL.replace('id INTEGER PRIMARY KEY AUTOINCREMENT,', 'id TEXT PRIMARY KEY,'),
      VALID_V2_INDEX_SQL.replace('id INTEGER PRIMARY KEY AUTOINCREMENT,', 'id INTEGER PRIMARY KEY DESC,'),
      VALID_V2_INDEX_SQL
        .replace('id INTEGER PRIMARY KEY AUTOINCREMENT,', 'id INTEGER PRIMARY KEY,')
        .replace('is_noise INTEGER NOT NULL DEFAULT 0, UNIQUE(conversation_id, step_index)\n  );', 'is_noise INTEGER NOT NULL DEFAULT 0, UNIQUE(conversation_id, step_index)\n  ) WITHOUT ROWID;'),
      VALID_V2_INDEX_SQL.replace(
        "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);",
        "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text UNINDEXED, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);",
      ),
      VALID_V2_INDEX_SQL.replace(
        "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);",
        "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1, detail='none');",
      ),
      VALID_V2_INDEX_SQL.replace(
        "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);",
        "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1, detail='column');",
      ),
      VALID_V2_INDEX_SQL.replace(
        'FOREIGN KEY(step_id) REFERENCES steps(id) ON DELETE CASCADE',
        '/* FOREIGN KEY(step_id) REFERENCES steps(id) ON DELETE CASCADE */ model TEXT NOT NULL DEFAULT "" CHECK (length(model) >= 0)',
      ).replace('model TEXT NOT NULL, dims INTEGER NOT NULL, vec BLOB NOT NULL,', 'dims INTEGER NOT NULL, vec BLOB NOT NULL,'),
      VALID_V2_INDEX_SQL.replace(
        'FOREIGN KEY(step_id) REFERENCES steps(id) ON DELETE CASCADE\n  );',
        'FOREIGN KEY(step_id) REFERENCES steps(id) ON DELETE CASCADE\n  ) WITHOUT ROWID;',
      ),
    ];

    writeTranscript(brainDir, 'r6-doctor-sync-probe', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Probe sync schema rejection' },
    ]);

    for (const [idx, sql] of brokenVariants.entries()) {
      rmSync(dbPath, { force: true });
      const badDb = new DatabaseSync(dbPath);
      try {
        badDb.exec(sql);
        if (idx === 4 || idx === 5) {
          assert.throws(() => syncConversationSteps(badDb, 'r6-doctor-sync-probe', { brainDir, dataDir }));
        } else if (idx === 7) {
          assert.throws(
            () => badDb.prepare("SELECT rowid FROM steps_fts WHERE steps_fts MATCH 'probe'").all(),
            /MATCH|no such module|no such column: steps_fts|unable to use/i,
          );
        } else if (idx === 6) {
          writeTranscript(brainDir, 'r6-doctor-sync-delete-probe', [
            { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Probe sync schema rejection' },
          ]);
          syncConversationSteps(badDb, 'r6-doctor-sync-delete-probe', { brainDir, dataDir });
          writeTranscript(brainDir, 'r6-doctor-sync-delete-probe', [
            { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Short' },
          ]);
          assert.throws(
            () => syncConversationSteps(badDb, 'r6-doctor-sync-delete-probe', { brainDir, dataDir }),
            /cannot DELETE from contentless fts5 table/i,
          );
        }
      } finally {
        badDb.close();
      }
      const docBadSchema = runDoctor({ brainDir, dataDir, env: {} });
      assert.equal(docBadSchema.ok, false);
      assert.equal(docBadSchema.databases.index_sqlite.schema_ok, false);
      assert.equal(docBadSchema.databases.index_sqlite.schema_error, 'CORRUPT_OR_INCOMPLETE_SCHEMA');
    }

    for (const [ci, corruptSql] of [
      'DELETE FROM steps_fts_data WHERE id = 10;',
      'DROP TABLE IF EXISTS steps_fts_idx;',
    ].entries()) {
      rmSync(dbPath, { force: true });
      const ftsBrokenDb = new DatabaseSync(dbPath);
      let corrupted = false;
      try {
        ftsBrokenDb.exec(VALID_V2_INDEX_SQL);
        if (typeof ftsBrokenDb.enableDefensive === 'function') {
          ftsBrokenDb.enableDefensive(false);
          ftsBrokenDb.exec(corruptSql);
          corrupted = true;
        }
        if (corrupted && ci === 0) {
          let err267 = null;
          try { ftsBrokenDb.prepare("SELECT rowid FROM steps_fts WHERE steps_fts MATCH 'probe' LIMIT 1").all(); }
          catch (err) { err267 = err; }
          assert.equal(err267?.errcode, 267);
        }
      } finally {
        ftsBrokenDb.close();
      }
      if (corrupted) {
        const docCorruptFts = runDoctor({ brainDir, dataDir, env: {} });
        assert.equal(docCorruptFts.ok, false);
        assert.equal(docCorruptFts.databases.index_sqlite.schema_ok, false);
        assert.equal(docCorruptFts.databases.index_sqlite.schema_error, 'CORRUPT_OR_INCOMPLETE_SCHEMA');
      }
    }
  });

  it('enforces R25 dynamic openWorldHint, ctx_sessions budget, and array search isError', async (t) => {
    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-r25-mcp-');

    const localSrv = createMcpServer({ brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: 'http://127.0.0.1:11434/v1/embeddings' } });
    await localSrv.dispatchMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } });
    const localList = await localSrv.dispatchMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(localList.result.tools.find(tool => tool.name === 'ctx_search').annotations.openWorldHint, false);

    const remoteSrv = createMcpServer({
      brainDir, dataDir,
      env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: 'https://embed.example.com/v1/embeddings', AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING: '1' },
    });
    await remoteSrv.dispatchMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } });
    const remoteList = await remoteSrv.dispatchMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(remoteList.result.tools.find(tool => tool.name === 'ctx_search').annotations.openWorldHint, true);
    assert.equal(remoteList.result.tools.find(tool => tool.name === 'ctx_sessions').annotations.openWorldHint, false);

    const r25Logs = join(brainDir, 'r25-mcp-cid', '.system_generated', 'logs');
    mkdirSync(r25Logs, { recursive: true });
    writeFileSync(join(r25Logs, 'transcript.jsonl'), `${JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'MCP R25 session budget check' })}\n`, 'utf8');

    const sessTimed = await executeToolCall('ctx_sessions', {}, { brainDir, dataDir, deadlineAt: 0 });
    assert.equal(sessTimed.isError, false);
    assert.equal(JSON.parse(sessTimed.content[0].text).partial, true);

    const arrSearchTimed = await executeToolCall('ctx_search', { conversation_ids: ['r25-mcp-cid'], query: 'budget' }, { brainDir, dataDir, deadlineAt: 0 });
    assert.equal(arrSearchTimed.isError, true);
    assert.equal(JSON.parse(arrSearchTimed.content[0].text).reason, 'TIMED_OUT');
  });
});

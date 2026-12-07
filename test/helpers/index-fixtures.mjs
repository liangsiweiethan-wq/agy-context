import { DatabaseSync } from 'node:sqlite';

export const VALID_V2_INDEX_SQL = `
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

export function createVerifyOpenFn() {
  return (p) => {
    const db = new DatabaseSync(p);
    try {
      db.exec('CREATE TABLE IF NOT EXISTS probe (k TEXT PRIMARY KEY); SELECT COUNT(*) FROM probe;');
      return db;
    } catch (err) {
      try { db.close(); } catch {}
      throw err;
    }
  };
}

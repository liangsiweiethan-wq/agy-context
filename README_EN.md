# AGY Transcript Search (`agy-transcript-search`)

[简体中文](./README.md) | [Security & Privacy](./SECURITY.md) | [Changelog](./CHANGELOG.md)

A zero-dependency, strictly read-only local MCP plugin for Antigravity powered by Node.js built-in `node:sqlite` (SQLite FTS5). It maintains per-conversation incremental byte-offset FTS5 indexes with bilingual Chinese/English search and a hard `<= 4096` UTF-8 byte response cap so agents can recall prior decisions, error codes, file paths, and tool actions on demand without bloating the context window.

---

## Key Features

### 1. Strictly Read-Only Incremental Byte-Offset SQLite FTS5 Indexer

- **Strictly Read-Only Source Access**: Opens Antigravity transcript logs read-only via `openSync(source.path, O_RDONLY | O_NOFOLLOW)` + `fstatSync` `dev`/`ino` verification and streams in bounded 256 KiB chunks — never writes, modifies, truncates, or locks any file inside `brain/`.
- **Primary + Fallback Source Handling**: Reads `transcript_full.jsonl` when present, falls back to `transcript.jsonl` if absent, and automatically rebuilds the cache when switching from `transcript.jsonl` to `transcript_full.jsonl`.
- **Incremental Append & Partial-Write Safety**: Persists `byte_offset`, `source_dev`, `source_ino`, `source_mtime_ns`, `prefix_sha256`, `file_size`, and `schema_version` (`'2'`) in `<dataDir>/cache/<conversation_id>.sqlite`. Subsequent calls parse only newly appended bytes while stopping before any incomplete trailing JSONL line during in-flight writes.
- **Automatic Self-Healing Rebuild**: Detects log truncation/shrink (`fileSize < savedByteOffset`), content fingerprint/inode changes (`prefix_sha256`, `source_dev`, `source_ino`), same-size `mtimeNs` changes, source file switches, or genuine SQLite corruption and rebuilds cleanly (never deleting caches on transient `SQLITE_BUSY` or permission errors).

### 2. Bilingual Chinese + English Search & Hybrid Ranking

- **Exact Code, Error Code & Path Matching**: Indexes FTS5 `unicode61` text segmented at CJK boundaries so no-space mixed queries (e.g., `"我们使用SQLite数据库"`, `"修复ECONNREFUSED错误"`) as well as identifiers (`byte_offset`, `ECONNREFUSED`, `src/auth/token-store.mjs`) match reliably. Every query clause is strictly double-quoted (`raw_text:"..."`, `cjk_bigrams:"..."`) to prevent FTS5 syntax errors or operator injection from `-`, `/`, `.`, `:`, or `AND`/`OR`/`NOT`/`NEAR`.
- **CJK Bigram + Phrase & Single-Char Accuracy**: Extracts Han, Hiragana, Katakana, and Hangul runs into overlapping 2-grams (`cjk_bigrams`) while enforcing `INSTR()` checks for single characters and CJK runs `>= 3` chars — delivering accurate multi-character matching (e.g., `"压缩"`, `"报错"`, `"增量索引"`, `"テスト"`, `"인덱스"`) without false matches across punctuation (`"甲乙，乙丙"` vs `"甲乙丙"`) or non-adjacent chars.
- **Three Ranking Modes (`sort`)**:
  - `hybrid` (default): Combines normalized BM25 relevance (60%), step recency (32%), and role boost (`+0.12` for `USER_INPUT` / `PLANNER_RESPONSE`, `+0.08` for `ERROR_MESSAGE`).
  - `recent`: Orders matches by `step_index DESC`.
  - `relevance`: Orders matches by BM25 relevance (`bm25 ASC, step_index DESC`).

### 3. Noise Reduction & Hard 4096-Byte Response Cap

- **High-Signal Preservation**: Retains `USER_INPUT` (up to 16,000 chars), `PLANNER_RESPONSE` (content up to 16,000 chars + compact thinking summary + compact tool-call summary and referenced files), and `ERROR_MESSAGE`, while collapsing noisy `GENERIC` / `SYSTEM_MESSAGE` / `CHECKPOINT` dumps to head+tail summaries (up to 2,500 chars).
- **Hard Context Budget Enforcement**: Every tool (`transcript_search`, `transcript_read_steps`, `transcript_timeline`) passes through `fitPayloadToByteLimit(..., 4096)` so serialized JSON in `content[0].text` never exceeds `4096` UTF-8 bytes (including error responses, without ever producing truncated invalid JSON).

---

## MCP Tools Reference

Registered in `mcp_config.json` as a local stdio MCP server (`node ${PLUGIN_ROOT}/src/mcp-server.mjs`), providing 3 **read-only, non-destructive, idempotent** tools:

### 1. `transcript_search`

Search a conversation transcript by English identifiers, error codes, file paths, or Chinese/mixed terms, returning match-centered snippets.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `conversation_id` | `string` | Yes | — | Conversation ID matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` |
| `query` | `string` | Yes | — | Search query (English, code, paths, Chinese, or mixed) |
| `role` | `string` | No | `"all"` | Role filter: `"all"` \| `"user"` \| `"assistant"` \| `"error"` \| `"tool"` \| `"system"` |
| `after_step` | `integer` | No | — | Inclusive lower bound (`step_index >= after_step`) |
| `before_step` | `integer` | No | — | Inclusive upper bound (`step_index <= before_step`) |
| `sort` | `string` | No | `"hybrid"` | Ranking mode: `"hybrid"` \| `"recent"` \| `"relevance"` |
| `limit` | `integer` | No | `8` | Maximum hits to return (`1`–`20`) |

### 2. `transcript_read_steps`

Read an inclusive `step_index` range (`start_step`..`end_step`) with fair character budgeting and extracted file references. Returns at most `50` steps per call; if more steps remain in the range, sets `truncated: true` and returns `next_step` for pagination.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `conversation_id` | `string` | Yes | — | Conversation ID |
| `start_step` | `integer` | Yes | — | Inclusive start step (`>= 0`) |
| `end_step` | `integer` | Yes | — | Inclusive end step (`>= start_step`) |
| `max_chars` | `integer` | No | `3200` | Character budget (`200`–`3800`); long steps are truncated fairly |

### 3. `transcript_timeline`

Inspect recent conversation checkpoints (user messages, referenced files, or all key events) in reverse chronological order to locate relevant `step_index` ranges quickly.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `conversation_id` | `string` | Yes | — | Conversation ID |
| `kind` | `string` | No | `"all"` | Entry filter: `"all"` \| `"user"` \| `"files"` |
| `limit` | `integer` | No | `20` | Maximum entries to return (`1`–`50`) |

---

## Prerequisites & Security/Privacy Posture

### Prerequisites

1. **Node.js ≥ 22.5.0** (uses built-in `node:sqlite` `DatabaseSync` with FTS5; **zero external npm dependencies**; unflagged on Node.js `>= 22.13.0`, whereas `22.5–22.12` requires `--experimental-sqlite`).
2. Local Antigravity conversation logs under `~/.gemini/antigravity/brain/<conversation_id>/.system_generated/logs/`.

### Local Paths Read & Written (Cross-Platform)

| Purpose | Access | Path |
|---|---|---|
| Antigravity transcript logs | **Strictly read-only** | `~/.gemini/antigravity/brain/<conversation_id>/.system_generated/logs/{transcript_full.jsonl,transcript.jsonl}` |
| Plugin install directory | Install / Uninstall | `~/.gemini/config/plugins/agy-transcript-search/` |
| SQLite cache directory (POSIX `0o700`) | Read / Write | `~/.gemini/antigravity/plugin_data/agy-transcript-search/cache/` |
| Per-conversation SQLite cache (POSIX `0o600`) | Read / Write | `~/.gemini/antigravity/plugin_data/agy-transcript-search/cache/<conversation_id>.sqlite` |

> On Windows, POSIX mode bits are no-ops and standard OS user-profile ACLs govern access to `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-transcript-search\`.

**Environment Variable Overrides**:
- `AGY_TRANSCRIPT_SEARCH_BRAIN_DIR`: explicit override for the `brain/` root directory.
- `AGY_TRANSCRIPT_SEARCH_DATA_DIR` (or `PLUGIN_DATA`): explicit override for the plugin data directory (`cache/` lives inside it).
- `ANTIGRAVITY_APP_DATA_DIR`: overrides the base Antigravity app data directory (default `~/.gemini/antigravity`).

### Security Commitments

- **Path Traversal & Symlink Containment**: Rejects `/`, `\`, `..`, `%`, `:`, whitespace, NUL bytes, leading/trailing `.`, Windows reserved device names (`CON`/`NUL`/`COM1`, etc.), and >128-char IDs; walks `<conversation_id>/.system_generated/logs` segment by segment with `lstatSync()`, opens with `O_NOFOLLOW` + `fstat` `dev`/`ino` verification inside `brain/`, and blocks `cache/` from overlapping `brain/`.
- **Zero Outbound Network & Zero Credential Access**: Local stdio JSON-RPC only; never opens listening sockets, makes external requests, or reads OAuth tokens, API keys, or OS keychains.
- **Owner-Only Cache Permissions**: Enforces `0o700` on `cache/` and `0o600` on `.sqlite`, `.sqlite-wal`, and `.sqlite-shm` on POSIX systems.

---

## Installation, Verification & Clean Uninstall

### Install

```bash
git clone https://github.com/liangsiweiethan-wq/agy-transcript-search.git
cd agy-transcript-search
node scripts/install.mjs
```

The installer checks Node.js ≥ 22.5.0 and `node:sqlite` FTS5 availability, stages runtime files into a temporary sibling directory, verifies `plugin.json`, `mcp_config.json`, and required files, and atomically swaps into `~/.gemini/config/plugins/agy-transcript-search/` with backup rollback on failure (excluding `.git/`, `.github/`, `test/`, `scripts/`, `node_modules/`, symlinks, and any `.jsonl`/`.sqlite*`/`.db` artifacts). Supports `--target-dir <dir>` or `npm run install-plugin`.

### Verification Commands

```bash
npm run check          # Syntax check all .mjs modules (node --check)
npm test               # Run unit & stdio MCP E2E tests
npm run privacy-check  # Scan for personal paths, secrets, unsafe calls & valid manifest
```

### Clean Uninstall

```bash
# Remove installed plugin files (preserves local cache)
node scripts/uninstall.mjs

# Remove installed plugin files AND safely purge plugin cache/*.sqlite* (removes empty cache/ and dataDir while preserving unrelated files)
node scripts/uninstall.mjs --purge-data
```

The uninstaller verifies target directory ownership (`.git` absent and `plugin.json` matches `agy-transcript-search`) before removal. Supports `--target-dir <dir>` and `--data-dir <dir>`.

---

## License

[MIT License](./LICENSE)

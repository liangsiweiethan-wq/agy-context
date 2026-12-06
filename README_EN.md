# AGY Transcript Search (`agy-transcript-search`)

[简体中文](./README.md) | [Security & Privacy](./SECURITY.md) | [Changelog](./CHANGELOG.md)

A zero-dependency, strictly read-only local MCP plugin for Antigravity powered by Node.js built-in `node:sqlite` (SQLite FTS5). It maintains per-conversation incremental byte-offset FTS5 indexes with bilingual Chinese/English search, automatic synonym expansion, ReDoS-safe regex search, cross-session querying, and a hard `<= 4096` UTF-8 byte response cap so agents can recall prior decisions, error codes, file paths, and tool actions on demand without bloating the context window.

---

## Key Features

### 1. Strictly Read-Only Incremental Byte-Offset SQLite FTS5 Indexer (Schema v5 + Auto LRU GC)

- **Strictly Read-Only Source Access**: Opens Antigravity transcript logs read-only via `openSync(source.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)` (on POSIX, rejecting symlinks at `open` and preventing named-pipe/FIFO blocking) + `fstatSync` `dev`/`ino` verification and streams in bounded 256 KiB chunks — never writes, modifies, truncates, or locks any file inside `brain/`.
- **Primary + Fallback Source Handling**: Reads `transcript_full.jsonl` when present, falls back to `transcript.jsonl` if absent, and automatically rebuilds the cache when switching from `transcript.jsonl` to `transcript_full.jsonl`.
- **Incremental Append & Partial-Write Safety**: Persists `byte_offset`, `source_dev`, `source_ino`, `source_mtime_ns`, `prefix_sha256`, `file_size`, and `schema_version` (`'5'`) in `<dataDir>/cache/<conversation_id>.sqlite`. Subsequent calls parse only newly appended bytes while stopping before any incomplete trailing JSONL line during in-flight writes.
- **Contentless FTS5 Storage, Compact Rebuild & Adaptive Query Plan**: Schema v5 adopts contentless FTS5 (`content='', contentless_delete=1`) and stores `NULL` in `steps.fts_text` whenever it matches `raw_text` (read via `COALESCE(s.fts_text, s.raw_text)`, plus `VACUUM;` and `PRAGMA wal_checkpoint(TRUNCATE)` once a full or deferred `vacuum_pending` rebuild completes); broad searches force `steps_fts CROSS JOIN steps s` to avoid `idx_steps_noise_step` index-order inversion, while narrow `after_step`/`before_step` ranges (`<= 1000` steps) retain PK range lookup.
- **Ownership-Verified Safe LRU Cache GC (`src/cache-gc.mjs`)**: Warm cache hits refresh only the cache `.sqlite` mtime (`utimesSync` throttled to 60s, never source files); post-write and post-cross-session pruning check total `mtimeNs` byte/file caps (`256 MiB` / `100` DB defaults) via a stat-only fast path before verifying ownership lazily (`steps`/`meta` column schemas, `cjk_bigrams` FTS5 definition, valid `schema_version`/`source_file`/`plugin_id`). Eviction switches to `PRAGMA locking_mode=EXCLUSIVE` + `PRAGMA journal_mode=DELETE` and `BEGIN EXCLUSIVE` so active WAL readers or writers trigger `SQLITE_BUSY` and abort eviction cleanly (unlinking `.sqlite` under lock on POSIX or immediately after close on Windows with `dev`/`ino` sidecar checks down to `85%`, ignoring foreign/busy `.sqlite` files and symlinks; configurable via `AGY_TRANSCRIPT_CACHE_MAX_MB` and `AGY_TRANSCRIPT_CACHE_MAX_FILES`, `0` disables).
- **Automatic Self-Healing Rebuild**: Detects log truncation/shrink (`fileSize < savedByteOffset`), content fingerprint/inode changes (`prefix_sha256`, `source_dev`, `source_ino`), same-size `mtimeNs` changes, source file switches, schema upgrades (e.g. v2/v3/v4 -> v5), or genuine SQLite corruption and rebuilds cleanly (never deleting caches on transient `SQLITE_BUSY` or permission errors).

### 2. Bilingual Search, Explicit `OR`, Synonym Expansion & ReDoS-Safe Regex

- **Exact Code, Error Code & Path Matching**: Indexes FTS5 `unicode61` text segmented at CJK boundaries so no-space mixed queries (e.g., `"我们使用SQLite数据库"`, `"修复ECONNREFUSED错误"`) as well as identifiers (`byte_offset`, `ECONNREFUSED`, `src/auth/token-store.mjs`) match reliably. Every query clause is strictly double-quoted (`raw_text:"..."`, `cjk_bigrams:"..."`) to prevent FTS5 syntax errors or operator injection from `-`, `/`, `.`, `:`, or `AND`/`NOT`/`NEAR`.
- **Explicit Uppercase `OR` Multi-Branch Search**: Standalone uppercase `OR` outside balanced double quotes splits into up to 8 deduplicated independent FTS5 branches (truncating extras with `branches_truncated: true` rather than falling back to literal `AND "OR"`), merging hits with a `+15% * (matchedBranches - 1)` boost; double quotes protect `OR` from splitting (space-separated ASCII tokens within a branch match via FTS5 `AND` term matching, and lowercase `or` / literal `"NOT AND OR"` likewise remain literal terms).
- **CJK Bigram + Phrase & Single-Char Accuracy**: Extracts Han, Hiragana, Katakana (including long-vowel marks `ー`/`ｰ`), and Hangul runs into overlapping 2-grams (`cjk_bigrams`) while enforcing exact checks for single characters and CJK runs `>= 3` chars — delivering accurate multi-character matching (e.g., `"压缩"`, `"报错"`, `"增量索引"`, `"テスト"`, `"인덱스"`) without false matches across punctuation (`"甲乙，乙丙"` vs `"甲乙丙"`) or non-adjacent chars.
- **3-Stage Zero-Hit Fallback Pipeline (`expand: true` default)**:
  - **Stage 1 (`exact`)**: Runs the exact multi-branch FTS5 query.
  - **Stage 2 (`expanded`)**: Triggered only when Stage 1 yields 0 hits; expands `>= 2`-char CJK and non-CJK terms using 116 curated bidirectional CJK↔EN engineering/DevOps/MCP/Antigravity clusters (`src/synonyms.mjs`, up to 4 synonyms/term and 24 FTS5 clauses total) and post-filters `>= 3`-char CJK groups to prevent bigram collisions (returns `match_mode: "expanded"` and `expanded_terms`).
  - **Stage 3 (`relaxed`)**: Triggered only when both Stage 1 and Stage 2 yield 0 hits; flattens multi-unit single-branch or multi-branch queries, removes common stopwords (`the`/`of`/`的`/`在`/`和`, etc.) when non-stopwords remain, and queries up to 8 deduplicated unit `OR` branches (reports `match_mode: "relaxed"` on hits, or `match_mode: "exact"` when all stages return 0 hits).
- **Two-Layer ReDoS-Safe Regex Search (`mode: "regex"`)**: Layer 1 (`compileSafeRegex`) statically rejects non-string/empty/`> 200`-char/NUL patterns, backreferences, lookarounds, nested quantifiers and quantified alternations with outer repetition `max > 1`, adjacent variable-length quantifiers without an intervening mandatory fixed-length (`min === max >= 1`) atom, `> 8` variable-length quantifiers, `> 4` unbounded quantifiers, and oversized `{n,m}` repetitions (`> 50/100`), throwing coded `INVALID_REGEX`. Layer 2 offloads regex batch evaluation (`25` rows/batch) to an isolated `node:worker_threads` worker (`src/regex-worker.mjs`) started early alongside I/O and waited via `SharedArrayBuffer`/`Atomics.wait()` against `250 ms` (single-session) / `600 ms` (cross-session) warm budgets (`1500 ms` / `2000 ms` on the first cold worker isolate in a process): `worker.terminate()` hard-preempts backtracking inside the worker (`partial: true`) so regex backtracking cannot freeze the stdio MCP event loop, while preceding/interleaved synchronous SQLite operations and progressive sync checkpoints apply cooperative deadline checks (`busy_timeout` clamped down to `0 ms`, reserving ~50 ms for checkpoint commit).
- **Three Ranking Modes (`sort`)**:
  - `hybrid` (default): Combines normalized BM25 relevance (60%), step recency (32%), and role boost (`+0.12` for `USER_INPUT` / `PLANNER_RESPONSE`, `+0.08` for `ERROR_MESSAGE`), plus multi-branch and cross-session recency weights.
  - `recent`: Orders matches by `step_index DESC` (and session recency in cross-session search).
  - `relevance`: Orders matches by BM25 relevance (`bm25 ASC, step_index DESC`).

### 3. XML Boilerplate Stripping, `is_noise` Filtering & Hard 4096-Byte Cap

- **High-Signal Preservation & Denoised Indexing**: Schema v5 retains exact `raw_text` (`USER_INPUT` up to 16,000 chars without stripping XML tags, used by `transcript_read_steps` and `LENGTH(raw_text) AS chars`) and stores cleaned `fts_text` (up to 16,000 chars, or `NULL` when identical to `raw_text` and `''` when boilerplate-only) for `steps_fts`, FTS checks, non-system regex scans, and snippets. Linearly strips `<ADDITIONAL_METADATA>`, `<USER_SETTINGS>`, `<USER_SETTINGS_CHANGE>`, `<CONTEXT_SUMMARY>`, and trailing harness-injected `The following is a <SYSTEM_MESSAGE> not actually sent by the user. ... <SYSTEM_MESSAGE>...</SYSTEM_MESSAGE>` blocks outside `<USER_REQUEST>` while preserving literal tags pasted inside user requests, and marks `SYSTEM_MESSAGE`, `CHECKPOINT`, and anchored rehydration dumps with `is_noise = 1` (suppressed unless `include_system: true` or `role: "system"`).
- **Progressive Disclosure (`chars` & `around_step`)**: Every search hit, timeline entry, and read step includes integer `chars` (`LENGTH(raw_text)`), and `transcript_read_steps` supports contextual `around_step`/`window` reading in addition to explicit step ranges.
- **Exact Binary-Search Context Budget Enforcement**: All 4 tools (`transcript_list_sessions`, `transcript_search`, `transcript_read_steps`, `transcript_timeline`) share `fitPayloadToByteLimit(..., 4096)`, binary-searching text lengths for optimal 4KB byte utilization; for `sessions`, primary `workspaces` are preserved while slicing tail items rather than wiping all `workspaces` to `[]` (all outputs including errors strictly stay valid JSON `<= 4096` UTF-8 bytes).

---

## MCP Tools Reference

Registered in `mcp_config.json` as a local stdio MCP server (`node ${PLUGIN_ROOT}/src/mcp-server.mjs`), providing 4 **read-only, non-destructive, idempotent** tools (all marked `eager: true`):

### 1. `transcript_list_sessions`

List recent local Antigravity sessions sorted by modification time (`mtimeNs DESC`), with cleaned `first_prompt` previews, approximate step counts, and extracted `workspaces` hints (filtering out internal skill/plugin/cache paths and deprioritizing bare home directories). Streams up to `500` root entries via `opendirSync()` and reads metadata from at most `120` candidate transcripts within a `500 ms` cooperative deadline (head 64 KiB + tail 16 KiB plus a bounded `<= 2 MiB` middle scan for large `SYSTEM_MESSAGE`-headed sessions lacking `USER_INPUT` in head/tail, failing open on cap/deadline), hiding confirmed promptless internal `SYSTEM_MESSAGE` subagent/swarm sessions by default.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `limit` | `integer` | No | `10` | Maximum recent sessions to return (`1`–`30`) |
| `query` | `string` | No | — | Case-insensitive substring filter (`conversation_id`, `first_prompt`, or `workspaces`) |
| `workspace` | `string` | No | — | Case-insensitive substring filter matching `workspaces` |
| `include_empty` | `boolean` | No | `false` | Include sessions with `approx_steps === 0` and empty `first_prompt` |
| `include_subagents` | `boolean` | No | `false` | Include promptless internal subagent/swarm sessions starting with `SYSTEM_MESSAGE` (tagged `is_subagent: true`) |

### 2. `transcript_search`

Search a single conversation transcript (valid `conversation_id`) or across recent sessions using sentinel `"*"` (enforcing global Stage 1 → Stage 2 → Stage 3 FTS staging, skipping uncached cold files `> 25 MiB` via `skipped_large`, and honoring `3000 ms` FTS / `600 ms` warm (`2000 ms` first-cold-worker) regex deadlines).

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `conversation_id` | `string` | Yes | — | Conversation ID matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, or `"*"` for cross-session search |
| `query` | `string` | Yes | — | Search query (FTS5 keywords/CJK/explicit uppercase `OR`, or regex when `mode="regex"`) |
| `mode` | `string` | No | `"fts"` | Search mode: `"fts"` \| `"regex"` |
| `expand` | `boolean` | No | `true` | Enable CJK↔EN synonym expansion and relaxation on 0 hits (FTS mode) |
| `include_system` | `boolean` | No | `false` | Include `is_noise = 1` system, checkpoint, and rehydration noise steps |
| `role` | `string` | No | `"all"` | Role filter: `"all"` \| `"user"` \| `"assistant"` \| `"error"` \| `"tool"` \| `"system"` |
| `after_step` | `integer` | No | — | Inclusive lower bound (`step_index >= after_step`; single conversation only) |
| `before_step` | `integer` | No | — | Inclusive upper bound (`step_index <= before_step`; single conversation only) |
| `sort` | `string` | No | `"hybrid"` | Ranking mode: `"hybrid"` \| `"recent"` \| `"relevance"` |
| `limit` | `integer` | No | `8` | Maximum hits to return (`1`–`20`) |
| `max_sessions` | `integer` | No | `6` | Maximum recent sessions to scan when `conversation_id` is `"*"` (`1`–`15`) |
| `workspace` | `string` | No | — | Filter candidate sessions by workspace substring when `conversation_id` is `"*"` |

### 3. `transcript_read_steps`

Read raw step contents, `chars` sizes, and referenced file lists using either an explicit range (`start_step`..`end_step`) or a contextual window (`around_step` ± `window`). Range and window parameters are strictly mutually exclusive. Returns at most `50` steps per call (`truncated: true` + `next_step` when paginated).

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `conversation_id` | `string` | Yes | — | Conversation ID (`"*"` is rejected) |
| `start_step` | `integer` | No* | — | Inclusive start step (`>= 0`; requires `end_step`, mutually exclusive with `around_step`/`window`) |
| `end_step` | `integer` | No* | — | Inclusive end step (`>= start_step`; requires `start_step`, mutually exclusive with `around_step`/`window`) |
| `around_step` | `integer` | No* | — | Center step for contextual window reading (`>= 0`; mutually exclusive with `start_step`/`end_step`) |
| `window` | `integer` | No | `2` | Steps before and after `around_step` (`0`–`10`; valid only with `around_step`) |
| `max_chars` | `integer` | No | `3200` | Character budget (`200`–`3800`); long steps are truncated fairly |

> \* Provide EITHER `start_step` + `end_step`, OR `around_step` (with optional `window`).

### 4. `transcript_timeline`

Inspect recent denoised conversation entries (user messages, referenced files, or all key events) with `chars` sizes in reverse chronological order to locate relevant `step_index` ranges quickly.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `conversation_id` | `string` | Yes | — | Conversation ID (`"*"` is rejected) |
| `kind` | `string` | No | `"all"` | Entry filter: `"all"` \| `"user"` \| `"files"` |
| `limit` | `integer` | No | `20` | Maximum entries to return (`1`–`50`) |
| `include_system` | `boolean` | No | `false` | Include `is_noise = 1` system, checkpoint, and rehydration noise steps |

---

## Prerequisites & Security/Privacy Posture

### Prerequisites

1. **Node.js ≥ 22.17.0** (uses built-in unflagged `node:sqlite` `DatabaseSync` with FTS5; **zero external npm dependencies**).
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
- `AGY_TRANSCRIPT_CACHE_MAX_MB`: overrides the LRU cache disk limit in MiB (default `256`; `0` disables byte cap).
- `AGY_TRANSCRIPT_CACHE_MAX_FILES`: overrides the LRU cache database count limit (default `100`; `0` disables file count cap).

### Security Commitments

- **Path Traversal & Symlink Containment**: Rejects `/`, `\`, `..`, `%`, `:`, whitespace, NUL bytes, leading/trailing `.`, Windows reserved device names (`CON`/`NUL`/`COM1`, etc.), and >128-char IDs; walks `<conversation_id>/.system_generated/logs` segment by segment with `lstatSync()` binding directory `dev`/`ino` identities and exact `realpathSync` containment inside `brain/`; opens with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` + `fstat` `dev`/`ino` verification on POSIX (preventing symlinks and FIFO/named-pipe blocking; on Windows, where `O_NOFOLLOW`/`O_NONBLOCK` are absent, narrows reparse-point TOCTOU via pre-open `lstatSync`, exact `realpathSync`, and post-open `lstatSync`/`fstatSync` `dev`/`ino` re-verification), and blocks `cache/` from overlapping `brain/`.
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

The installer checks Node.js ≥ 22.17.0 and `node:sqlite` FTS5 availability, stages runtime files into a temporary sibling directory, verifies `plugin.json`, `mcp_config.json` (all 4 `eager: true` tools), and all runtime modules, re-verifies target ownership around the swap, and atomically swaps into `~/.gemini/config/plugins/agy-transcript-search/` — verifying the installed target before deleting the backup and rolling back on failure (excluding `.git/`, `.github/`, `test/`, `scripts/`, `node_modules/`, symlinks, and any `.jsonl`/`.sqlite*`/`.db` artifacts). Supports `--target-dir <dir>` or `npm run install-plugin`.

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

# Changelog

All notable changes to `agy-context` (and its predecessors `agy-transcript-search` and `agy-context-guard`) are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.1] - 2026-12-23

### Added

- **Asymmetric Embedding Parameters & Model Hygiene (`src/core/config.mjs`, `src/semantic/provider.mjs`, `src/semantic/query-cache.mjs`, `src/semantic/vector.mjs`, `src/semantic/warmup.mjs`, `scripts/warmup-embeddings.mjs`)**:
  - Added optional `embeddingQueryInputType` / `AGY_CONTEXT_EMBEDDING_QUERY_INPUT_TYPE`, `embeddingPassageInputType` / `AGY_CONTEXT_EMBEDDING_PASSAGE_INPUT_TYPE`, and `embeddingTruncate` / `AGY_CONTEXT_EMBEDDING_TRUNCATE` passthrough for OpenAI-compatible/NIM endpoints (omitted when unset or overridden with empty env vars; isolated in query cache keys and endpoint scopes; surfaced by `--doctor` when configured).
  - Added `--prune-other-models` (`pruneOtherModels`) to remove cached vectors and stale `embedding_endpoint:*` metadata rows from other models atomically, plus `stale_model_rows` reporting in `--dry-run`.
- **Semantic Hybrid Defaults & Offline Warmup (`9cfddde`, `794e34f`)**:
  - Added `config.local.json` support (env overrides take precedence, API keys stay env-only), foreign `PLUGIN_DATA` ignoring, auto-hybrid default mode, MRL `embeddingDimensions`, `embeddingQueryInstruction`, RRF hybrid bonus, and `scripts/warmup-embeddings.mjs`.
- **Context Guard Sweet-Spot Latch (`2443877`, `ac19df3`)**:
  - Locked `150k` sweet-spot stop prompt across transcript wipes, set `ctx_sessions`/`ctx_timeline` lazy, and slimmed bundled `rules/AGENTS.md`.

### Fixed

- Fixed `RangeError [ERR_OUT_OF_RANGE]` on `node:sqlite` `.run()` when FTS5 `contentless_delete=1` internal shadow rows (`steps_fts_data`) leave SQLite connection-level `sqlite3_last_insert_rowid() > Number.MAX_SAFE_INTEGER` (`2^53 - 1`), by routing `index.sqlite` write statements through `prepareWrite` (`stmt.setReadBigInts(true)`).
- Honored `embeddingTimeoutMs` inside search deadlines and switched Windows inode identity comparisons to `bigint` (`d5d8d4b`).
- Hardened `normalizeEndpointScope` by URL-encoding `passage_input_type` and `truncate` with `encodeURIComponent` to prevent delimiter collisions (preserving identical hashes for standard alphanumeric tokens).
- Isolated HTTP `422` multi-item warmup batches via single-item fallback (while skipping `422` inline batches cleanly in online hybrid search with `partial: true`), stopped warmup immediately on fatal errors (`400`/`401`/`402`/`403`/`EMBEDDING_DIMENSION_MISMATCH`) including inside the `422` single-item fallback loop, and aborted on cross-batch dimension drift when `dimensions` is unset.

### Changed

- Optimized `syncConversationSteps` (`src/index/sync.mjs`) to only run `DELETE FROM step_embeddings` and `DELETE FROM steps_fts` when updating an existing `(conversation_id, step_index)`, avoiding unnecessary delete tombstones and extra FTS5 write I/O on brand-new step inserts.
- Unified `README.en.md`, `scripts/check.mjs`, root `AGENTS.md`, and `<= 400` LOC test splits (`ec51362`).

## [2.0.0] - 2026-12-07

### Added

- **Unified Plugin Identity & Modular Architecture (`agy-context`)**:
  - Merged `agy-transcript-search` and `agy-context-guard` into a single zero-dependency plugin (`src/core/*`, `src/index/*`, `src/search/*`, `src/semantic/*`, `src/guard/*`, `src/mcp/*`), keeping every runtime module `<= 400` lines and `node >= 22.17.0` built-ins only.
  - Added bundled plain-Markdown rule [`rules/AGENTS.md`](./rules/AGENTS.md), recovery workflow skill [`skills/context-recovery/SKILL.md`](./skills/context-recovery/SKILL.md), and `hooks.json` (`PreInvocation` -> resolves `AGY_PLUGIN_ROOT` -> `PLUGIN_ROOT` -> `~/.gemini/config/plugins/agy-context` without cwd `.` fallback when unset to invoke `src/guard/cli.mjs`).
- **Dual-Root Full Catalog & Unified Schema v2 Store (`src/index/db.mjs`, `src/index/catalog.mjs`, `src/index/sync.mjs`, `src/core/sqlite.mjs`)**:
  - Indexed both Antigravity Desktop (`~/.gemini/antigravity/brain`) and CLI (`~/.gemini/antigravity-cli/brain`) sessions without the legacy 500-entry truncation limit.
  - Consolidated per-conversation SQLite caches into unified `<dataDir>/index.sqlite` Schema v2 (`sessions` with single-pass SHA-256 hashing tracking per-record `lastRecordHashHex` vs consumed `runningHash` over `0..indexed_offset` and `EMPTY_SHA256` for 0-byte logs, full session metadata refresh on source switch, `probeHeadTailMeta` short-read detection, `steps`, contentless `steps_fts` with `content='', contentless_delete=1`, and `step_embeddings` with `FOREIGN KEY(step_id) REFERENCES steps(id) ON DELETE CASCADE`), full `inspectSchemaState` validation (every column across all tables, non-partial `partial = 0` indexes, genuine virtual FTS5 `steps_fts` verification via `CREATE VIRTUAL TABLE ... USING fts5` + live `MATCH` probe with `contentless_delete=1`/`unicode61`/`raw_text`/`cjk_bigrams`, and FK constraints), clean v1->v2 drop & rebuild inside `BEGIN IMMEDIATE`, `UNSUPPORTED_SCHEMA_VERSION` refusal for non-`'1'`/non-`'2'` schema tags, `PRAGMA busy_timeout` applied first, serialized PID/token-locked corrupt DB recovery (`recoverCorruptDbSafely` reaping provably dead locks via `.reap` without stealing live-PID locks, guarding lock cleanup by verified `(dev, ino)`, tolerating busy old backups, and retaining at most 1 recent `.corrupt-*` backup), in-scope preferred-root protection (`source: 'cli'` stays unblocked when `desktop` is out of scope), 200-step batch commits with `BEGIN IMMEDIATE` full-tuple concurrency re-checks, and non-destructive LRU step pruning (`PRAGMA wal_checkpoint(TRUNCATE)` busy-check + `PRAGMA incremental_vacuum(2000)`) keeping `sessions` rows intact.
- **Upgraded MCP Tools (`ctx_sessions`, `ctx_search`, `ctx_read`, `ctx_timeline`)**:
  - Added `source` (`all|desktop|cli`), `since`, and `exclude_conversation_id` filters plus `limit` up to `50` in `ctx_sessions`, preserving catalog rows on `ENOENT`/partial roots.
  - Added `conversation_ids` batch array (`1`–`15` IDs), `exclude_conversation_id`, strict SQL `sessions.source_root` isolation, hard `2000`-row / `2,000,000`-char regex scan ceilings (`partial: true`, no first-row exemption, NUL-safe `chars`), `25 MiB` wildcard `"*"` cold-session guard, and global cross-session BM25 IDF in `ctx_search`, plus empty character-class (`[]`, `[^]`) rejection in `compileSafeRegex`.
  - Added batch `steps` (`1`–`20`) and `ranges` (`1`–`10`) selection modes, `role`, `include_system`, strict SQL `source` isolation, `partial`/`timed_out`/`skipped_large` propagation, and `clean_user` (default `true`) to `ctx_read`.
  - Added `checkpoints` kind, strict `source` isolation, `partial`/`timed_out`/`skipped_large` propagation, and `after_step`/`before_step` bounds to `ctx_timeline`.
  - Added `sanitizeIdentifierEcho` restricting `Unexpected argument`, `Unknown tool`, and `Method not found` echoes to allowlisted identifiers (`[redacted]` otherwise) and `sanitizeErrorMessage` redacting known host OS, UNC (`\\...`, `\\?\UNC\...`, `//...` incl. delimiter/boundary-stopped spaced trailing segments), home/temp/cwd bases, `~user`/`~/...`, relative (`./...`, `../...`), and quoted path patterns to `[path]` (caveat: unquoted extensionless filenames >8 words or hitting prose stopwords, unquoted `.ext` filenames >12 words or hitting stop tokens, embedded quotes, or spaced custom-root paths may only be partially redacted), wrapping serialized MCP tool payload `content[0].text` in `<= 4096` UTF-8 bytes while sanitizing outer JSON-RPC error envelopes, plus strict `--doctor` `inspectSchemaState` structural/index validation (`schema_ok: false` on `LEGACY_SCHEMA_NEEDS_REBUILD`, `CORRUPT_OR_INCOMPLETE_SCHEMA`, and `SQLITE_BUSY`) on `src/mcp/server.mjs` and `scripts/install.mjs`.
- **Optional Local Semantic & Hybrid RRF Search (`src/semantic/provider.mjs`, `src/semantic/vector.mjs`)**:
  - Added `mode: "semantic"` and `mode: "hybrid"` (RRF fusion `k=60`, graceful FTS5 fallback when unconfigured, `SEMANTIC_NOT_CONFIGURED` in strict semantic mode).
  - Enforced strict loopback SSRF guard (`127.0.0.1`, `::1`, `[::1]`, `localhost`) with pre-connect IP/DNS resolution, loopback-pinned `node:http`/`node:https` connecting directly to verified loopback IPs with preserved `Host` header, 3xx redirect blocking (`EMBEDDING_REQUEST_FAILED`), mid-body `EMBEDDING_TIMEOUT` handling, `2 MiB` response byte limit, and `REMOTE_HTTPS_REQUIRED` when `AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING='1'` is set with non-loopback `http://`.
  - Supported OpenAI `/v1/embeddings` and Ollama `/api/embeddings` (`embed` / `embeddings`) with hard `2000`-row / `2,000,000`-char candidate scan ceilings (no first-row exemption, NUL-safe `CAST(raw_text AS BLOB)` accounting), `Float32Array` BLOB persistence, strict `sessions.source_root` isolation, and live `(id, conversation_id, step_index)` + `raw_text` SHA-256 verification inside `BEGIN IMMEDIATE` before persisting/scoring.
- **Built-In Context Guard Hook (`src/guard/state.mjs`, `notify.mjs`, `rehydrate.mjs`, `cli.mjs`)**:
  - Isolated `<dataDir>/guard.sqlite` state store with read-only schema fast check on `openGuardDb`, `BEGIN IMMEDIATE` inode-aware CAS (`source_file`, `source_dev`, `source_ino`, checkpoint/offset/SHA-256) and non-regressing persistence, write-grace deadline re-checks, bounded streaming fd reads under `AGY_CONTEXT_GUARD_BUDGET_MS` (`EMPTY_SHA256` on 0-byte scans), `openTranscriptFileSafe` brain-root/ID containment, and one-time read fallback from legacy `<dataDir>/state/<cid>.json`.
  - Ported lean post-compaction rehydration (`<= 12,000` UTF-8 bytes, paths sanitized via `sanitizeDisplayPath` stripping CR/LF/ANSI/controls/bidi overrides/zero-width & invisible format chars/Unicode tag block chars/`U+2028`/`U+2029`/backticks, zero `systemMessage.metadata` property), stale checkpoint suppression, `150k`/`280k`/`400k` watermark alerts, `>= 2` multi-compaction alerts & timeline slimming, heuristic SQL catalog matching + bounded scan fallback verified via fd `max_step` epoch and workspace checks (up to 4 hops, labeled `heuristic pre-branch`; no verified parent-ID lineage index), `O_NOFOLLOW` `reanchor.local.md` override + neutral default, and v1+v2 marker idempotency.
- **Migration, Sync Verification & Hygiene Tooling (`scripts/install.mjs`, `uninstall.mjs`, `verify-sync.mjs`, `privacy-scan.mjs`)**:
  - Added `--retire-legacy` to `scripts/install.mjs` to safely remove verified legacy `agy-transcript-search` and `agy-context-guard` plugin installations without touching `config.json`.
  - Added `scripts/verify-sync.mjs` (`npm run check`) for syntax, version parity, 4 eager tools, rule/skill frontmatter rules, `hooks.json` no-cwd checks, and 400-line module enforcement.
  - Updated `scripts/uninstall.mjs --purge-data` to purge `index.sqlite*` and `guard.sqlite*` prefix artifacts (including `.corrupt-*` backups and `.quarantine.lock*` files) while preserving `<dataDir>/reanchor.local.md` unless `--purge-local-override` is specified.

### Changed

- Renamed MCP server key in `mcp_config.json` to `ctx` and standardized tool names to `ctx_sessions`, `ctx_search`, `ctx_read`, and `ctx_timeline`.
- Consolidated runtime environment variables under `AGY_CONTEXT_*` (`AGY_CONTEXT_BRAIN_DIR`, `AGY_CONTEXT_DATA_DIR`, `AGY_CONTEXT_CACHE_MAX_MB`, `AGY_CONTEXT_GUARD_BUDGET_MS`, `AGY_CONTEXT_NO_NOTIFY`, `AGY_CONTEXT_EMBEDDING_*`, `AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING`).
- Slimmed static regex pre-check into `src/search/regex-guard.mjs` paired with off-thread worker preemption in `src/search/regex-worker.mjs`.

### Removed

- Removed legacy `transcript_*` MCP tool names (`transcript_list_sessions`, `transcript_search`, `transcript_read_steps`, `transcript_timeline`).
- Removed legacy flat `src/*.mjs` modules and per-session `<dataDir>/cache/*.sqlite` storage layout.

## [1.2.0] - 2026-12-06

### Added

- **Automatic LRU Cache Garbage Collector (`src/cache-gc.mjs`)**:
  - Added `pruneCacheDir()`, `maybePruneCacheDir()`, `touchCacheDbLru()`, and `resolveCachePruneLimits()` with defaults of `256 MiB` (`AGY_TRANSCRIPT_CACHE_MAX_MB`) and `100` DB files (`AGY_TRANSCRIPT_CACHE_MAX_FILES`), throttled per cache dir, bounded by active deadlines, protecting all DBs synced in the same `searchAcrossSessions()` request (`protectedDbPaths`), verifying plugin ownership and `BEGIN EXCLUSIVE` before unlinking down to `85%` of limits while ignoring foreign/busy SQLite DBs and symlinks.
- **Subagent Filtering & Promptless Noise Hygiene (`src/sessions.mjs`, `src/tools.mjs`, `src/extractor.mjs`)**:
  - Added `include_subagents` (default `false`) to `transcript_list_sessions` and `searchAcrossSessions()` to exclude confirmed promptless internal subagent/swarm sessions starting with `SYSTEM_MESSAGE`.
  - Extended `cleanUserPromptText()`, `extractReferencedFiles()`, and `extractMetadataHeaderWorkspaces()` to handle `<USER_SETTINGS_CHANGE>`, nested `<SYSTEM_MESSAGE>`, balanced/sibling `<USER_REQUEST>` blocks, and trailing harness `SYSTEM_MESSAGE` blocks cleanly.
  - Filtered internal skill/cache/plugin paths from `workspaces`, trimmed intra-project `.agents`/`.venv` subpaths back to project root, and deprioritized bare home directories when deeper project paths exist.

### Changed

- **Schema v5 Contentless FTS5 Storage & Adaptive `CROSS JOIN` Query Plan (`src/store.mjs`)**:
  - Switched `steps_fts` to `content='', contentless_delete=1`, stored `NULL` in `steps.fts_text` when identical to `raw_text`, and ran `VACUUM` + `PRAGMA wal_checkpoint(TRUNCATE)` on full rebuilds.
  - Added `steps_fts CROSS JOIN steps s` for wide queries while preserving indexed `JOIN` for narrow step ranges.
- **Exact Binary-Search 4KB Packing & Multi-Branch Relaxation (`src/tools.mjs`, `src/tokenizer.mjs`)**:
  - Upgraded `fitPayloadToByteLimit()` with snapshot-based binary search and enhanced `buildRelaxedQueryPlan()` for multi-unit `OR` queries and stopword filtering.
- **Release Alignment (`package.json`, `plugin.json`, `src/mcp-server.mjs`, `scripts/install.mjs`, `.github/workflows/ci.yml`, docs)**:
  - Raised minimum `engines.node` and CI floor to `>=22.17.0`.

## [1.1.0] - 2026-12-06

### Added

- **Recent Session Discovery (`src/sessions.mjs`, `transcript_list_sessions`)**: Added `listRecentSessions()` and `transcript_list_sessions`.
- **Cross-Session Search (`conversation_id: "*"`)**: Added `searchAcrossSessions()` with `25 MiB` cold-file guard and global 3-stage FTS staging.
- **Explicit `OR`, Bidirectional CJK↔EN Synonym Expansion & 0-Hit Relaxation (`src/synonyms.mjs`, `src/tokenizer.mjs`, `src/store.mjs`)**: Added 116 bidirectional CJK↔EN clusters and 3-stage fallback.
- **Two-Layer ReDoS-Safe Regex Mode (`mode: "regex"`)**: Added static `compileSafeRegex()` plus off-thread `node:worker_threads` preemption.
- **Contextual Window Reading & Progressive `chars` Disclosure**: Added `around_step`/`window` and `chars` lengths across outputs.

### Changed

- **Schema v4, `fts_text`, XML Boilerplate Stripping & `is_noise` Suppression**.
- **Hard 4096-Byte Trimming, Installer Hardening & Node >= 22.13.0 Alignment**.

## [1.0.1] - 2026-12-06

### Fixed

- **Node 22 CI & Stdio Test Compatibility**, **Katakana Long-Vowel Mark Indexing**, **Installer Checkout & APFS Case-Alias Isolation**, and **Parser Error Propagation, Metadata Budgeting & MCP Lifecycle Hardening**.

## [1.0.0] - 2026-12-06

### Added

- **Zero-Dependency Local Stdio MCP Server (`src/mcp-server.mjs`)**, **Incremental Byte-Offset SQLite FTS5 Indexer (`src/store.mjs`, `src/extractor.mjs`)**, **Bilingual CJK + English Search & Hybrid Ranking**, **Hardened Path & Permission Guards (`src/paths.mjs`)**, and **Cross-Platform Packaging, Privacy Scan & Test Suite**.

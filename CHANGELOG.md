# Changelog

All notable changes to `agy-transcript-search` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.0] - 2026-12-06

### Added

- **Automatic LRU Cache Garbage Collector (`src/cache-gc.mjs`)**:
  - Added `pruneCacheDir()`, `maybePruneCacheDir()`, `touchCacheDbLru()`, and `resolveCachePruneLimits()` with defaults of `256 MiB` (`AGY_TRANSCRIPT_CACHE_MAX_MB`) and `100` DB files (`AGY_TRANSCRIPT_CACHE_MAX_FILES`), throttled to `5 minutes` per cache dir (plus 60s warm-hit `utimesSync` recency updates on cache `.sqlite` files only), bounded by active deadlines, protecting all DBs synced in the same `searchAcrossSessions()` request (`protectedDbPaths`), scanning stat-only (`mtimeNs`) first and lazily verifying plugin ownership (`meta`/`steps` schemas, `cjk_bigrams` FTS5 table, valid `schema_version`/`source_file`/`plugin_id`), switching to `PRAGMA locking_mode=EXCLUSIVE` + `PRAGMA journal_mode=DELETE` and `BEGIN EXCLUSIVE` to reject active WAL readers and writers before unlinking down to `85%` of limits while ignoring foreign/busy SQLite DBs and symlinks and enforcing `assertCacheOutsideBrainDir()`.
- **Subagent Filtering & Promptless Noise Hygiene (`src/sessions.mjs`, `src/tools.mjs`, `src/extractor.mjs`)**:
  - Added `include_subagents` (default `false`) to `transcript_list_sessions` and `searchAcrossSessions()` to exclude confirmed promptless internal subagent/swarm sessions starting with `SYSTEM_MESSAGE` (scanning `tailRecords`, `> 64 KiB` first-line partial metadata, and up to `2 MiB` bounded middle slices, failing open on cap/deadline) while keeping `PLANNER_RESPONSE`-only sessions intact; bumped `MAX_SESSIONS_SCAN` from `80` to `120`.
  - Extended `cleanUserPromptText()`, `extractReferencedFiles()`, and `extractMetadataHeaderWorkspaces()` to handle `<USER_SETTINGS_CHANGE>`, nested `<SYSTEM_MESSAGE>`, balanced/sibling `<USER_REQUEST>` blocks, and harness-injected `The following is a <SYSTEM_MESSAGE> not actually sent by the user. ... <SYSTEM_MESSAGE>...</SYSTEM_MESSAGE>` blocks cleanly.
  - Filtered home `.agents/skills`, `.gemini/cache`, `.gemini/config/skills`, `.gemini/config/plugins/*/skills` (including relative explicit paths), and inferred `.gemini/config/{plugins,rules}` from `workspaces`, trimmed intra-project `.agents`/`.venv` subpaths back to project root, and deprioritized bare home directories when deeper project paths exist.

### Changed

- **Schema v5 Contentless FTS5 Storage & Adaptive `CROSS JOIN` Query Plan (`src/store.mjs`)**:
  - Bumped `SCHEMA_VERSION` to `'5'`, switched `steps_fts` to `content='', contentless_delete=1`, stored `NULL` in `steps.fts_text` when identical to `raw_text` (preserving `''` when boilerplate-only and projecting `COALESCE(s.fts_text, s.raw_text)` in SQL), and ran `VACUUM` + `PRAGMA wal_checkpoint(TRUNCATE)` once full rebuilds (or resumed `vacuum_pending` partial rebuilds) finish so fresh and upgraded caches reclaim free pages cleanly.
  - Fixed SQLite query-plan inversion via `steps_fts CROSS JOIN steps s ON s.step_index = steps_fts.rowid` for wide/full-conversation queries while preserving indexed `JOIN` for narrow `after_step`/`before_step` ranges (`<= 1000` steps), and eliminated redundant per-branch `step_index` queries when all branch rows are already fetched.
  - Skipped redundant `DROP`/`VACUUM` on brand-new empty cache databases and redundant WAL pragma setup on handed-off handles, raised cross-session FTS budget to `5000 ms` (reserving `250 ms` for post-sync querying), and raised cold regex worker boot/first-query budgets to `1500 ms` (single-session) / `2000 ms` (cross-session & boot timeout) while keeping warm budgets at `250 ms` / `600 ms`.
- **Exact Binary-Search 4KB Packing & Multi-Branch Relaxation (`src/tools.mjs`, `src/tokenizer.mjs`)**:
  - Upgraded `fitPayloadToByteLimit()` with snapshot-based binary search (`binarySearchTextMaxLen`), reclaiming remaining bytes after Phase 5 item slicing and preserving primary `workspaces` on `sessions`.
  - Enhanced `buildRelaxedQueryPlan()` to flatten multi-unit `OR` queries as well as single-branch queries, deduplicate case-insensitively across outer punctuation, filter common EN/CJK stopwords when non-stopword units remain, and propagate `branches_truncated: true` when relaxed branches exceed 8.
- **Release Alignment (`package.json`, `plugin.json`, `src/mcp-server.mjs`, `scripts/install.mjs`, `.github/workflows/ci.yml`, docs)**:
  - Bumped version to `1.2.0`, raised minimum `engines.node` and CI floor to `>=22.17.0` (built-in `node:sqlite` `SQLITE_ENABLE_FTS5` plus `libuv 1.51.0` fixing Windows `lstat`/`fstat` volume serial consistency), probed `content='', contentless_delete=1` in `scripts/install.mjs`, added `src/cache-gc.mjs` + `22.17.0` CI coverage, and updated `README.md`, `README_EN.md`, and `SECURITY.md`.

## [1.1.0] - 2026-12-06

### Added

- **Recent Session Discovery (`src/sessions.mjs`, `transcript_list_sessions`)**:
  - Added read-only `listRecentSessions()` and MCP tool `transcript_list_sessions` (`eager: true` in `mcp_config.json`) streaming root entries via `opendirSync()` (examining at most `500` directory entries and reading up to `80` recent sessions within a `500 ms` cooperative deadline via `openTranscriptReadOnly`, 64 KiB head + 16 KiB tail reads plus `> 64 KiB` single-line partial metadata extraction), returning cleaned `first_prompt` previews, `approx_steps`, `size_bytes`, `started_at`, `updated_at`, and deduplicated `workspaces` hints with `limit` (`1`–`30`), `query`, `workspace`, and `include_empty` filters.
- **Cross-Session Search (`conversation_id: "*"`)**:
  - Added `searchAcrossSessions()` in `src/store.mjs` and isolated sentinel `"*"` dispatch inside `validateAndRunSearch()` (`src/tools.mjs`) while keeping `validateConversationId('*')` strict in `src/paths.mjs`.
  - Scans up to `max_sessions` (`1`–`15`, default `6`, optional `workspace` filter), enforces the `25 MiB` cold-file guard on the opened `fd` (`skipped_large` without creating 0-byte `.sqlite` files), uses cooperative `3000 ms` (FTS) / `600 ms` warm (`1000 ms` first-cold-worker) regex deadlines with progressive sync checkpointing (`partial: true`), preserves global Stage 1 → Stage 2 → Stage 3 FTS staging across sessions, and tags hits with `conversation_id`.
- **Explicit `OR`, Bidirectional CJK↔EN Synonym Expansion & 0-Hit Relaxation (`src/synonyms.mjs`, `src/tokenizer.mjs`, `src/store.mjs`)**:
  - Added balanced/escaped quote-aware `parseSearchQueryPlan()` splitting standalone uppercase `OR` outside balanced quotes into up to `8` deduplicated FTS5 branches (flagging `branches_truncated: true` when capped, with normalized `+15% * (matchedBranches - 1)` multi-branch boost) while preserving lowercase `or`, quoted `"a OR b"`, and literal `"NOT AND OR"`.
  - Added 116 bidirectional CJK↔EN software/DevOps/MCP/Antigravity synonym clusters (`expandTermSynonyms`, `buildExpandedQueryPlan`, capped at 4 alts/term and 24 clauses) and `buildRelaxedQueryPlan()` for automatic 3-stage fallback (`exact` → `expanded` → `relaxed`, returning `match_mode: "exact"` if all stages find 0 hits).
- **Two-Layer ReDoS-Safe Regex Mode (`mode: "regex"`, `src/tokenizer.mjs`, `src/regex-worker.mjs`, `src/store.mjs`)**:
  - Added linear static `compileSafeRegex()` (`<= 200` chars, rejecting backreferences, lookarounds, nested quantifiers/quantified alternations with repetition `max > 1`, adjacent variable-length quantifiers without an intervening fixed-length atom, `> 8` variable-length / `> 4` unbounded quantifiers, and oversized `{n,m}` repetitions with `INVALID_REGEX`), paired with off-thread `node:worker_threads` hard regex preemption (`src/regex-worker.mjs` + `SharedArrayBuffer`/`Atomics.wait()` + `worker.terminate()`) and cooperative SQLite/progressive-sync deadline checks (`250 ms` warm / `750 ms` first cold worker single-session; `600 ms` warm / `1000 ms` cross-session, `partial: true`).
- **Contextual Window Reading & Progressive `chars` Disclosure**:
  - Added `around_step` + `window` (`0`–`10`, default `2`) to `transcript_read_steps` (strictly mutually exclusive with `start_step`/`end_step`), and added `chars` (`LENGTH(raw_text)`) on all hits, timeline entries, and read steps.

### Changed

- **Schema v4, `fts_text`, XML Boilerplate Stripping & `is_noise` Suppression (`src/extractor.mjs`, `src/store.mjs`)**:
  - Bumped `SCHEMA_VERSION` to `'4'` with dedicated `steps.fts_text` and `steps.is_noise` columns (keeping `steps.raw_text` intact), added `cleanUserPromptText()` using linear `indexOf` scanning to strip outer `<ADDITIONAL_METADATA>`, `<USER_SETTINGS>`, `<CONTEXT_SUMMARY>` and unwrap `<USER_REQUEST>` (preserving literal tags inside user prompts) before 16,000-char truncation, and added anchored `is_noise` suppression (`include_system: false` default) across search and timeline.
- **Hard 4096-Byte Trimming, Installer Hardening & Node >= 22.13.0 Alignment (`src/tools.mjs`, `src/mcp-server.mjs`, `scripts/install.mjs`, `package.json`, manifests & docs)**:
  - Extended `fitPayloadToByteLimit()` to support `sessions[].first_prompt`, `workspaces`, and `expanded_terms` (`maxBytes >= 128`), standardized coded `INVALID_ARGUMENT` / `INVALID_REGEX` validation with safe-integer bounds, bumped version to `1.1.0` and `engines.node` to `>=22.13.0` for unflagged `node:sqlite`, hardened `scripts/install.mjs` swap ownership/post-swap verification before backup cleanup and strict 4-tool `eager: true` `mcp_config.json` validation, and updated `README.md`, `README_EN.md`, and `SECURITY.md`.

## [1.0.1] - 2026-12-06

### Fixed

- **Node 22 CI & Stdio Test Compatibility (`test/mcp-stdio.test.mjs`)**: Filtered Node 22's companion `(Use \`<bin> --trace-warnings ...\` to show where the warning was created)` hint line when `ExperimentalWarning: SQLite` is emitted on stderr.
- **Katakana Long-Vowel Mark Indexing (`src/tokenizer.mjs`, `src/store.mjs`)**: Included `U+30FC` (`ー`) and `U+FF70` (`ｰ`) in `CJK_RUN_RE` and bumped `SCHEMA_VERSION` to `'3'` so Katakana words such as `コーヒー` / `サーバー` stay contiguous instead of breaking into non-adjacent fragments.
- **Installer Checkout & APFS Case-Alias Isolation (`scripts/install.mjs`, `src/paths.mjs`)**: Blocked installing over directories containing `.git` or overlapping repository `dev`/`ino` identities, and upgraded `assertCacheOutsideBrainDir()` with ancestor `dev`/`ino` checks so case-insensitive APFS aliases cannot bypass `cache/` vs `brain/` isolation.
- **Parser Error Propagation, Metadata Budgeting & MCP Lifecycle Hardening (`src/extractor.mjs`, `src/tools.mjs`, `src/mcp-server.mjs`)**: Moved `onRecord()` outside JSON parse error recovery in `parseJsonlFd()`, bounded `source`/`type`/`created_at` metadata fields so `transcript_read_steps` pagination always advances, rejected `null`/non-integer JSON-RPC IDs (`-32600`), guarded `notifications/initialized` and pre-init/post-`2025-06-18` batches (`2025-11-25`), and sharpened post-`/compact` tool descriptions.

## [1.0.0] - 2026-12-06

### Added

- **Zero-Dependency Local Stdio MCP Server (`src/mcp-server.mjs`)**:
  - Implements JSON-RPC 2.0 over stdio (`initialize`, `notifications/initialized`, `notifications/cancelled`, `ping`, `tools/list`, `tools/call`) with zero third-party npm dependencies, initialization-state enforcement (`-32002` before `initialize`), `2025-06-18` batch guard, and capped error echo labels.
  - Exposes 3 read-only, idempotent tools: `transcript_search`, `transcript_read_steps` (capped at 50 steps/call with `next_step` pagination), and `transcript_timeline`.
  - Enforces a hard `<= 4096` UTF-8 byte ceiling (`MAX_RESPONSE_BYTES`) across every tool response and error payload (`content[0].text`) without ever producing truncated invalid JSON.
- **Incremental Byte-Offset SQLite FTS5 Indexer (`src/store.mjs`, `src/extractor.mjs`)**:
  - Reads Antigravity conversation transcripts strictly read-only (`transcript_full.jsonl` primary, `transcript.jsonl` fallback) using `O_NOFOLLOW`, `fstat` `dev`/`ino` verification, and 256 KiB chunked `parseJsonlFd` streaming.
  - Appends only newly written complete JSONL lines from saved `byte_offset`, protects against incomplete trailing writes, and automatically rebuilds the per-conversation SQLite cache (`schema_version: '2'`) on log truncation/shrink, replacement (`dev`/`ino`/`prefix_sha256` mismatch), same-size `mtimeNs` edits, or source switches between `transcript.jsonl` and `transcript_full.jsonl`.
  - Compresses noisy `GENERIC` / `SYSTEM_MESSAGE` / `CHECKPOINT` payloads while preserving high-signal `USER_INPUT`, `PLANNER_RESPONSE`, `ERROR_MESSAGE`, and referenced file paths.
- **Bilingual CJK + English Search & Hybrid Ranking (`src/tokenizer.mjs`, `src/store.mjs`)**:
  - Combines CJK-boundary-segmented FTS5 `unicode61` exact matching (supporting no-space mixed CJK+ASCII, code identifiers, error codes, and file paths) with overlapping CJK 2-grams (`Han`, `Hiragana`, `Katakana`, `Hangul`) and `INSTR()` checks for single chars and runs `>= 3`.
  - Supports `sort`: `hybrid` (BM25 relevance + recency + role boost), `recent`, and `relevance`, plus role (`assistant` excludes `GENERIC` tool dumps) and step-range filters.
- **Hardened Path & Permission Guards (`src/paths.mjs`)**:
  - Strict `conversation_id` regex validation (including Windows reserved names and trailing `.`), segment-by-segment `lstatSync` symlink rejection, `realpathSync` containment checks inside `brain/`, cache/brain overlap rejection, and owner-only POSIX modes (`0o700` cache directory, `0o600` `.sqlite` files).
- **Cross-Platform Packaging, Privacy Scan & Test Suite**:
  - Added Antigravity plugin manifest (`plugin.json`), `mcp_config.json`, custom SVG logo (`assets/logo.svg`), staged atomic `scripts/install.mjs`, ownership-safe `scripts/uninstall.mjs [--purge-data]`, and `scripts/privacy-scan.mjs`.
  - Added `node:test` unit + stdio MCP E2E test suites, bilingual documentation (`README.md`, `README_EN.md`), security policy (`SECURITY.md`), and GitHub Actions CI matrix across Linux, macOS, and Windows on Node.js 22 & 24.

# AGY Context (`agy-context`)

[简体中文](./README.md) | [Security & Privacy](./SECURITY.md) | [Changelog](./CHANGELOG.md)

A **zero-dependency** unified memory and context-guard plugin (v2.0.1) for Antigravity, consolidating `agy-transcript-search` and `agy-context-guard` onto Node.js `>= 22.17.0` built-in APIs (`node:sqlite`, `node:worker_threads`, `node:fs`, `node:child_process`, and loopback-pinned `node:http` / `node:https`). It combines a local stdio MCP server (`ctx`) for full dual-root catalog discovery, bilingual FTS5 + ReDoS-safe regex + optional local semantic hybrid search, batch reading, and timelines with a fail-open `PreInvocation` hook for lean post-compaction rehydration (`<= 12,000` UTF-8 bytes), token watermark alerts, and heuristic fork history recovery.

---

## Architecture

```text
+-----------------------------------------------------------------------+
| Antigravity Desktop & CLI (Strictly Read-Only: O_RDONLY | O_NOFOLLOW)  |
|  ~/.gemini/antigravity/brain/<cid>/.system_generated/logs/            |
|  ~/.gemini/antigravity-cli/brain/<cid>/.system_generated/logs/        |
+-----------------------------------+-----------------------------------+
                                    |
          +-------------------------+-------------------------+
          v                                                   v
+-----------------------------------+       +-----------------------------------+
| Core Index & Search Pipeline      |       | PreInvocation Context Guard Hook  |
| src/core/* + src/index/*          |<------| src/guard/{cli,rehydrate,notify}  |
| src/search/*                      |  (1)  | -> guard.sqlite (isolated DB)     |
| -> index.sqlite (catalog + FTS5   |       | -> optional reanchor.local.md     |
|    + optional Float32Array vecs)  |       | -> 150k/280k/400k notices (macOS) |
+-----------------+-----------------+       +-----------------------------------+
                  |                                  (1) Heuristic SQL fork matching
                  | Optional (off by default; loopback SSRF)
                  v
+-----------------------------------+
| src/semantic/{provider,vector}    |
| 127.0.0.1 / ::1 / localhost       |
| OpenAI /v1/embeddings | Ollama    |
+-----------------+-----------------+
                  |
                  v
+-----------------------------------+
| Local Stdio MCP Server (ctx)      |
| src/mcp/{server,tools}.mjs        |
| ctx_sessions | ctx_search         |
| ctx_read     | ctx_timeline       |
| (ctx_* content[0].text <= 4096B)   |
+-----------------------------------+
```

---

## Core Contracts & Features

### 1. Dual-Root Full Catalog & Unified Incremental SQLite Store (`index.sqlite`)

- **Unbounded Desktop + CLI Discovery**: Streams all sessions across both `~/.gemini/antigravity/brain` (`desktop`) and `~/.gemini/antigravity-cli/brain` (`cli`) without the legacy 500-entry truncation cap. When the same ID exists in both roots, Desktop takes precedence; within a session, `transcript_full.jsonl` is preferred over `transcript.jsonl`.
- **Strictly Read-Only Source Access**: Validates `conversation_id`, rejects symlinks segment-by-segment via `lstatSync()`, verifies `realpathSync()` containment inside `brain/` (both MCP reads and PreInvocation hooks open transcripts via `openTranscriptReadOnly` / `openTranscriptFileSafe`), opens files read-only (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK` + `fstatSync()` `dev`/`ino` verification on POSIX; pre/post `lstatSync` + `fstatSync` verification on Windows to narrow NTFS reparse-point windows), and streams in 256 KiB UTF-8-safe chunks — never modifying or locking source transcripts.
- **Unified Schema v2 (`<dataDir>/index.sqlite`)**: Applies `PRAGMA busy_timeout` FIRST before any query or WAL transition, then enables `WAL`, `auto_vacuum=INCREMENTAL`, `synchronous=NORMAL`, and `foreign_keys=ON` (automatically drops and rebuilds v1 derived cache to v2 inside `BEGIN IMMEDIATE`, and refuses any non-`'1'` / non-`'2'` schema tag such as `'2.1'` or `'99'` with `UNSUPPORTED_SCHEMA_VERSION` without modifying it):
  - `sessions`: persistent catalog metadata and incremental file fingerprints (`source_root`, `source_file`, `source_dev`, `source_ino`, `mtime_ns`, `size_bytes`, `prefix_sha256`, `indexed_offset`, `indexed_steps`, `max_step`, `last_accessed_ms`). Resuming appends verifies full-prefix SHA-256 over `0..indexed_offset` plus `(source_dev, source_ino, source_file)` identity and re-checks expected row state inside `BEGIN IMMEDIATE`.
  - `steps`: committed in 200-step batches with cooperative deadline checks, incomplete trailing JSONL holdback, automatic rebuild on truncation/mid-file or same-size rewrite/source upgrade, and deduplicated `fts_text` (`USER_INPUT`/`PLANNER_RESPONSE` retained up to 16,000 chars; `GENERIC` head+tail capped at 2,500 chars).
  - `steps_fts`: contentless FTS5 index (`content='', contentless_delete=1`, `tokenize='unicode61'`) using adaptive `CROSS JOIN` for broad queries, PK range `JOIN` for narrow windows, and global cross-session BM25 IDF ranking.
  - `step_embeddings`: lazily cached `Float32Array` BLOB embeddings with `FOREIGN KEY(step_id) REFERENCES steps(id) ON DELETE CASCADE`, re-verifying live step existence in `BEGIN IMMEDIATE` before persisting after async embedding calls.
- **Serialized Quarantined Self-Healing & Safe LRU Pruning**: Rebuilds `index.sqlite` automatically only on genuine `SQLITE_CORRUPT`/`SQLITE_NOTADB` (masked `& 0xff`, never on `SQLITE_BUSY`/`SQLITE_LOCKED`) via `recoverCorruptDbSafely()`, which acquires an exclusive advisory lock, re-checks whether a peer already repaired the DB, and otherwise renames corrupt files to `.corrupt-*` (retaining at most one recent backup) without touching source logs. When allocated DB pages + WAL exceed `AGY_CONTEXT_CACHE_MAX_MB` (default `256` MiB; `0` disables), `pruneIndexedStepsIfNeeded()` verifies `PRAGMA wal_checkpoint(TRUNCATE)` reports `busy === 0`, clears `steps` and `steps_fts` (cascading to `step_embeddings`) for oldest `last_accessed_ms` unprotected sessions down to 85% while keeping `sessions` catalog rows intact, and runs `PRAGMA incremental_vacuum(2000)`.

### 2. Bilingual Search, ReDoS-Safe Regex & Batch Reading

- **CJK + English + Code Matching**: Extracts overlapping 2-grams (`cjk_bigrams`) across Han, Hiragana, Katakana (including long-vowel marks `ー`/`ｰ`), and Hangul runs while verifying single-char and `>= 3`-char CJK runs, supporting no-space mixed tokens (e.g., `"修复ECONNREFUSED错误"`), error codes, and file paths with strict double-quote escaping.
- **Explicit Uppercase `OR` & 3-Stage Zero-Hit Fallback**: Splits standalone uppercase `OR` outside balanced quotes into up to 8 deduplicated branches (`branches_truncated: true` if capped); runs `Stage 1 (exact)` -> `Stage 2 (expanded)` across 116 curated bidirectional CJK↔EN clusters -> `Stage 3 (relaxed)` stopword-stripped `OR`.
- **Flexible Targets**: Accepts single `conversation_id`, `conversation_ids` array (1–15 IDs), or wildcard `"*"` (with `exclude_conversation_id`, `source`, `workspace`, `max_sessions`, skipping transcripts over `25 MiB` total size when needing cold/full rebuild or when warm incremental delta exceeds `2 MiB` during `"*"` discovery via `skipped_large`).
- **Withheld-Result Contract & Brain Safety**: When single-target reads, timelines, or explicit searches cannot verify current source state under budget or cold-size limits, they return `ok: false` with `reason: "TIMED_OUT"` or `"TRANSCRIPT_TOO_LARGE"`, `partial: true`, and `stale_cache: true` on sync — callers should never interpret withheld/partial results as absence. Symlinked `brain/` directories are rejected (`SYMLINK_NOT_ALLOWED`).
- **Two-Layer ReDoS Guard (`mode: "regex"`)**: Static guard (`compileSafeRegex`) rejects oversized (`> 200`-char), backreference, lookaround, empty character classes (`[]`, `[^]`), and nested/alternation quantifier patterns with `INVALID_REGEX`; runtime evaluation runs off-thread in `node:worker_threads` synchronized via `SharedArrayBuffer`/`Atomics.wait()` with immediate `worker.terminate()` preemption on deadline expiry, enforcing hard `2000`-row and `2,000,000`-char scan ceilings (without exempting an oversized first row, reporting `partial: true` and NUL-safe `chars`).
- **Batch `ctx_read`, `ctx_timeline` & Redacted Error Payloads**: `ctx_read` supports strictly one mutually exclusive mode (`start_step`+`end_step`, `around_step`+`window`, `steps`, or `ranges`), capped at 50 steps/call with `next_step` pagination, `clean_user: true` default XML stripping, and water-filling text budgeting. `sanitizeIdentifierEcho()` restricts `Unexpected argument`, `Unknown tool`, and `Method not found` echoes to safe identifiers (`[redacted]` otherwise), `sanitizeErrorMessage()` redacts common OS, UNC (`\\...` / `//...`), `~user`, relative, known host base, and quoted paths to `[path]` (caveat: unquoted extensionless filenames cutting at prose stopwords or >8 space-separated words, unquoted `.ext` filenames >12 words or hitting stop tokens, embedded quotes, or spaced paths under unrecognized custom roots may only be partially redacted), serialized MCP tool payload `content[0].text` (`ctx_*` results and tool errors, not the outer JSON-RPC response framing) fits inside `fitPayloadToByteLimit(..., 4096)` (`<= 4096` UTF-8 bytes), and outer JSON-RPC error envelopes sanitize echoed identifiers and messages.

### 3. PreInvocation Context Guard Hook (`guard.sqlite`)

- **Isolated State Database, CAS Claiming & Safe Hook Resolution**: `hooks.json` probes `AGY_PLUGIN_ROOT`, `PLUGIN_ROOT`, and `~/.gemini/config/plugins/agy-context` in order for the first **absolute** directory path containing `src/guard/cli.mjs` (ignoring unset or relative env overrides and never falling back to workspace `.`). Fast session catalog probing scans backward up to `512 KiB` from EOF for accurate tail metadata (`approx_steps` and `updated_at`). The guard hook opens transcripts strictly via `openTranscriptFileSafe` (verifying brain-root containment and `expectedConversationId`), streams bounded fd chunks under a shared hook deadline, and persists state in `<dataDir>/guard.sqlite` (`WAL` mode) via CAS/non-regressing `claimGuardCheckpoint` and `saveGuardState` inside `BEGIN IMMEDIATE` with write-grace deadline re-checks — rolling back and failing open (`{}`) without marking unfinished checkpoints handled on timeout.
- **Lean Post-Compaction Rehydration (`<= 12,000` UTF-8 bytes)**: Emits `{"injectSteps":[{"systemMessage":{"systemMessage": ...}}]}` with **zero `metadata` property** (avoiding Antigravity 2.38.0 panic) only on fresh `CHECKPOINT` events (stale checkpoints with initial gap `> 8` steps are skipped), honoring both v1 and v2 rehydration markers for idempotency. Before first compaction, emits one lifetime-latched `150k` sweet-spot handoff prompt without forcing disk writes on read-only tasks; all other normal turns emit `{}` with zero Prompt Cache overhead.
- **Noise Suppression, Path Sanitization & Workspace Context**: Strips outer XML wrappers and trailing harness system blocks, filters bare `/compact` while keeping `/compact <instructions>`, suppresses low-info short turns, folds `> 500`-char pastes, sanitizes transcript-derived paths via `sanitizeDisplayPath` (stripping `\r`/`\n`/control chars/ANSI escapes/Unicode bidi overrides/zero-width & invisible format chars/Unicode tag block chars/line-paragraph separators/backticks and clamping to `<= 260` chars), lists recently modified file paths from edit tools, and discovers `AGENTS.md`/`GEMINI.md` files in touched repositories.
- **Watermark & Multi-Compaction Alerts**: Tracks active token counts per `PLANNER_RESPONSE` and fires deduplicated macOS desktop notices at `150k`, `280k`, and `400k` tokens (desktop notice tiers reset on `CHECKPOINT`; CLI transcripts, `AGY_CONTEXT_NO_NOTIFY=1`, and `NODE_TEST_CONTEXT` suppress desktop notices only). Compaction count `>= 2` emits a `Multi-Compaction Alert`; earlier timeline entries are automatically slimmed when exceeding history limits (`#1` origin + pre-checkpoint bridge + latest epoch verbatim).
- **Heuristic Fork History & Section 5 Preservation**: Because transcripts carry no dedicated verified parent-ID lineage index, branching sessions resolve up to 4 hops via heuristic SQL catalog matching in `index.sqlite` with bounded directory-scan fallback, reopening every candidate via `openTranscriptFileSafe` and verifying boundary `max_step` existence, `epoch <= hopEpoch + 5000`, and non-home workspace compatibility while explicitly labeling injected ancestor turns as `heuristic pre-branch`. Hard 12KB UTF-8 truncation **always preserves** trailing `## 5. Post-Compact State Anchor`. Uses a clean neutral default note or an optional regular non-symlink `<dataDir>/reanchor.local.md` override (`<= 2048` bytes, verified via `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`).
- **Fail-Open Subprocess**: `node ./src/guard/cli.mjs` catches all errors and exits `0` with `{}`.

### 4. Optional Local Semantic & Hybrid Search (Disabled by Default)

- Zero network requests when `AGY_CONTEXT_EMBEDDING_ENDPOINT` (or `<PLUGIN_DATA>/config.local.json`) is unset (`mode: "semantic"` throws `SEMANTIC_NOT_CONFIGURED`; `mode: "hybrid"` falls back to FTS5). When configured, omitting `mode` automatically selects `hybrid` (FTS5 + cosine similarity via RRF with top-rank bonus, `k = 60`), while transient endpoint failures degrade visibly to FTS5 with `semantic_degraded: true` and `semantic_error`. When an opt-in non-loopback HTTPS endpoint is configured, up to `2000` characters per uncached step are sent off-machine and `ctx_search` advertises `openWorldHint: true`.
- **Loopback SSRF Guard & Loopback-Pinned Transport**: Only permits `http:`/`https:` URLs targeting `127.0.0.1`, `::1`, `[::1]`, or `localhost`, resolves loopback hostnames within the request `deadlineAt` budget before connecting to verify all IPs are loopback, connects directly to the verified loopback IP over `node:http`/`node:https` with preserved `Host` header (preventing loopback DNS-rebinding TOCTOU), rejects HTTP 3xx redirects (`EMBEDDING_REQUEST_FAILED`), and caps response payloads at `2 MiB`. Non-loopback endpoints are rejected (`REMOTE_EMBEDDING_BLOCKED`) unless `AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING='1'` is explicitly set, which requires `https:` (`REMOTE_HTTPS_REQUIRED`, without loopback pinning).
- Supports OpenAI `/v1/embeddings` and Ollama `/api/embeddings` (or `/api/embed`), enforcing hard `2000`-row and `2,000,000`-char scan ceilings (no first-row exemption, NUL-safe `CAST(raw_text AS BLOB)` accounting, `partial: true` on cap), caching `Float32Array` vectors in `step_embeddings` (storing a SHA-256 hash of `origin + pathname + search` under `meta['embedding_endpoint:<model>']` so changing host/path/query invalidates cached vectors for that model without persisting query-string credentials in plaintext, while atomically verifying scope in read snapshots and `BEGIN IMMEDIATE` writes alongside live step identity and `raw_text` SHA-256), and combining FTS5 + vector ranks via Reciprocal Rank Fusion (`k = 60`).

---

## MCP Tools Reference

Registered in `mcp_config.json` as server `ctx` with 4 read-only, non-destructive, idempotent tools (`ctx_search`/`ctx_read` with `eager: true`, and `ctx_sessions`/`ctx_timeline` with `eager: false` for lean prompt schemas; `openWorldHint: false` by default, switching to `true` on `ctx_search` only when opt-in remote HTTPS embeddings are enabled):

### 1. `ctx_sessions`

List recent Desktop and CLI sessions sorted by modification time.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `source` | `string` | No | `"all"` | Filter by origin: `"all"` \| `"desktop"` \| `"cli"` |
| `limit` | `integer` | No | `15` | Maximum sessions returned (`1`–`50`) |
| `query` | `string` | No | — | Case-insensitive substring match (`conversation_id`, `first_prompt`, `workspaces`) |
| `workspace` | `string` | No | — | Case-insensitive workspace path substring filter |
| `since` | `string` | No | — | ISO-8601 timestamp, epoch ms, or relative duration (`"7d"`, `"24h"`, `"30m"`) |
| `exclude_conversation_id` | `string` | No | — | Exclude a specific conversation ID |
| `include_empty` | `boolean` | No | `false` | Include sessions with zero steps and empty prompt |
| `include_subagents` | `boolean` | No | `false` | Include promptless internal `SYSTEM_MESSAGE`-headed subagent sessions |

### 2. `ctx_search`

Search one conversation, a batch of conversations, or across recent conversations (`"*"`).

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `conversation_id` | `string` | Yes* | — | Single conversation ID or `"*"` for cross-session search |
| `conversation_ids` | `string[]` | Yes* | — | Array of `1`–`15` conversation IDs (alternative to `conversation_id`) |
| `query` | `string` | Yes | — | Search query (FTS5 terms/CJK/uppercase `OR`, regex, or semantic text) |
| `mode` | `string` | No | `"hybrid"` if configured, else `"fts"` | `"fts"` \| `"regex"` \| `"semantic"` \| `"hybrid"` |
| `expand` | `boolean` | No | `true` | Enable 3-stage synonym expansion and relaxation in FTS mode |
| `include_system` | `boolean` | No | `false` | Include `is_noise = 1` system, checkpoint, and rehydration steps |
| `role` | `string` | No | `"all"` | `"all"` \| `"user"` \| `"assistant"` \| `"error"` \| `"tool"` \| `"system"` |
| `after_step` / `before_step` | `integer` | No | — | Inclusive step bounds (single conversation only) |
| `sort` | `string` | No | `"hybrid"` | `"hybrid"` \| `"recent"` \| `"relevance"` |
| `limit` | `integer` | No | `8` | Maximum hits returned (`1`–`20`) |
| `exclude_conversation_id` | `string` | No | — | Exclude a conversation ID during `"*"` search |
| `source` | `string` | No | `"all"` | Cross-session origin filter: `"all"` \| `"desktop"` \| `"cli"` |
| `workspace` | `string` | No | — | Cross-session workspace filter |
| `max_sessions` | `integer` | No | `6` | Maximum recent sessions scanned in `"*"` mode (`1`–`15`) |

### 3. `ctx_read`

Batch-read steps from a single conversation using strictly **one** selection mode (`start_step`+`end_step`, `around_step`+`window`, `steps`, or `ranges`).

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `conversation_id` | `string` | Yes | — | Target conversation ID (`"*"` rejected) |
| `start_step` / `end_step` | `integer` | No* | — | Contiguous step range (`0 <= start_step <= end_step`) |
| `around_step` / `window` | `integer` | No* | `window: 2` | Context window around a step (`window` `0`–`10`) |
| `steps` | `integer[]` | No* | — | Specific step indices (`1`–`20` non-negative integers) |
| `ranges` | `object[]` | No* | — | Batch of `{ start_step, end_step }` ranges (`1`–`10` items) |
| `role` | `string` | No | `"all"` | `"all"` \| `"user"` \| `"assistant"` \| `"error"` \| `"tool"` \| `"system"` |
| `include_system` | `boolean` | No | `false` | Include `is_noise = 1` steps when `role === "all"` |
| `clean_user` | `boolean` | No | `true` | `true` uses stripped `fts_text` to save budget; `false` returns `raw_text` |
| `max_chars` | `integer` | No | `3200` | Water-filled text character budget (`200`–`3800`) |
| `source` | `string` | No | `"all"` | Preferred `brain/` root origin: `"all"` \| `"desktop"` \| `"cli"` |

### 4. `ctx_timeline`

Inspect key denoised conversation entries in reverse chronological order.

| Parameter | Type | Required | Default | Description |
|---|---|---|---|---|
| `conversation_id` | `string` | Yes | — | Target conversation ID (`"*"` rejected) |
| `kind` | `string` | No | `"all"` | `"all"` \| `"user"` \| `"files"` \| `"checkpoints"` |
| `limit` | `integer` | No | `20` | Maximum entries returned (`1`–`50`) |
| `after_step` / `before_step` | `integer` | No | — | Optional inclusive step bounds |
| `include_system` | `boolean` | No | `false` | Include `is_noise = 1` system/checkpoint noise steps |
| `source` | `string` | No | `"all"` | Preferred `brain/` root origin: `"all"` \| `"desktop"` \| `"cli"` |

---

## Bundled Rules & Skills

- [`rules/AGENTS.md`](./rules/AGENTS.md): Plain Markdown rule (no YAML frontmatter) guiding models to use `ctx_*` tools instead of reading raw `transcript*.jsonl`, batch reads via `ctx_read({ ranges | steps })`, batch searches via `ctx_search({ conversation_ids })`, exclude the active conversation on `"*"`, and act on `Multi-Compaction Alert`.
- [`skills/context-recovery/SKILL.md`](./skills/context-recovery/SKILL.md): Step-by-step post-compaction and cross-session recovery workflow skill.

---

## Environment Variables & Optional Semantic Setup

| Variable | Default | Purpose |
|---|---|---|
| `AGY_CONTEXT_BRAIN_DIR` | Desktop + CLI roots | Override a single active `brain/` directory (all runtime DB, doctor, install/upgrade, and uninstall overlap guards still protect active overrides, `ANTIGRAVITY_APP_DATA_DIR`, and OS-default Desktop/CLI brain roots together) |
| `ANTIGRAVITY_APP_DATA_DIR` | `~/.gemini/antigravity` | Override Antigravity base app data directory (discovers both Desktop & CLI `brain/` siblings when named `antigravity` or `antigravity-cli`) |
| `AGY_CONTEXT_DATA_DIR` / `PLUGIN_DATA` | `~/.gemini/antigravity/plugin_data/agy-context` | Override plugin data dir (`index.sqlite`, `guard.sqlite`, `reanchor.local.md`) |
| `AGY_CONTEXT_CACHE_MAX_MB` | `256` | Max `index.sqlite` footprint in MiB before LRU step pruning (`0` disables) |
| `AGY_CONTEXT_GUARD_BUDGET_MS` | configurable | `PreInvocation` guard hook budget in milliseconds (bounded by an internal safety cap; fails open `{}` on timeout) |
| `AGY_CONTEXT_NO_NOTIFY` | unset | Set `'1'` to disable macOS desktop notifications |
| `AGY_CONTEXT_EMBEDDING_ENDPOINT` | unset (disabled) | Local embedding endpoint (e.g., `http://127.0.0.1:11434/api/embeddings`) |
| `AGY_CONTEXT_EMBEDDING_MODEL` | unset | Embedding model name (e.g., `nomic-embed-text`) |
| `AGY_CONTEXT_EMBEDDING_API_KEY` | unset | Optional bearer token read from env only (never persisted) |
| `AGY_CONTEXT_EMBEDDING_TIMEOUT_MS` | configurable | Request timeout for local embedding calls (ms) |
| `AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING` | unset | Set `'1'` to explicitly allow non-loopback embedding endpoints |

### Loopback Semantic Setup Examples

**Ollama (Recommended Local Setup):**

```bash
export AGY_CONTEXT_EMBEDDING_ENDPOINT="http://127.0.0.1:11434/api/embeddings"
export AGY_CONTEXT_EMBEDDING_MODEL="nomic-embed-text"
```

**OpenAI-Compatible Local Server (e.g., `llama.cpp`):**

```bash
export AGY_CONTEXT_EMBEDDING_ENDPOINT="http://127.0.0.1:8080/v1/embeddings"
export AGY_CONTEXT_EMBEDDING_MODEL="bge-m3"
```

> Optional local config: you can persist non-secret settings (`embeddingEndpoint`, `embeddingModel`, `embeddingDimensions`, `embeddingQueryInstruction`, `embeddingQueryInputType`, `embeddingPassageInputType`, `embeddingTruncate`, `embeddingMinScore`, `defaultSearchMode`, `embeddingTimeoutMs`, `allowRemoteEmbedding`, `cacheMaxMb`) in `<PLUGIN_DATA>/config.local.json`; environment variables take precedence, plugin updates preserve this file, and API keys (`AGY_CONTEXT_EMBEDDING_API_KEY`) must remain env-only. Run `npm run warmup-embeddings -- --recent 50` to pre-embed recent conversations for instant hybrid recall (pass `--prune-other-models` when switching models).
> To customize the trailing Section 5 post-compaction note locally without modifying repository files, place a regular non-symlink file (`<= 2048` bytes) at `<dataDir>/reanchor.local.md`. It is preserved across `uninstall.mjs --purge-data` unless `--purge-local-override` is passed.

---

## Migration from v1, Installation & Verification

### Install & Migrate from `agy-transcript-search` + `agy-context-guard`

```bash
git clone https://github.com/liangsiweiethan-wq/agy-context.git
cd agy-context

# Clean install to ~/.gemini/config/plugins/agy-context/
node scripts/install.mjs

# Upgrade from v1 and safely retire verified legacy plugin directories (never modifies config.json)
node scripts/install.mjs --retire-legacy
```

- `--retire-legacy` verifies ownership and removes legacy `agy-transcript-search` and `agy-context-guard` plugin directories without touching Antigravity `config.json`.
- `guard.sqlite` transparently migrates legacy `<dataDir>/state/<cid>.json` records on first access, and rehydration deduplication recognizes both v1 and v2 markers.
- Per-conversation v1 `<dataDir>/cache/*.sqlite` files are superseded by unified `<dataDir>/index.sqlite`.

### Diagnostics, Checks & Uninstall

```bash
# Read-only diagnostics (Node version, FTS5/auto_vacuum, Desktop+CLI counts, DB sizes, semantic & local override status)
node src/mcp/server.mjs --doctor
node scripts/install.mjs --doctor

# Developer verification suite
npm run check          # scripts/check.mjs: syntax, version parity, 4-tool sync, <=400-line cap (src/scripts/test)
npm test               # Run all node:test suites (zero external deps)
npm run privacy-check  # Scan for personal paths, UUIDs, secrets, unsafe sinks, and local leakage

# Uninstall plugin files (preserves SQLite databases and reanchor.local.md)
node scripts/uninstall.mjs

# Uninstall and remove index.sqlite* + guard.sqlite* (still preserves reanchor.local.md; pass --data-dir <dir> if a custom AGY_CONTEXT_DATA_DIR/PLUGIN_DATA folder basename is not agy-context)
node scripts/uninstall.mjs --purge-data

# Also remove reanchor.local.md
node scripts/uninstall.mjs --purge-data --purge-local-override
```

---

## License

[MIT License](./LICENSE)

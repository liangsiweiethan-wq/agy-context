# Security & Privacy Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `1.x` | Yes |

---

## Threat Model: Local Read-Only Transcript Indexing via MCP

`agy-transcript-search` runs as a local stdio MCP server (`node src/mcp-server.mjs`) that searches Antigravity conversation transcripts stored on the local machine without making network calls or modifying original transcript files.

### Controls Implemented in This Plugin

1. **Strictly Read-Only Source Access**
   - Original transcript logs (`transcript_full.jsonl` and `transcript.jsonl`) under Antigravity's `brain/` directory are opened strictly read-only via `openTranscriptReadOnly()` (`openSync` with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` on POSIX, `fstatSync` `dev`/`ino` match verification, and 256 KiB chunked `readSync`) and closed in a `finally` block.
   - The plugin never creates, modifies, truncates, or places advisory locks on any file inside `brain/`.
   - All derived index state lives strictly in SQLite databases inside the plugin's own cache directory (`<dataDir>/cache/<conversation_id>.sqlite`), and `assertCacheOutsideBrainDir()` prevents `cache/` from overlapping `brain/`.

2. **Path Traversal, Symlink Escape, TOCTOU & `"*"` Sentinel Containment**
   - Every single-session `conversation_id` is validated against `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` (`validateConversationId`), explicitly rejecting non-strings, empty values, whitespace, `*`, `/`, `\`, `..`, `%`, `:`, leading or trailing `.`, Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`), NUL bytes, and IDs exceeding 128 characters.
   - **Sentinel `"*"` Isolation**: The wildcard `"*"` for cross-session search is accepted **solely** inside `validateAndRunSearch()` (`src/tools.mjs`) to dispatch to `searchAcrossSessions()`. `validateConversationId('*')` in `src/paths.mjs` remains untouched and strictly throws `INVALID_CONVERSATION_ID`, and `transcript_read_steps` / `transcript_timeline` never accept `"*"`.
   - `resolveTranscriptSource()` and `openTranscriptReadOnly()` walk `<conversation_id>/.system_generated/logs` segment by segment using `lstatSync()`, record segment `dev`/`ino` identities, reject any symlink along the path, and verify exact `realpathSync` targets inside `logsRealDir` (`join(brainRealDir, safeId, '.system_generated', 'logs', filename)`).
   - **POSIX `O_NOFOLLOW | O_NONBLOCK` vs. Windows Reparse-Point Caveat**: On POSIX (macOS/Linux), `openTranscriptReadOnly()` opens files with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (kernel-atomic symlink rejection plus protection against blocking on TOCTOU-swapped FIFOs/named pipes before `fstatSync(fd).isFile()` runs) and verifies `fstatSync(fd)` `dev`/`ino` plus ancestor segment `lstatSync()` identities. On Windows, Node.js `fs.constants` does not expose `O_NOFOLLOW` or `O_NONBLOCK`, so reparse-point/junction containment relies on pre-open `lstatSync()` walk, exact `realpathSync()` target validation, and immediate post-open `lstatSync()` + `fstatSync(fd)` `dev`/`ino` re-verification (narrowing, though not kernel-atomically eliminating, NTFS reparse-point swap windows).
   - **Cross-Session Directory Scanning Containment (`src/sessions.mjs`)**: `listRecentSessions()` checks `brainDir` via `lstatSync` (rejecting symlinked or non-directory roots with `SYMLINK_NOT_ALLOWED` / `INVALID_BRAIN_DIR`), streams directory entries via `opendirSync()` (`dir.readSync()`, closed in `finally`) up to `MAX_DISCOVERY_CANDIDATES = 500`, skips individual symlinks/non-directories/invalid IDs/benign missing dirs silently (while marking unexpected discovery I/O errors such as `EACCES`/`EPERM` with `partial: true`), re-verifies `lstatSync` `dev`/`ino` on candidate files, and reads strictly bounded head (64 KiB) and tail (16 KiB) slices through `openTranscriptReadOnly()` with `closeSync()` in `finally`.
   - `resolveCacheDbPath()` verifies that the resulting `.sqlite` file path stays inside the resolved `cache/` directory.

3. **FTS5 Query Injection & Two-Layer ReDoS Protection**
   - `tokenizeSearchQuery()` and `parseSearchQueryPlan()` strip NUL bytes, separate CJK script runs (`Han`, `Hiragana`, `Katakana`, `Hangul`, plus Katakana long-vowel marks `ー`/`ｰ`) from non-CJK terms, split only on standalone uppercase `OR` outside balanced quotes (capping at `MAX_QUERY_BRANCHES = 8` unique branches with `branches_truncated: true`, while double quotes protect `OR` from splitting and space-separated ASCII tokens within a branch match via FTS5 `AND` term matching), and wrap every FTS5 token in double quotes with `"` escaped as `""` (`raw_text:"..."`, `cjk_bigrams:"..."`).
   - Synonym expansion (`src/synonyms.mjs`, `buildExpandedQueryPlan`) and `buildRelaxedQueryPlan` strictly stay within `MAX_EXPANDED_CLAUSES = 24` and `MAX_QUERY_BRANCHES = 8`, keeping all FTS5 query clauses escaped and double-quoted.
   - User-supplied characters such as `-`, `/`, `.`, `:`, `*`, NUL bytes, or `AND`/`NOT`/`NEAR` cannot trigger raw FTS5 syntax errors or operator injection.
   - **Layer 1 — Static ReDoS Guard (`compileSafeRegex` in `src/tokenizer.mjs`)**: Rejects non-string/empty/`> 200`-char/NUL patterns, backreferences (`\1`–`\9`, `\k<...>`), lookarounds (`(?=`, `(?!`, `(?<=`, `(?<!`), nested quantifiers and quantified alternations with outer repetition `max > 1` (while simple single-pass `?` / `{1}` without nested repetition is permitted, and Layer 2 bounds runtime anyway), adjacent variable-length quantified atoms (`min !== max`) lacking an intervening mandatory fixed-length atom (`min === max >= 1`), patterns exceeding `8` variable-length or `4` unbounded quantifiers, and oversized `{n,m}` repetitions (`min > 50`, `max > 100`, `min > max`) before compiling `new RegExp(pattern, 'iu')` — throwing coded `INVALID_REGEX` on any violation.
   - **Layer 2 — Hard Worker-Thread Regex Preemption (`src/regex-worker.mjs` + `src/store.mjs`)**: Regex batch evaluation (`25` rows/batch) executes off the main thread in an isolated `node:worker_threads` `Worker` (`execArgv: []`) started early alongside I/O and synchronized via `SharedArrayBuffer` + `Atomics.wait()`. When the remaining budget expires during worker regex matching, `worker.terminate()` preempts catastrophic backtracking inside the worker immediately and returns `{ partial: true }` with matches collected so far — ensuring regex backtracking cannot freeze the single-threaded stdio MCP event loop. Preceding or interleaved synchronous SQLite queries and progressive incremental sync commits (`syncConversationIndex`) apply cooperative deadline checks (`busy_timeout` clamped down to `0 ms`, reserving ~50 ms for checkpoint commit when budget allows) against the same wall-clock caps (`250 ms` warm / `1500 ms` first cold worker single-session; `600 ms` warm / `2000 ms` first cold worker cross-session).

4. **Bounded Compute Budgets, Cold Large-File Skip & Hard 4096-Byte Response Cap**
   - All four MCP tools (`transcript_search`, `transcript_read_steps`, `transcript_timeline`, `transcript_list_sessions`) are declared with `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, and `openWorldHint: false`.
   - **Resource & Wall-Clock Limits**:
     - `transcript_list_sessions` streams root entries via `opendirSync()`, examining at most `MAX_DISCOVERY_CANDIDATES = 500` total directory entries and reading metadata from at most `MAX_SESSIONS_SCAN = 120` candidate transcripts within a `SESSION_LIST_DEADLINE_MS = 500` ms cooperative wall-clock deadline (`partial: true` if capped or timed out), excluding confirmed promptless internal `SYSTEM_MESSAGE` subagent/swarm transcripts (via bounded `<= 2 MiB` middle scan on long files, failing open if truncated) unless `include_subagents: true` is passed.
     - Regex batch matching enforces **hard off-thread preemption** via `worker_threads` + `worker.terminate()` (`250 ms` warm / `1500 ms` first cold worker single-session; `600 ms` warm / `2000 ms` first cold worker cross-session), while synchronous SQLite queries (`3000 ms` cross-session FTS) and progressive incremental sync checkpoints (`syncConversationIndex`, reserving ~50 ms for checkpoint commit when budget allows) apply cooperative deadline checks (`busy_timeout` clamped down to `0 ms`, returning `partial: true` on cutoff and resuming from committed `byte_offset` + `prefix_sha256` on subsequent calls).
     - Cross-session search skips cold or stale transcript files larger than `25 MiB` (directly enforced on the opened `fd` before indexing when rebuild is needed, or checked read-only via `DatabaseSync(..., { readOnly: true })` without creating 0-byte `.sqlite` files; increments `skipped_large`, sets `partial: true`).
   - `executeToolCall()` enforces a hard `<= 4096` UTF-8 byte ceiling (`MAX_RESPONSE_BYTES = 4096`) on `content[0].text` for every tool output and error response (trimming texts, `files`, `workspaces`, and `expanded_terms` before slicing items, never producing invalid JSON), and `transcript_read_steps` caps reads at `50` steps per call (`next_step` pagination).

5. **Zero External Dependencies & Safe Code Hygiene**
   - Zero third-party npm packages (`dependencies` and `devDependencies` are empty); relies solely on Node.js `>= 22.17.0` standard library modules including unflagged built-in `node:sqlite` (`DatabaseSync` with FTS5) and `node:worker_threads`.
   - Zero dynamic code execution (`eval`, `new Function`) and zero child-process shell invocations in runtime code (`src/`).

---

## Privacy Posture

- **Local-Only Processing & Zero Telemetry**:
  - Communicates strictly over stdio JSON-RPC 2.0 with the local MCP host.
  - Zero outbound network requests, zero HTTP listeners, and zero telemetry.
- **Zero Credential Access**:
  - Never reads OAuth tokens, refresh tokens, API keys, `ai-providers.json` secrets, or OS credential stores (macOS Keychain, Windows Credential Manager, Linux Secret Service).
- **Owner-Only Cache Permissions & Safe LRU Pruning (`src/cache-gc.mjs`)**:
  - On macOS and Linux, `ensurePrivateCacheDir()` creates `<dataDir>/cache/` with mode `0o700` (owner-only directory access, rejecting symlinks), and `enforcePrivateFileModes()` sets `0o600` on `<conversation_id>.sqlite`, `.sqlite-wal`, and `.sqlite-shm`.
  - On Windows, POSIX mode bits are no-ops and standard OS user-profile ACLs govern access to `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-transcript-search\`.
  - Post-write and post-cross-session `maybePruneCacheDir()` verifies the cache directory is not a symlink and does not overlap `brain/` via `assertCacheOutsideBrainDir()`, checks raw `mtimeNs` caps first and then lazily verifies each `.sqlite` file's ownership (`meta`/`steps` column schemas, `cjk_bigrams` FTS5 table, allowed `schema_version`/`source_file`/`plugin_id`) so foreign or busy `.sqlite` DBs are never touched or counted against quota, protects all active DBs (`protectedDbPath` / `protectedDbPaths` + `dev`/`ino`), skips symlinks without following or unlinking targets, switches the target DB to `PRAGMA locking_mode=EXCLUSIVE` + `PRAGMA journal_mode=DELETE` and `BEGIN EXCLUSIVE` to reject active WAL readers and writers before unlinking `.sqlite` (and identity-checked sidecars down to 85% of configured `AGY_TRANSCRIPT_CACHE_MAX_MB` / `AGY_TRANSCRIPT_CACHE_MAX_FILES` limits within `deadlineAt`), and handles Windows `EBUSY`/`EPERM` locks cleanly.
- **Clean Cache Purge**:
  - Running `node scripts/uninstall.mjs --purge-data` safely unlinks `<dataDir>/cache/*.sqlite*`, removes `cache/` and `dataDir` only when empty (preserving any unrelated user files), and validates target directory ownership before removing the installed plugin.

---

## Responsible Disclosure

If you discover a security or privacy vulnerability in this plugin:

1. **Do not** disclose exploitable details in a public issue before a fix is available.
2. Submit a private report via **GitHub Security Advisories**:
   - <https://github.com/liangsiweiethan-wq/agy-transcript-search/security/advisories/new>
3. Include affected version, OS/Node version, reproduction steps, and impact.
4. For non-sensitive bugs or feature requests, open a standard issue at:
   - <https://github.com/liangsiweiethan-wq/agy-transcript-search/issues>

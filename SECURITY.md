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
   - Original transcript logs (`transcript_full.jsonl` and `transcript.jsonl`) under Antigravity's `brain/` directory are opened strictly read-only via `openTranscriptReadOnly()` (`openSync` with `O_RDONLY` + `O_NOFOLLOW` on POSIX, `fstatSync` `dev`/`ino` match verification, and 256 KiB chunked `readSync`) and closed in a `finally` block.
   - The plugin never creates, modifies, truncates, or places advisory locks on any file inside `brain/`.
   - All derived index state lives strictly in SQLite databases inside the plugin's own cache directory (`<dataDir>/cache/<conversation_id>.sqlite`), and `assertCacheOutsideBrainDir()` prevents `cache/` from overlapping `brain/`.

2. **Path Traversal & Symlink Escape Defense**
   - Every `conversation_id` is validated against `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` (`validateConversationId`), explicitly rejecting non-strings, empty values, whitespace, `/`, `\`, `..`, `%`, `:`, leading or trailing `.`, Windows reserved device names (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`), NUL bytes, and IDs exceeding 128 characters.
   - `resolveTranscriptSource()` and `openTranscriptReadOnly()` walk `<conversation_id>/.system_generated/logs` segment by segment using `lstatSync()`, reject any symlink along the path, open with `O_NOFOLLOW`, verify `fstat` `dev`/`ino` and parent directory identity, and confirm `realpathSync(filePath)` stays inside `realpathSync(brainDir) + path.sep`.
   - `resolveCacheDbPath()` verifies that the resulting `.sqlite` file path stays inside the resolved `cache/` directory.

3. **FTS5 Query Injection Protection**
   - `tokenizeSearchQuery()` strips NUL bytes, separates CJK script runs (`Han`, `Hiragana`, `Katakana`, `Hangul`, indexed via overlapping 2-grams plus `INSTR()` checks for single chars and runs `>= 3`) from non-CJK terms, and wraps every FTS5 token in double quotes with `"` escaped as `""` (`raw_text:"..."`, `cjk_bigrams:"..."`).
   - User-supplied characters such as `-`, `/`, `.`, `:`, `*`, NUL bytes, or boolean operators (`AND`, `OR`, `NOT`, `NEAR`) cannot trigger raw FTS5 syntax errors or operator injection.

4. **Strict Response Budget & Tool Safety**
   - All three MCP tools (`transcript_search`, `transcript_read_steps`, `transcript_timeline`) are declared with `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, and `openWorldHint: false`.
   - `executeToolCall()` enforces a hard `<= 4096` UTF-8 byte ceiling (`MAX_RESPONSE_BYTES = 4096`) on `content[0].text` for every tool output and error response (never chopping serialized JSON mid-string), and `transcript_read_steps` caps reads at `50` steps per call (`next_step` pagination).

5. **Zero External Dependencies & Safe Code Hygiene**
   - Zero third-party npm packages (`dependencies` and `devDependencies` are empty); relies solely on Node.js `>= 22.5.0` standard library modules including built-in `node:sqlite` (`DatabaseSync` with FTS5; unflagged on Node.js `>= 22.13.0`, `--experimental-sqlite` on `22.5–22.12`).
   - Zero dynamic code execution (`eval`, `new Function`) and zero child-process shell invocations in runtime code (`src/`).

---

## Privacy Posture

- **Local-Only Processing & Zero Telemetry**:
  - Communicates strictly over stdio JSON-RPC 2.0 with the local MCP host.
  - Zero outbound network requests, zero HTTP listeners, and zero telemetry.
- **Zero Credential Access**:
  - Never reads OAuth tokens, refresh tokens, API keys, `ai-providers.json` secrets, or OS credential stores (macOS Keychain, Windows Credential Manager, Linux Secret Service).
- **Private Cache File Permissions**:
  - On macOS and Linux, `ensurePrivateCacheDir()` creates `<dataDir>/cache/` with mode `0o700` (owner-only directory access, rejecting symlinks), and `enforcePrivateFileModes()` sets `0o600` on `<conversation_id>.sqlite`, `.sqlite-wal`, and `.sqlite-shm`.
  - On Windows, POSIX mode bits are no-ops and standard OS user-profile ACLs govern access to `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-transcript-search\`.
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

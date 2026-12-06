# Changelog

All notable changes to `agy-transcript-search` are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

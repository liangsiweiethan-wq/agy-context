# Repository Guidelines (`agy-context`)

This repository implements **AGY Context (`agy-context`)**, a zero-dependency Node.js (`>= 22.17.0`) pure-ESM Antigravity plugin unifying a local stdio MCP server (`ctx`) for incremental SQLite FTS5, ReDoS-safe regex, and optional loopback semantic transcript search with a fail-open `PreInvocation` post-compaction context guard hook.

## Non-Negotiable Engineering Rules

1. **Single-Writer Deployment Rule**
   - Never edit `~/.gemini/config/plugins/agy-context/` directly.
   - Make all edits in this git repo, verify with `npm run check && npm test && npm run privacy-check`, and deploy atomically via `node scripts/install.mjs`.

2. **`<= 400` LOC Modularity & Hygiene (`src/`, `scripts/`, `test/`)**
   - Every `.mjs` file under `src/`, `scripts/`, AND `test/` (including `test/helpers/*.mjs` and `test/*.test.mjs`) MUST stay concise, single-purpose, and strictly `<= 400` lines (target `<= 350` lines; hard cap enforced by `npm run check` via `scripts/check.mjs`).
   - Never add `eval(`, `new Function`, DOM HTML sinks, or shell string interpolation in runtime or script code.

3. **Zero Third-Party Dependencies**
   - `package.json` MUST declare zero `dependencies` and zero `devDependencies`.
   - Use Node.js `>= 22.17.0` built-ins only (`node:sqlite`, `node:worker_threads`, `node:fs`, `node:path`, `node:crypto`, `node:os`, `node:url`, `node:http`, `node:https`, `node:child_process`).

4. **Anti-Overdefense & Strict Read-Only / Fail-Open Boundaries**
   - Do not add speculative fallbacks, silent empty catches that mask real errors, duplicated validation blocks, or defensive workarounds for unreachable states.
   - Keep `brain/` transcript access strictly read-only (`openTranscriptReadOnly` / `openTranscriptFileSafe`), and keep guard hook fail-open behavior strictly at the CLI entrypoint boundary (`src/guard/cli.mjs` and `hooks.json`).

5. **Single-Source Version & Manifest Sync**
   - `package.json` is the single source of truth for the plugin version (`src/core/config.mjs` reads it dynamically).
   - `package.json`, `plugin.json`, `mcp_config.json`, `hooks.json`, `rules/AGENTS.md`, `skills/context-recovery/SKILL.md`, and `TOOL_DEFINITIONS` MUST pass `npm run check` (`scripts/check.mjs`) on every change.

6. **Privacy, Isolation & Release Gate**
   - Never commit real user paths, real UUIDs, non-placeholder emails, personal re-anchor or prompt text, or `.jsonl` / `.sqlite*` / `.db` artifacts (`npm run privacy-check`).
   - Keep `index.sqlite` and `guard.sqlite` strictly isolated inside `<dataDir>/` outside all `brain/` roots.
   - Never create or push an immutable release tag until the PR is reviewed, all 9/9 CI matrix jobs (`ubuntu-latest`, `macos-latest`, `windows-latest` x Node `22.17.0`, `22`, `24`) pass, and both independent Claude and GPT review audits complete with zero unresolved blockers.

## Directory Map

- `src/core/` — Config (`config.mjs`), path/brain containment (`paths.mjs`), XML/text cleaning (`clean.mjs`), workspace detection (`workspace.mjs`), streaming JSONL parser (`jsonl.mjs`), head/tail EOF probe (`probe.mjs`), 4KB JSON payload budget (`budget.mjs`), and SQLite lock/quarantine helpers (`sqlite.mjs`).
- `src/index/` — Unified Schema v2 SQLite lifecycle (`db.mjs`), dual-root Desktop+CLI catalog (`catalog.mjs`), and incremental byte-offset sync (`sync.mjs`).
- `src/search/` — CJK/EN tokenizer (`tokenizer.mjs`), bidirectional synonym clusters (`synonyms.mjs`), static ReDoS pre-check (`regex-guard.mjs`), worker-thread preemption (`regex-worker.mjs`), BM25/RRF ranking (`rank.mjs`), FTS5/regex/semantic dispatch (`fts.mjs`), and batch step/timeline readers (`read.mjs`).
- `src/semantic/` — Loopback-pinned SSRF-guarded embedding client (`provider.mjs`) and `Float32Array` vector cache/search (`vector.mjs`).
- `src/guard/` — Isolated `guard.sqlite` CAS state (`state.mjs`), macOS watermark notifier (`notify.mjs`), lean `<= 12KB` rehydration & heuristic fork recovery (`rehydrate.mjs`), and fail-open `PreInvocation` CLI (`cli.mjs`).
- `src/mcp/` — Stdio JSON-RPC 2.0 MCP server & `--doctor` (`server.mjs`) and `ctx_*` tool handlers/error redaction (`tools.mjs`).
- `rules/` & `skills/` — Bundled `rules/AGENTS.md` and `skills/context-recovery/SKILL.md`.
- `scripts/` — `check.mjs`, `privacy-scan.mjs`, `install.mjs`, `uninstall.mjs`.
- `test/` — Flat `test/*.test.mjs` suites (`node:test` + `node:assert/strict`) and shared fixtures under `test/helpers/*.mjs`.

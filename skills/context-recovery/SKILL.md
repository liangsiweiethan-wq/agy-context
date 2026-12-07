---
name: context-recovery
description: >-
  Step-by-step post-compaction and cross-session transcript recovery workflow using
  AGY Context (`ctx_sessions`, `ctx_timeline`, `ctx_search`, `ctx_read`). Use after
  `/compact`, when resuming a forked or prior Desktop/CLI conversation, or when a
  Multi-Compaction Alert warns of degraded trajectory fidelity.
---

# Context Recovery Workflow

Follow this sequence to recover exact decisions, file edits, commands, and user constraints after compaction or across conversations without reading raw `transcript*.jsonl` files.

## 1. Read the Active Rehydration & Guard Signals

1. Inspect the latest `[AGY-CONTEXT REHYDRATE v2 ...]` system message injected by the `PreInvocation` hook:
   - Check **`## 1. Pre-Compaction User Request Timeline`** (which stitches up to 4 hops via heuristic SQL catalog matching + fd step-epoch/workspace verification and bounded scan fallback, labeled `heuristic pre-branch` because Antigravity logs carry no dedicated verified parent-ID lineage index).
   - Check **`## 2. Recently Modified Workspace Files (Paths Only)`**, **`## 3. Touched Repo Rule Files (Paths Only)`**, **`## 4. Raw Transcript Logs`**, and **`## 5. Post-Compact State Anchor`**.
   - Check for a **`Multi-Compaction Alert`** (`compaction_count >= 2`). If present, avoid stretching the session indefinitely—prepare a concise handoff summary for a fresh session after resolving immediate work, and verify pre-compaction details via `ctx_*` tools rather than relying on compressed summaries.

## 2. Locate Exact Steps in the Current Session

1. Start with a denoised overview using `ctx_timeline`:
   - `kind: "checkpoints"` to locate compaction boundaries.
   - `kind: "files"` to find when specific files were modified or referenced.
   - `kind: "user"` to review cleaned user turns without XML wrapper noise.
2. Run targeted `ctx_search` within the current `conversation_id`:
   - Default `mode: "fts"` supports English/code identifiers, CJK bigrams, explicit uppercase `OR`, and automatic CJK/EN synonym expansion (`expand: true`).
   - Use `mode: "regex"` for exact identifiers, stack traces, or structured literals.
   - Use `mode: "hybrid"` when semantic embeddings are configured locally and conceptual recall is needed (`mode: "hybrid"` automatically falls back to FTS5 if unconfigured).
   - **Never treat withheld or partial results as proof of absence**: if `ctx_search` returns `ok: false` (`reason: "TIMED_OUT"` or `"TRANSCRIPT_TOO_LARGE"`) or `partial: true` with `hits: []`, narrow your query/filters or retry the specific `conversation_id`.

## 3. Batch-Read Exact Context in One Call

1. Combine scattered matches into a single `ctx_read` call:
   - Pass `ranges: [{ start_step: 10, end_step: 14 }, { start_step: 48, end_step: 52 }]` for multiple slices, or `steps: [10, 48, 95]` for specific step indices.
   - Use `around_step` + `window` only when inspecting a single focal match.
   - Keep `clean_user: true` (default) so boilerplate wrappers do not consume the 4096-byte serialized tool-payload budget (`content[0].text`; outer JSON-RPC error envelopes sanitize echoed identifiers/messages with `[redacted]` / `[path]`, while unquoted extensionless filenames stopping on prose words or >8 words, `.ext` filenames >12 words, or spaced custom-root paths may only be partially redacted). Pass `clean_user: false` only when raw XML envelopes are relevant.
2. If `next_step` is returned in range mode, issue the follow-up `ctx_read` from `next_step`.

## 4. Recover Across Desktop, CLI, and Forked Sessions

1. Discover candidate sessions with `ctx_sessions`:
   - Filter by `workspace`, `query`, `source` (`"all"`, `"desktop"`, or `"cli"`), or `since`.
   - Set `exclude_conversation_id` to skip the active session.
2. Search known related or forked sessions in **one** batched call:
   - `ctx_search({ conversation_ids: ["ancestor-id", "sibling-id"], query: "..." })`.
3. For broad discovery across recent sessions, use `conversation_id: "*"` with `exclude_conversation_id` and `workspace` / `source` filters to stay fast and focused; if any large transcript is skipped (`skipped_large > 0`) or a budget cap triggers (`partial: true`), search promising candidates directly by `conversation_id`.

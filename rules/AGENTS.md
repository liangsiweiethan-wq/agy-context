# AGY Context — Transcript & Compaction Rules

Use `ctx_*` tools (`ctx_search`/`ctx_read` eager; `ctx_sessions`/`ctx_timeline` via `call_mcp_tool` when lazy) for all transcript lookup, post-compaction recovery, and cross-session recall.

1. **Never read raw `transcript*.jsonl` directly** (`read_file` or shell); `ctx_*` deduplicates noise within <=4096B.
2. **Batch `ctx_read`**: pass `ranges: [{ start_step, end_step }, ...]` or `steps: [...]` in ONE call (`clean_user: true` default).
3. **Batch `ctx_search`**: pass `conversation_ids: [...]` in ONE call instead of repeating single-session searches; omit `mode` to auto-use `hybrid` (FTS5 + local vectors via RRF) when configured, or pass `mode: "fts"`/`"regex"` for exact lexical/pattern matching.
4. **Wildcard searches (`conversation_id: "*"`)**: set `exclude_conversation_id` to the current session and filter by `workspace`/`source`.
5. **Act on `Multi-Compaction Alert` (>=2 compactions)**: summary fidelity is degraded—recommend starting a fresh session with a clean handoff once the current step finishes, and verify earlier epochs via `ctx_*`.

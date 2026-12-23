# AGY Context (`agy-context`)

[English](./README.en.md) | [安全与隐私说明](./SECURITY.md) | [更新日志](./CHANGELOG.md)

面向 Antigravity 的**零外部依赖**统一记忆与上下文守护插件（v2.0.1）：将 `agy-transcript-search` 与 `agy-context-guard` 合二为一，完全基于 Node.js `>= 22.17.0` 内置模块（`node:sqlite`、`node:worker_threads`、`node:fs`、`node:child_process` 与固定环回 `node:http` / `node:https`）构建。一方面通过本地 stdio MCP 服务 `ctx` 提供全量会话目录、双语 FTS5 + ReDoS 安全正则 + 可选本地语义混合检索、批量步骤回读与时间线浏览；另一方面通过 `PreInvocation` Hook 在上下文压缩（`/compact`）与高水位阶段提供低侵入状态回水（`<= 12,000` UTF-8 字节）、多轮压缩预警与启发式分叉历史恢复。

---

## 系统架构

```text
+-----------------------------------------------------------------------+
| Antigravity Desktop & CLI (严格只读 O_RDONLY | O_NOFOLLOW | O_NONBLOCK) |
|  ~/.gemini/antigravity/brain/<cid>/.system_generated/logs/            |
|  ~/.gemini/antigravity-cli/brain/<cid>/.system_generated/logs/        |
+-----------------------------------+-----------------------------------+
                                    |
          +-------------------------+-------------------------+
          v                                                   v
+-----------------------------------+       +-----------------------------------+
| 核心索引与检索管线                 |       | PreInvocation 上下文守护 Hook     |
| src/core/* + src/index/*          |<------| src/guard/{cli,rehydrate,notify}  |
| src/search/*                      |  (1)  | -> guard.sqlite (独立状态库)      |
| -> index.sqlite (catalog + FTS5   |       | -> 可选 reanchor.local.md 覆盖    |
|    + 可选 Float32Array 向量缓存)   |       | -> 150k/280k/400k 桌面提醒 (macOS)|
+-----------------+-----------------+       +-----------------------------------+
                  |                                  (1) 启发式分叉历史匹配
                  | 可选 (默认关闭; 严格环回 SSRF 守卫)
                  v
+-----------------------------------+
| src/semantic/{provider,vector}    |
| 127.0.0.1 / ::1 / localhost       |
| OpenAI /v1/embeddings | Ollama    |
+-----------------+-----------------+
                  |
                  v
+-----------------------------------+
| 本地 stdio MCP 服务 (ctx)         |
| src/mcp/{server,tools}.mjs        |
| ctx_sessions | ctx_search         |
| ctx_read     | ctx_timeline       |
| (ctx_* content[0].text <= 4096B)  |
+-----------------------------------+
```

---

## 核心能力与契约

### 1. 双端全量目录与统一增量 SQLite 存储（`index.sqlite`）

- **Desktop + CLI 双端全量扫描**：同时发现 `~/.gemini/antigravity/brain`（`desktop`）与 `~/.gemini/antigravity-cli/brain`（`cli`）下的全量会话（取消旧版 500 条目截断上限），同名冲突时优先 Desktop 再回退 CLI，日志优先 `transcript_full.jsonl` 再回退 `transcript.jsonl`。
- **严格只读源文件访问**：逐段通过 `lstatSync()` 拒绝符号链接并校验证明路径归属 `brain/` 内（MCP 读取与守护 Hook 均通过 `openTranscriptReadOnly` / `openTranscriptFileSafe` 校验根目录归属），在 POSIX 上以 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` 打开并核验 `fstatSync()` 的 `dev`/`ino`（Windows 上通过预检 `lstatSync`、`realpathSync` 与打开后 `lstatSync` + `fstatSync` 二次核验窄化重解析点窗口），以 256 KiB 分块流式解析，绝不写入或锁定原始日志。
- **统一 Schema v2 存储与增量同步**：所有索引收敛至 `<dataDir>/index.sqlite`（首条语句前先设置 `PRAGMA busy_timeout`，随后启用 `WAL`、`auto_vacuum=INCREMENTAL`、`foreign_keys=ON`；支持在 `BEGIN IMMEDIATE` 内将 v1 派生缓存自动清库重建为 v2，并在遇到非 `'1'` 且非 `'2'` 的未知版本号如 `'2.1'`、`'99'` 时抛出 `UNSUPPORTED_SCHEMA_VERSION` 拒绝覆写）：
  - `sessions`：持久会话目录元数据、源文件指纹（`source_root`、`source_file`、`source_dev`、`source_ino`、`mtime_ns`、`size_bytes`、`prefix_sha256`、`indexed_offset`、`indexed_steps`、`max_step`、`last_accessed_ms`）。续写时对 `0..indexed_offset` 执行全前缀 SHA-256 与 `(source_dev, source_ino, source_file)` 校验并在 `BEGIN IMMEDIATE` 内复核期望状态。
  - `steps`：按每 200 步分批事务提交，支持未写完尾部半行保留（holdback）、截断/同大小或中段覆写自动重建与去重 `fts_text`（`USER_INPUT` / `PLANNER_RESPONSE` 原文保留至 16,000 字符，`GENERIC` 保留头尾至 2,500 字符）。
  - `steps_fts`：无冗余内容全文表（`content='', contentless_delete=1`, `tokenize='unicode61'`），支持广域检索 `CROSS JOIN` 与窄范围索引检索切换，以及跨会话全局 BM25 IDF 评分。
  - `step_embeddings`：按需懒计算的 `Float32Array` 向量 BLOB 缓存（声明 `FOREIGN KEY(step_id) REFERENCES steps(id) ON DELETE CASCADE` 并在异步嵌入写回前复核目标步骤仍存在）。
- **损坏隔离自愈与 LRU 增量清理**：仅在遇到真实 `SQLITE_CORRUPT`/`SQLITE_NOTADB`（基于基础错误码掩码 `& 0xff`，绝不因 `SQLITE_BUSY`/`SQLITE_LOCKED` 误判）时通过 `recoverCorruptDbSafely()` 加锁复核（若并发进程已修复则直接复用），仅在仍确认损坏时将异常数据库与 sidecar 重命名为 `.corrupt-*`（最多保留最近 1 份备份）后重建，绝不触碰 `brain/` 源文件；当已分配页与 WAL 超过 `AGY_CONTEXT_CACHE_MAX_MB`（默认 `256` MiB，`0` 关闭）时先校验 `PRAGMA wal_checkpoint(TRUNCATE)` 非忙（`busy === 0`），再按 `last_accessed_ms` 从旧到新清理非受保护会话的 `steps` / `steps_fts` 至目标上限的 85%（外键级联清理 `step_embeddings`），完整保留 `sessions` 目录行并执行 `PRAGMA incremental_vacuum(2000)`。

### 2. 双语混合检索、ReDoS 安全正则与批量阅读

- **中文 / 假名 / 韩文 / 英文 / 代码精确匹配**：支持汉字、平假名、片假名（含长音符 `ー`/`ｰ`）与韩文连续片段 2-gram（`cjk_bigrams`）叠加 `>= 3` 字与单字精确校验，兼容无空格混排（如 `"修复ECONNREFUSED错误"`）、报错码、文件路径，严格双引号转义防御 FTS5 语法注入。
- **显式大写 `OR` 与 3 阶段零命中回退**：引号外独立大写 `OR` 拆分最多 8 个去重分支（超限标记 `branches_truncated: true`）；支持 `Stage 1 (exact)` -> `Stage 2 (expanded)`（内置 116 组双向中英文工程/DevOps/MCP/Antigravity 同义词簇）-> `Stage 3 (relaxed)`（停用词过滤后放宽 `OR`）。
- **多目标与跨会话检索**：支持单会话 `conversation_id`、批量数组 `conversation_ids`（1–15 个）或通配符 `"*"`（搭配 `exclude_conversation_id`、`source`、`workspace`、`max_sessions`），在 `"*"` 跨会话发现中跳过需重建或大增量（`> 25 MiB` 且需全量重建或增量 `> 2 MiB`）的超大日志（记入 `skipped_large`）。
- **未命中 / 超时预留契约**：若单次读/时间线/显式目标搜索因超时、缓存未校验或超大冷建触发拦截，工具显式返回 `ok: false`、`reason: "TIMED_OUT"` 或 `"TRANSCRIPT_TOO_LARGE"`、`partial: true`（同步结果含 `stale_cache: true`）并扣留未验证旧缓存；切勿将 `ok: false` 或 `partial: true` 下的空结果误判为目标内容不存在。符号链接形式的 `brain/` 根目录会被安全拒绝（`SYMLINK_NOT_ALLOWED`）。
- **双层 ReDoS 安全正则（`mode: "regex"`）**：静态预检拦截超长（`> 200` 字符）、反向引用、环视、空字符类（`[]` / `[^]`）与嵌套量词/带量词分支（抛出 `INVALID_REGEX`）；运行时在独立 `node:worker_threads` 中执行并由 `SharedArrayBuffer` + `Atomics.wait()` 在合作式预算到期时通过 `worker.terminate()` 立即抢占，并将全局正则扫描严格控制在 `2000` 条记录与 `2,000,000` 字符硬上限以内（不豁免超长首行，按字节与 `\0` 安全计数，超限标记 `partial: true`）。
- **批量步骤回读、去噪时间线与错误脱敏**：`ctx_read` 支持 4 种严格互斥的选区模式（`start_step`+`end_step`、`around_step`+`window`、`steps`、`ranges`），单次最多返回 50 步并提供 `next_step` 翻页、默认清洗 XML 样板的 `clean_user: true` 与公平注水预算截断；未知工具/方法/参数回显通过白名单 `sanitizeIdentifierEcho()` 对非标识符输出 `[redacted]`，错误文本经 `sanitizeErrorMessage()` 将 OS、UNC（`\\...`/`//...`）、`~user`、相对路径、已知宿主目录与带引号路径脱敏为 `[path]`（注意：未识别自定义根下未加引号的含空格路径、带嵌入式引号的文本、受识别根下含停用词或超 8 词的无扩展名长路径，以及超 12 词或命中停用词的 `.ext` 文件名可能仅部分脱敏），序列化 MCP 工具响应 `content[0].text` 经 `fitPayloadToByteLimit(..., 4096)` 严格封顶 `<= 4096` UTF-8 字节（不含外层 JSON-RPC 信封），外层 JSON-RPC 错误信封同样经过 `sanitizeIdentifierEcho`/`sanitizeErrorMessage` 脱敏。

### 3. PreInvocation 上下文守护 Hook（`guard.sqlite`）

- **完全隔离的状态库、CAS 并发认领与安全启动顺序**：`hooks.json` 按 `AGY_PLUGIN_ROOT` -> `PLUGIN_ROOT` -> `~/.gemini/config/plugins/agy-context` 顺序探测首个**绝对路径**（自动忽略相对路径与未设值）且包含 `src/guard/cli.mjs` 的目录，绝不回退到工作区 `.`（以防不可信仓库劫持）。守护 Hook 通过 `openTranscriptFileSafe` 校验配置 `brain/` 根目录归属与期望 `conversation_id` 后流式读取已校验的 fd，读写 `<dataDir>/guard.sqlite`（WAL 模式 + 共享截止时间预算 + `BEGIN IMMEDIATE` CAS 非回退 `claimGuardCheckpoint` / `saveGuardState` 与写入宽限复核，超时自动回滚并返回 `{}` 且不标记未完成检查点），与 `index.sqlite` 彻底隔离。快速会话目录探测从文件末尾最多回扫 `512 KiB` 提取最新 `approx_steps` 与 `updated_at`。
- **低侵入压缩回水（`<= 12,000` UTF-8 字节）**：仅在检测到新鲜 `CHECKPOINT`（首次运行历史遗留间距 `> 8` 步自动跳过）时注入 `{"injectSteps":[{"systemMessage":{"systemMessage": ...}}]}`，**绝不附带 `metadata` 属性**（规避 Antigravity 2.38.0 panic），兼容识别 v1 与 v2 回水标记防重放；普通未压缩轮次仅在全生命周期**首次**跨过 `150k` 甜点区时注入一次温和交接停手提示（受每会话持久锁存器保护，不要求只读任务写盘），其余轮次均返回 `{}` 保持 Prompt Cache 零扰动。
- **智能清洗、路径消毒与工作区感知**：剥离外层 XML 样板与尾部系统消息，过滤裸 `/compact`（保留带指令的 `/compact <instructions>`）与低信息短回复，折叠 `> 500` 字符长粘贴，对注入提示中的工作区与日志路径经 `sanitizeDisplayPath` 剥离 `\r`/`\n`/控制字符/ANSI 转义/双向控制符（Bidi）/零宽与不可见格式化字符/Unicode Tag 块/行段分隔符与反引号并安全截断至 260 字符内，提取编辑工具修改过的文件路径（仅输出路径），并在 touched 仓库目录查找 `AGENTS.md` / `GEMINI.md`。
- **水位预警与连续压缩抑制**：追踪每轮 `PLANNER_RESPONSE` 活跃 token 并在 `150k` / `280k` / `400k` 档位去重触发 macOS 桌面通知（在 `CHECKPOINT` 时重置桌面通知档位；CLI 会话、`AGY_CONTEXT_NO_NOTIFY=1` 与测试环境仅静默桌面通知，不影响首次 `150k` 止损提示）；连续压缩 `>= 2` 次时注入 `Multi-Compaction Alert`；当历史轮次超过阈值时按预算自动精简早期时间线（保留原点 `#1` + 上次检查点前桥接摘要 + 最新轮次全文）。
- **启发式分叉历史与 Section 5 锚点保护**：Antigravity 日志不含专用已校验父 ID 血缘索引；当检测到起始步号 `> 0` 时，先通过只读 `index.sqlite` 执行**启发式 SQL 目录匹配**，缺失时回退有界目录扫描（最多 4 跳），并在打开候选 fd 后严格校验目标 `max_step` 存在性、`epoch <= hopEpoch + 5000` 与非 Home 工作区兼容性后才拼接进第 1 节，且明确标注为 `heuristic pre-branch`（启发式分支前上下文）。硬截断至 12KB 时**始终完整保留**尾部 `## 5. Post-Compact State Anchor`。默认使用中性开源锚点文案，若存在合法的 `<dataDir>/reanchor.local.md`（通过 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` 核验为常规非符号链接文件且 `<= 2048` 字节）则优先读取本地覆盖内容。
- **Fail-Open 安全兜底**：子进程捕获一切异常并输出 `{}` 退出码 `0`，绝不阻塞用户提问。

### 4. 可选本地语义与混合检索（默认关闭）

- 默认不发起任何网络请求。仅当配置了 `AGY_CONTEXT_EMBEDDING_ENDPOINT`（或 `<PLUGIN_DATA>/config.local.json`）时启用本地向量检索：省略 `mode` 时自动选择 `hybrid`（FTS5 + 余弦相似度 RRF 融合 + 首名加权，`k = 60`）；仅开启非环回远端 HTTPS 端点时，`ctx_search` 注解中的 `openWorldHint` 会切换为 `true`，且每条待向量化步骤最多截取 `2000` 字符发往所配端点。
- 未配置端点时：省略 `mode` 默认走 `fts`；`mode: "semantic"` 明确返回 `SEMANTIC_NOT_CONFIGURED`；`mode: "hybrid"` 自动降级为 FTS5 检索。若已配置端点但请求超时或暂时不可达，混合检索会回退到 FTS5 并在结果中返回 `semantic_degraded: true` 与 `semantic_error`。
- **严格环回 SSRF 守卫与环回 IP 固定**：仅允许 `http:` / `https:` 协议且主机名为 `127.0.0.1`、`::1`、`[::1]` 或 `localhost`；对环回主机在统一 `deadlineAt` 预算内解析 DNS/IP 确认全部地址为环回地址后通过 `node:http`/`node:https` 直连已校验 IP 并保留 `Host` 头（防御环回 DNS rebinding/TOCTOU），显式拒绝 3xx 重定向（`EMBEDDING_REQUEST_FAILED`）并封顶响应体 `2 MiB`；除非显式设置 `AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING=1`（远端仅放行 `https:`，不走环回 IP 固定，若为 `http:` 则抛出 `REMOTE_HTTPS_REQUIRED`），一律阻止非环回请求（`REMOTE_EMBEDDING_BLOCKED`）。
- 兼容 **OpenAI `/v1/embeddings`** 与 **Ollama `/api/embeddings`（或 `/api/embed`）** 响应格式，单次语义候选扫描严格封顶 `2000` 条记录与 `2,000,000` 字符硬上限（不豁免超长首行，按 SQLite BLOB 字节与 `\0` 安全长度双重核算，超限标记 `partial: true`），向量以 `Float32Array` BLOB 持久化缓存在 `index.sqlite` 的 `step_embeddings` 表中（在 `meta['embedding_endpoint:<model>']` 记录归一化 `origin + pathname + search` 的 SHA-256 摘要，切换同一模型的主机/路径/查询参数时自动清空旧向量而不落盘查询明文，并在读快照与 `BEGIN IMMEDIATE` 写回阶段原子复核作用域、步骤身份与 `raw_text` SHA-256）。

---

## MCP 工具参考

通过 `mcp_config.json` 注册名为 `ctx` 的本地 stdio MCP 服务（`ctx_search`/`ctx_read` 设为 `eager: true`，`ctx_sessions`/`ctx_timeline` 设为 `eager: false` 按需懒加载以压低常驻 schema 体积；4 个工具全部声明 `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`；默认 `openWorldHint: false`，仅当 `ctx_search` 启用非环回远端 HTTPS 嵌入时动态声明 `openWorldHint: true`）：

### 1. `ctx_sessions`

列出 Desktop 与 CLI 全量本地会话摘要，支持按来源、关键词、工作区与时间筛选。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `source` | `string` | 否 | `"all"` | 会话来源：`"all"` \| `"desktop"` \| `"cli"` |
| `limit` | `integer` | 否 | `15` | 返回会话数量上限（`1`–`50`） |
| `query` | `string` | 否 | — | 不区分大小写子串过滤（匹配 `conversation_id`、`first_prompt` 或 `workspaces`） |
| `workspace` | `string` | 否 | — | 不区分大小写工作区路径过滤 |
| `since` | `string` | 否 | — | ISO-8601 时间戳、epoch 毫秒或相对时间窗口（如 `"7d"`、`"24h"`、`"30m"`） |
| `exclude_conversation_id` | `string` | 否 | — | 排除指定会话 ID |
| `include_empty` | `boolean` | 否 | `false` | 是否包含无步骤且无首条提示的空会话 |
| `include_subagents` | `boolean` | 否 | `false` | 是否包含确认无用户提问且以 `SYSTEM_MESSAGE` 开头的内部子代理会话 |

### 2. `ctx_search`

支持单会话、多会话数组或通配符跨会话检索，提供 `fts`、`regex`、`semantic`（需本地端点）与 `hybrid` 四种模式。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `conversation_id` | `string` | 是* | — | 目标会话 ID，或 `"*"` 执行跨近期会话检索 |
| `conversation_ids` | `string[]` | 是* | — | 批量目标会话 ID 数组（`1`–`15` 个；与 `conversation_id` 二选一） |
| `query` | `string` | 是 | — | 检索关键词（支持 CJK/EN/独立大写 `OR`、正则或语义文本） |
| `mode` | `string` | 否 | 配向量时自动 `"hybrid"`，否则 `"fts"` | `"fts"` \| `"regex"` \| `"semantic"` \| `"hybrid"` |
| `expand` | `boolean` | 否 | `true` | FTS 模式下是否在 0 命中时启用 3 阶段同义词扩展与放宽 |
| `include_system` | `boolean` | 否 | `false` | 是否包含 `is_noise = 1` 系统/检查点/回水步骤 |
| `role` | `string` | 否 | `"all"` | `"all"` \| `"user"` \| `"assistant"` \| `"error"` \| `"tool"` \| `"system"` |
| `after_step` | `integer` | 否 | — | 起始步下界（单会话模式） |
| `before_step` | `integer` | 否 | — | 结束步上界（单会话模式） |
| `sort` | `string` | 否 | `"hybrid"` | `"hybrid"` \| `"recent"` \| `"relevance"` |
| `limit` | `integer` | 否 | `8` | 返回命中上限（`1`–`20`） |
| `exclude_conversation_id` | `string` | 否 | — | 在 `"*"` 模式下排除当前会话 |
| `source` | `string` | 否 | `"all"` | 跨会话过滤来源：`"all"` \| `"desktop"` \| `"cli"` |
| `workspace` | `string` | 否 | — | 跨会话按工作区路径过滤 |
| `max_sessions` | `integer` | 否 | `6` | `"*"` 模式下最多扫描近期会话数（`1`–`15`） |

### 3. `ctx_read`

批量回读单个会话的步骤内容、`chars` 长度与引用文件列表。**严格四选一**选区模式（互斥）：`start_step`+`end_step`、`around_step`+`window`、`steps` 或 `ranges`。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `conversation_id` | `string` | 是 | — | 目标会话 ID（不支持 `"*"`） |
| `start_step` / `end_step` | `integer` | 否* | — | 连续区间（`0 <= start_step <= end_step`） |
| `around_step` / `window` | `integer` | 否* | `window: 2` | 上下文窗口读取（`window` `0`–`10`） |
| `steps` | `integer[]` | 否* | — | 离散步骤号数组（`1`–`20` 个非负整数） |
| `ranges` | `object[]` | 否* | — | 多区间批量读取（`1`–`10` 个 `{ start_step, end_step }` 对象） |
| `role` | `string` | 否 | `"all"` | 角色过滤：`"all"` \| `"user"` \| `"assistant"` \| `"error"` \| `"tool"` \| `"system"` |
| `include_system` | `boolean` | 否 | `false` | `role === "all"` 时是否保留 `is_noise = 1` 步骤 |
| `clean_user` | `boolean` | 否 | `true` | `true` 读取清洗后的 `fts_text` 节省预算；`false` 返回原始 `raw_text` |
| `max_chars` | `integer` | 否 | `3200` | 单次文本注水预算（`200`–`3800`） |
| `source` | `string` | 否 | `"all"` | 优先匹配的 `brain/` 来源：`"all"` \| `"desktop"` \| `"cli"` |

### 4. `ctx_timeline`

浏览单个会话的关键事件时间线。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `conversation_id` | `string` | 是 | — | 目标会话 ID（不支持 `"*"`） |
| `kind` | `string` | 否 | `"all"` | `"all"` \| `"user"` \| `"files"` \| `"checkpoints"` |
| `limit` | `integer` | 否 | `20` | 返回条数上限（`1`–`50`） |
| `after_step` / `before_step` | `integer` | 否 | — | 可选步号上下界 |
| `include_system` | `boolean` | 否 | `false` | 是否包含系统噪声步骤 |
| `source` | `string` | 否 | `"all"` | 优先匹配的 `brain/` 来源：`"all"` \| `"desktop"` \| `"cli"` |

---

## 内置规则与技能

- [`rules/AGENTS.md`](./rules/AGENTS.md)：纯 Markdown 规则（无 YAML frontmatter），引导模型优先调用 `ctx_sessions` / `ctx_search` / `ctx_read` / `ctx_timeline`、将分散步骤合并为单次 `ctx_read({ ranges | steps })`、用 `ctx_search({ conversation_ids })` 批量检索、使用 `"*"` 时传入 `exclude_conversation_id` 并遵守 `Multi-Compaction Alert`。
- [`skills/context-recovery/SKILL.md`](./skills/context-recovery/SKILL.md)：压缩后与跨会话上下文恢复的标准工作流技能。

---

## 环境变量与本地语义配置

### 环境变量一览

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `AGY_CONTEXT_BRAIN_DIR` | Desktop + CLI 双目录 | 显式覆盖单一 `brain/` 根目录（所有打开、安装、卸载与清库保护仍同时防重叠检查显式覆盖、`ANTIGRAVITY_APP_DATA_DIR` 与系统默认双端 `brain/`） |
| `ANTIGRAVITY_APP_DATA_DIR` | `~/.gemini/antigravity` | 覆盖 Antigravity 应用数据根路径（若为 `antigravity` / `antigravity-cli` 则自动同时发现双端 `brain/`） |
| `AGY_CONTEXT_DATA_DIR` / `PLUGIN_DATA` | `~/.gemini/antigravity/plugin_data/agy-context` | 覆盖插件数据目录（存放 `index.sqlite`、`guard.sqlite`、`reanchor.local.md`） |
| `AGY_CONTEXT_CACHE_MAX_MB` | `256` | `index.sqlite` LRU 清理磁盘上限（MiB；设为 `0` 关闭自动清理） |
| `AGY_CONTEXT_GUARD_BUDGET_MS` | 可配置 | `PreInvocation` 守护 Hook 单次总耗时预算（毫秒；受安全上限约束，超时 fail-open 返回 `{}`） |
| `AGY_CONTEXT_NO_NOTIFY` | 未设置 | 设为 `'1'` 禁用 macOS 桌面水位与回水通知 |
| `AGY_CONTEXT_EMBEDDING_ENDPOINT` | 未设置（禁用） | 本地嵌入 API 端点（如 `http://127.0.0.1:11434/api/embeddings`） |
| `AGY_CONTEXT_EMBEDDING_MODEL` | 未设置 | 嵌入模型名（如 `nomic-embed-text`） |
| `AGY_CONTEXT_EMBEDDING_API_KEY` | 未设置 | 可选 Bearer API Key（仅从环境变量读取，不落盘） |
| `AGY_CONTEXT_EMBEDDING_TIMEOUT_MS` | 可配置 | 嵌入请求超时时间（毫秒） |
| `AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING` | 未设置 | 设为 `'1'` 显式放行非环回嵌入端点（默认严格阻止） |

### 本地环回语义检索配置示例（可选）

**Ollama 本地服务（推荐）：**

```bash
export AGY_CONTEXT_EMBEDDING_ENDPOINT="http://127.0.0.1:11434/api/embeddings"
export AGY_CONTEXT_EMBEDDING_MODEL="nomic-embed-text"
```

**OpenAI 兼容本地推理服务（如 `llama.cpp` server）：**

```bash
export AGY_CONTEXT_EMBEDDING_ENDPOINT="http://127.0.0.1:8080/v1/embeddings"
export AGY_CONTEXT_EMBEDDING_MODEL="bge-m3"
```

> 可选持久化配置：也可在 `<PLUGIN_DATA>/config.local.json` 中配置非敏感参数（`embeddingEndpoint`、`embeddingModel`、`embeddingDimensions`、`embeddingQueryInstruction`、`embeddingQueryInputType`、`embeddingPassageInputType`、`embeddingTruncate`、`embeddingMinScore`、`defaultSearchMode`、`embeddingTimeoutMs`、`allowRemoteEmbedding`、`cacheMaxMb`），环境变量优先级更高，且插件升级或重装会保留该文件；API Key（`AGY_CONTEXT_EMBEDDING_API_KEY`）仅支持从环境变量读取，不会从本地配置文件加载。可用 `npm run warmup-embeddings -- --recent 50` 提前预热最近会话向量缓存（切换模型时可加 `--prune-other-models` 清理旧模型向量）。
> 若需要个性化本地重锚提示，可在 `<dataDir>/reanchor.local.md` 创建常规非符号链接文件（`<= 2048` 字节），守护 Hook 将优先读取该文件并在 `uninstall.mjs --purge-data` 时自动保留。

---

## 从 v1 迁移、安装与自检

### 安装与从 v1 一键平滑迁移

```bash
git clone https://github.com/liangsiweiethan-wq/agy-context.git
cd agy-context

# 全新安装至 ~/.gemini/config/plugins/agy-context/
node scripts/install.mjs

# 从旧版 agy-transcript-search + agy-context-guard 迁移并自动校验清理旧插件目录（绝不修改 config.json）
node scripts/install.mjs --retire-legacy
```

- `--retire-legacy` 会校验并安全移除已确认归属的旧版 `agy-transcript-search` 与 `agy-context-guard` 插件目录，绝不修改 Antigravity `config.json`。
- `guard.sqlite` 首次读取某会话时会自动兼容迁移旧版 `<dataDir>/state/<cid>.json` 状态文件，且压缩回水同时识别 v1 与 v2 标记。
- 旧版 per-session `<dataDir>/cache/*.sqlite` 由统一 `<dataDir>/index.sqlite` 取代（可按需手动或通过旧插件卸载清理）。

### 诊断、校验与卸载

```bash
# 运行时只读健康诊断（Node 版本、FTS5/auto_vacuum、Desktop+CLI 会话数、DB 体积、语义状态与 reanchor.local.md）
node src/mcp/server.mjs --doctor
node scripts/install.mjs --doctor

# 开发校验命令
npm run check          # scripts/check.mjs：语法、版本一致性、4 工具同步、<=400 行守卫（src/scripts/test）
npm test               # 运行全量 node:test 测试套件（零外部依赖）
npm run privacy-check  # 个人路径、真实 UUID、密钥、危险调用与本地漏出扫描

# 卸载（仅移除插件文件，保留数据库与本地覆盖）
node scripts/uninstall.mjs

# 彻底卸载并清除 index.sqlite* 与 guard.sqlite*（默认保留 reanchor.local.md；若自定义 AGY_CONTEXT_DATA_DIR/PLUGIN_DATA 目录名非 agy-context，须显式传 --data-dir <dir>）
node scripts/uninstall.mjs --purge-data

# 如需连同 reanchor.local.md 一并删除：
node scripts/uninstall.mjs --purge-data --purge-local-override
```

---

## 许可证

[MIT License](./LICENSE)

# AGY Transcript Search (`agy-transcript-search`)

[English](./README_EN.md) | [安全与隐私说明](./SECURITY.md) | [更新日志](./CHANGELOG.md)

面向 Antigravity 的零外部依赖本地只读 MCP 插件：基于 Node.js 内置 `node:sqlite`（SQLite FTS5）为会话转录日志提供**增量字节偏移索引**、**中英文双语混合检索 + 同义词扩展**、**ReDoS 安全正则匹配**与**跨会话检索**，并强制所有工具返回严格控制在 `<= 4096` UTF-8 字节内，让智能体在不撑爆上下文窗口的前提下按需回查历史对话决策、报错码、文件路径与工具执行记录。

---

## 核心特性

### 1. 严格只读的增量字节偏移 SQLite FTS5 索引（Schema v5 + LRU 自动回收）

- **零侵入只读访问**：通过 `openSync(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)`（POSIX 上内核级阻止符号链接并防止 FIFO/命名管道阻塞）+ `fstatSync` 校验 `dev`/`ino` 后以 256 KiB 分块流式只读读取会话日志，绝不修改、截断或锁定 `brain/` 目录中的原始文件。
- **优先高精度日志与自动回退**：优先读取 `transcript_full.jsonl`；缺失时自动回退至 `transcript.jsonl`，当后续生成 `transcript_full.jsonl` 时自动重建缓存。
- **增量追加与抗并发写入**：在每会话独立的 SQLite 数据库（`<dataDir>/cache/<conversation_id>.sqlite`）中持久化 `byte_offset`、`source_dev`、`source_ino`、`source_mtime_ns`、`prefix_sha256`、`file_size` 与 `schema_version`（`'5'`）；每次查询仅读取新增字节，并自动跳过尚未写完的尾部半行 JSONL。
- **去重存储、压缩重建与双向查询计划优化**：Schema v5 使用无冗余内容的 `content='', contentless_delete=1` FTS5 虚拟表并在 `steps.fts_text` 未清洗变化时存 `NULL`（查询侧以 `COALESCE(s.fts_text, s.raw_text)` 透明回读，并在完整重建后执行 `VACUUM` 与 `WAL` 截断检查点以释放空闲页；若因超时分段提交则通过 `vacuum_pending` 在后续完成时补齐压缩），显著降低缓存磁盘占用；广域检索通过 `steps_fts CROSS JOIN steps s` 强制优先驱动倒排索引，窄范围（`<= 1000` 步）`after_step`/`before_step` 查询则保留主键范围索引避免额外扫描。
- **安全自动 LRU 缓存回收（`src/cache-gc.mjs`）**：热缓存命中时按 60 秒节流刷新缓存库 `utimesSync` 时间戳（绝不触碰 `brain/` 源文件）；写入或跨会话检索结束后按 5 分钟节流与协同时限先仅通过 `mtimeNs` 统计容量（默认 `256 MiB` / `100` 个库），超限时再按表结构、`cjk_bigrams` FTS5 定义及元数据严格校验插件归属，并通过 `PRAGMA locking_mode=EXCLUSIVE` + `PRAGMA journal_mode=DELETE` 与 `BEGIN EXCLUSIVE` 验证无其他读写连接后才从旧到新清理（POSIX 持有排他锁期间即删 `.sqlite`，Windows 关闭后清理并校验 `dev`/`ino` 后处理遗留 sidecar，始终保护当前请求、跳过外部或正忙 `.sqlite` 与符号链接），默认降至上限的 85%；可通过 `AGY_TRANSCRIPT_CACHE_MAX_MB` / `AGY_TRANSCRIPT_CACHE_MAX_FILES` 调整上限（设为 `0` 关闭）。
- **自动自愈重建**：当日志被截断/重写（`fileSize < savedByteOffset`）、内容指纹变化（`prefix_sha256` / `dev` / `ino` 不匹配）、发生同大小覆盖（`mtimeNs` 变化）、源文件切换、旧版本 Schema（如 v2/v3/v4 -> v5）或真正遇到 SQLite 损坏时自动重建索引（绝不因 `SQLITE_BUSY` 等瞬态锁冲突误删缓存）。

### 2. 中英文双语检索、显式 `OR`、同义词扩展与 ReDoS 安全正则

- **英文 / 代码 / 报错码 / 路径精确匹配**：基于 FTS5 `unicode61` 分词器索引在 CJK 边界自动空格切分后的文本（支持无空格混排如 `"我们使用SQLite数据库"`、`"修复ECONNREFUSED错误"`，以及 `byte_offset`、`ECONNREFUSED`、`src/auth/token-store.mjs`），并对所有查询词进行严格双引号转义，彻底屏蔽 `-`、`/`、`.`、`:` 或 `AND`/`NOT`/`NEAR` 引发的 FTS5 语法注入或报错。
- **显式大写 `OR` 多分支检索**：双引号外的独立大写 `OR` 自动拆分为最多 8 个去重后的独立 FTS5 分支执行（超出 8 个分支时截断并标记 `branches_truncated: true`，不会退化为字面 `AND "OR"`），命中多分支的结果获得 `+15% * (matchedBranches - 1)` 加权；双引号可保护其中的 `OR` 不被拆分（同一分支内由空格分隔的 ASCII 词项按各自转义后的 FTS5 词项 `AND` 匹配，小写 `or` 与字面量 `"NOT AND OR"` 亦保留为词项精确匹配）。
- **CJK 连续 2-gram + 精确短语与单字校验**：支持汉字、假名与韩文（`Han` / `Hiragana` / `Katakana` / `Hangul`，含片假名长音符 `ー`/`ｰ`）连续片段生成重叠 2-gram（`cjk_bigrams`）配合 `unicode61` 检索；长度 ≥ 3 的 CJK 短语与单字查询均自动叠加校验，兼顾“压缩”“报错”“增量索引”等多字词召回与精确度，同时避免跨标点（如“甲乙，乙丙”误命中“甲乙丙”）或非相邻单字误命中。
- **3 阶段零命中智能扩展（`expand: true` 默认开启）**：
  - **Stage 1 (`exact`)**：精确多分支 FTS5 检索。
  - **Stage 2 (`expanded`)**：仅当 Stage 1 返回 0 命中时触发，基于内置 116 组双向中英文工程/运维/MCP/Antigravity 同义词簇（单簇最多 4 词、总计不超过 24 个子句，如 `压缩 ↔ compact/compaction`、`报错 ↔ error/exception/failure`、`限流 ↔ 429/rate-limit`、`回水 ↔ rehydrate`）自动扩展并二次校验 ≥ 3 字 CJK 同义词组（返回 `match_mode: "expanded"` 与 `expanded_terms`）。
  - **Stage 3 (`relaxed`)**：仅当 Stage 1 与 Stage 2 均 0 命中时触发，支持将单分支或多分支中的多词组合拆解并过滤常见中英文虚词/停用词（如 `the`/`of`/`的`/`在`/`和`），放宽为最多 8 个去重单元的 `OR` 检索（命中时返回 `match_mode: "relaxed"`；若全部阶段均 0 命中则返回 `match_mode: "exact"`）。
- **双层 ReDoS 安全正则检索（`mode: "regex"`）**：第一层通过线性静态 AST/栈扫描校验正则（限制长度 `<= 200`、禁止反向引用 `\1`/`\k<...>`、环视 `(?=...)`/`(?<=...)`、外层重复次数 `max > 1` 的嵌套量词与带量词分支如 `(a+)+`/`(a|b)+`、未间隔固定原子（`min === max >= 1`）的相邻可变长量词、`> 8` 个可变长量词、`> 4` 个无界量词及超大重复次数 `{n,m}`，编译为 `'iu'` 并对非法模式抛出 `INVALID_REGEX`）；第二层将正则批处理（每批 `25` 步）卸载到独立 `node:worker_threads`（`src/regex-worker.mjs`）并行冷启动并以 `SharedArrayBuffer`/`Atomics.wait()` 同步等待，预算按热 Worker 单会话 `250 ms` / 跨会话 `600 ms`（进程内首次冷启动设 `1500 ms` / `2000 ms` 上限）分配——Worker 内正则匹配超时立即 `worker.terminate()` 硬抢占中止回溯并返回 `partial: true`，防止正则回溯卡死主 stdio 事件循环；前置/穿插的同步 SQLite 查询与增量断点提交则配合协作式超时校验（`busy_timeout` 钳制至 `0 ms` 级并预留约 `50 ms` 提交窗口）。
- **三种排序模式（`sort`）**：
  - `hybrid`（默认）：综合 BM25 相关性（60%）、步骤近因度（32%）、高信号角色加权（`USER_INPUT` / `PLANNER_RESPONSE` +0.12，`ERROR_MESSAGE` +0.08）以及跨分支/跨会话近因权重。
  - `recent`：按最新步骤（跨会话时结合会话最近更新时间）倒序返回。
  - `relevance`：按 BM25 相关性优先排序。

### 3. XML 样板剥离、`is_noise` 降噪、渐进披露与硬性 4096 字节上限

- **高信号保留、XML 清洗与噪声抑制**：Schema v5 在 `steps` 表中保留原样 `raw_text`（`USER_INPUT` 原样保留最多 `16,000` 字符且不剥离 XML 标签，供 `transcript_read_steps` 与 `LENGTH(raw_text) AS chars` 使用），对经过清洗且与原文不同的 `USER_INPUT` 写入 `fts_text`（`NULL` 表示与 `raw_text` 一致，全样板清洗后存空串 `''`），供 `steps_fts`、FTS 校验、非系统正则与摘要使用。线性扫描剥离 `<USER_REQUEST>` 外围的 `<ADDITIONAL_METADATA>`、`<USER_SETTINGS>`、`<USER_SETTINGS_CHANGE>`、`<CONTEXT_SUMMARY>` 及尾部注入的 `The following is a <SYSTEM_MESSAGE> not actually sent by the user. ... <SYSTEM_MESSAGE>...</SYSTEM_MESSAGE>` 样板并解包 `<USER_REQUEST>`（保留正文内的字面 XML 标签），将 `SYSTEM_MESSAGE`、`CHECKPOINT` 及行首锚定的回水/系统注入记录标记为 `is_noise = 1`（默认屏蔽，可通过 `include_system: true` 或 `role: "system"` 显式召回）。
- **渐进式披露（`chars` 与 `around_step`）**：所有命中（`hits`）、时间线条目（`entries`）与步骤（`steps`）均附带整数字段 `chars`（`LENGTH(raw_text)`），方便智能体评估步长后通过 `transcript_read_steps` 的 `around_step`/`window` 或 `start_step`..`end_step` 精确回读上下文。
- **精确二分预算守卫**：全部 4 个工具（`transcript_list_sessions`、`transcript_search`、`transcript_read_steps`、`transcript_timeline`）共享 `fitPayloadToByteLimit(..., 4096)`，通过精确二分文本长度充分利用 `<= 4096` UTF-8 字节上限；会话列表超限裁剪时优先保留每条会话的主工作区路径并裁剪尾部条数，而不是整批清空全部 `workspaces`（同时确保包括错误响应在内的全部输出恒为合法 JSON）。

---

## MCP 工具参考

插件通过 `mcp_config.json` 注册本地 stdio MCP 服务（`node ${PLUGIN_ROOT}/src/mcp-server.mjs`），提供以下 4 个**只读、非破坏性、幂等**工具（均配置 `eager: true`）：

### 1. `transcript_list_sessions`

按最近修改时间倒序列出本地 Antigravity 会话摘要，支持按关键词或工作区过滤，快速定位跨会话的 `conversation_id`。通过 `opendirSync()` 流式遍历最多 `500` 个根目录条目，并流式只读最多 `120` 个候选会话的头部 64 KiB 与尾部 16 KiB（对以 `SYSTEM_MESSAGE` 开头且头尾均无用户输入的会话附加最多 `2 MiB` 的有界中段探测，触及上限或时限时 fail-open 保留），总协作式耗时上限 `500 ms`。默认过滤确认无用户提问且以 `SYSTEM_MESSAGE` 开头的内部子代理/Swarm 会话，并过滤技能/缓存等内部目录误识别。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `limit` | `integer` | 否 | `10` | 返回会话数量上限（`1`–`30`） |
| `query` | `string` | 否 | — | 不区分大小写子串过滤（匹配 `conversation_id`、`first_prompt` 或 `workspaces`） |
| `workspace` | `string` | 否 | — | 不区分大小写工作区路径子串过滤 |
| `include_empty` | `boolean` | 否 | `false` | 是否包含无步骤且无首条提示词的空会话 |
| `include_subagents` | `boolean` | 否 | `false` | 是否包含无用户提问且以 `SYSTEM_MESSAGE` 开头的内部子代理/Swarm 会话（启用时标注 `is_subagent: true`） |

### 2. `transcript_search`

在指定会话中检索（传入合法 `conversation_id`），或传入哨兵值 `"*"` 在最近多个会话中执行**跨会话检索**（全局严格执行 Stage 1 → Stage 2 → Stage 3，冷启动且 `> 25 MiB` 的超大未缓存文件自动跳过并计入 `skipped_large`，总限时 FTS `5000 ms` / Regex 热态 `600 ms`、首次冷启动 `2000 ms`）。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `conversation_id` | `string` | 是 | — | 会话 ID（匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`），或 `"*"` 表示跨近期会话检索 |
| `query` | `string` | 是 | — | 搜索词（支持中英文、代码符号、独立大写 `OR`，或 `mode="regex"` 下的安全正则） |
| `mode` | `string` | 否 | `"fts"` | 检索模式：`"fts"`（全文检索）\| `"regex"`（ReDoS 安全正则） |
| `expand` | `boolean` | 否 | `true` | FTS 模式下是否在 0 命中时启用中英同义词扩展与放宽检索 |
| `include_system` | `boolean` | 否 | `false` | 是否包含被 `is_noise` 标记的系统/检查点/回水噪声步骤 |
| `role` | `string` | 否 | `"all"` | 角色过滤：`"all"` \| `"user"` \| `"assistant"` \| `"error"` \| `"tool"` \| `"system"` |
| `after_step` | `integer` | 否 | — | 仅返回 `step_index >= after_step` 的步骤（仅单会话模式可用） |
| `before_step` | `integer` | 否 | — | 仅返回 `step_index <= before_step` 的步骤（仅单会话模式可用） |
| `sort` | `string` | 否 | `"hybrid"` | 排序方式：`"hybrid"` \| `"recent"` \| `"relevance"` |
| `limit` | `integer` | 否 | `8` | 返回条数上限（`1`–`20`） |
| `max_sessions` | `integer` | 否 | `6` | 跨会话模式下最多扫描的近期会话数（`1`–`15`，仅 `conversation_id="*"` 可用） |
| `workspace` | `string` | 否 | — | 跨会话模式下按工作区子串过滤候选会话（仅 `conversation_id="*"` 可用） |

### 3. `transcript_read_steps`

回读单个会话的原始步骤内容、`chars` 长度与引用文件列表。支持**范围读取**（必须同时提供 `start_step` 与 `end_step`）或**上下文窗口读取**（提供 `around_step` 及可选 `window`，两者严格互斥）。单次最多返回 `50` 步；若区间内存在更多步骤，响应将标记 `truncated: true` 并返回 `next_step` 用于翻页续读。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `conversation_id` | `string` | 是 | — | 会话 ID（不支持 `"*"`） |
| `start_step` | `integer` | 否* | — | 起始步骤号（`>= 0`；须与 `end_step` 成对提供，与 `around_step`/`window` 互斥） |
| `end_step` | `integer` | 否* | — | 结束步骤号（`>= start_step`；须与 `start_step` 成对提供，与 `around_step`/`window` 互斥） |
| `around_step` | `integer` | 否* | — | 上下文中心步骤号（`>= 0`；与 `start_step`/`end_step` 互斥） |
| `window` | `integer` | 否 | `2` | `around_step` 前后扩展步数（`0`–`10`；仅可与 `around_step` 搭配） |
| `max_chars` | `integer` | 否 | `3200` | 文本预算字符数（`200`–`3800`），超长步骤按预算公平截断 |

> \* `transcript_read_steps` 必须且只能二选一提供：`start_step` + `end_step`，或 `around_step`（可选 `window`）。

### 4. `transcript_timeline`

按倒序浏览单个会话的去噪时间线（用户输入、涉及文件或全部关键节点，每条附带洁净摘要与 `chars`），快速定位需要进一步搜索或回读的 `step_index` 区间。

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `conversation_id` | `string` | 是 | — | 会话 ID（不支持 `"*"`） |
| `kind` | `string` | 否 | `"all"` | 时间线过滤：`"all"` \| `"user"` \| `"files"` |
| `limit` | `integer` | 否 | `20` | 返回条数上限（`1`–`50`） |
| `include_system` | `boolean` | 否 | `false` | 是否包含被 `is_noise` 标记的系统/检查点/回水噪声步骤 |

---

## 前置条件与安全隐私披露

### 运行前置条件

1. **Node.js ≥ 22.17.0**（原生免参数使用内置 `node:sqlite` 的 `DatabaseSync` 与 FTS5，**零第三方 npm 依赖**）。
2. 本地存在 Antigravity 会话日志目录（默认 `~/.gemini/antigravity/brain/<conversation_id>/.system_generated/logs/`）。

### 本地读写路径清单（全平台）

| 用途 | 读写权限 | 路径 |
|---|---|---|
| Antigravity 会话转录日志 | **严格只读** | `~/.gemini/antigravity/brain/<conversation_id>/.system_generated/logs/{transcript_full.jsonl,transcript.jsonl}` |
| 插件安装目录 | 安装 / 卸载写入 | `~/.gemini/config/plugins/agy-transcript-search/` |
| SQLite FTS5 索引缓存目录（POSIX `0o700`） | 读写 | `~/.gemini/antigravity/plugin_data/agy-transcript-search/cache/` |
| 单会话 SQLite 缓存文件（POSIX `0o600`） | 读写 | `~/.gemini/antigravity/plugin_data/agy-transcript-search/cache/<conversation_id>.sqlite` |

> 在 Windows 上，POSIX 权限位为无操作（no-op），由操作系统用户目录 ACL 控制 `%USERPROFILE%\.gemini\antigravity\plugin_data\agy-transcript-search\` 的访问权限。

**环境变量覆盖（可选）**：
- `AGY_TRANSCRIPT_SEARCH_BRAIN_DIR`：显式覆盖 `brain/` 根目录路径。
- `AGY_TRANSCRIPT_SEARCH_DATA_DIR`（或 `PLUGIN_DATA`）：显式覆盖插件数据根目录（缓存将存放在 `<dataDir>/cache/`）。
- `ANTIGRAVITY_APP_DATA_DIR`：显式覆盖 Antigravity 应用数据前缀（默认 `~/.gemini/antigravity`）。
- `AGY_TRANSCRIPT_CACHE_MAX_MB`：覆盖 LRU 自动回收的缓存磁盘上限（整数 MiB，默认 `256`，设为 `0` 关闭容量上限）。
- `AGY_TRANSCRIPT_CACHE_MAX_FILES`：覆盖 LRU 自动回收的缓存库数量上限（整数，默认 `100`，设为 `0` 关闭数量上限）。

### 安全防护机制

- **路径穿越与符号链接逃逸防护**：拒绝任何包含 `/`、`\`、`..`、`%`、`:`、空白符、NUL 字节、前导 `.`、末尾 `.` 或 Windows 保留设备名（`CON`/`NUL`/`COM1` 等）的 `conversation_id`；逐级通过 `lstatSync()` 验证 `<conversation_id>/.system_generated/logs` 不含符号链接并绑定目录 `dev`/`ino` 身份与精确 `realpathSync()` 路径，POSIX 上以 `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` + `fstat` 核验 `dev`/`ino`（防止符号链接跟随与 FIFO 阻塞；Windows 无内核级 `O_NOFOLLOW`/`O_NONBLOCK`，通过预检 `lstatSync` + 精确 `realpathSync` + 打开后 `lstatSync`/`fstatSync` `dev`/`ino` 二次核验窄化重解析点窗口），同时禁止缓存目录与 `brain/` 重叠。
- **零外网与零凭据访问**：纯本地 stdio MCP 通信，零 HTTP 服务监听、零外网请求、零读取 OAuth/API Key 或系统钥匙串。
- **私有缓存权限**：macOS 与 Linux 上自动强制 `cache/` 为 `0o700`、`.sqlite`（含 `-wal` / `-shm`）为 `0o600`。

---

## 安装、自检与卸载

### 安装

```bash
git clone https://github.com/liangsiweiethan-wq/agy-transcript-search.git
cd agy-transcript-search
node scripts/install.mjs
```

安装脚本会校验 Node.js ≥ 22.17.0 及 `node:sqlite` FTS5 可用性，先在临时暂存目录校验 `plugin.json`、`mcp_config.json`（含全部 4 个 `eager: true` 工具）与全部运行时模块，再在交换前后复核目标所有权并原子替换 `~/.gemini/config/plugins/agy-transcript-search/`（替换后验证通过才清理备份，失败自动回滚并跳过 `.git/`、`.github/`、`test/`、`scripts/`、`node_modules/` 与符号链接，拒绝 `.jsonl`/`.sqlite*`/`.db` 产物）。支持 `--target-dir <dir>` 或 `npm run install-plugin`。

### 开发与自检命令

```bash
npm run check          # 全部 .mjs 模块语法检查 (node --check)
npm test               # 运行单元测试与 MCP stdio 端到端测试
npm run privacy-check  # 个人路径/敏感词/不安全调用/manifest 扫描
```

### 完整卸载

```bash
# 仅移除已安装的插件文件（保留缓存数据库）
node scripts/uninstall.mjs

# 彻底卸载并安全清除插件 SQLite 缓存（仅删除 cache/*.sqlite*，目录为空时才移除并保留用户无关文件）
node scripts/uninstall.mjs --purge-data
```

卸载脚本会先校验目标目录不包含 `.git` 且 `plugin.json` 确认为 `agy-transcript-search` 后再移除插件目录；支持 `--target-dir <dir>` 与 `--data-dir <dir>` 参数。

---

## 许可证

[MIT License](./LICENSE)

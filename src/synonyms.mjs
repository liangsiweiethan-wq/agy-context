/**
 * Bidirectional CJK <-> EN synonym clusters for software engineering,
 * DevOps, runtime diagnostics, SQLite/FTS5, MCP, and Antigravity workflows.
 *
 * All CJK entries must be >= 2 characters (1-char CJK terms are intentionally excluded).
 */

export const MAX_SYNONYMS_PER_TERM = 4;
export const MAX_EXPANDED_CLAUSES = 24;

const HAS_CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u30FC\uFF70]/u;

export const SYNONYM_CLUSTERS = Object.freeze([
  // Core Antigravity / MCP / Context / Session
  ['压缩', 'compact', 'compaction', 'compress'],
  ['回水', '重水合', 'rehydrate', 'rehydration'],
  ['会话', '对话', 'session', 'conversation'],
  ['跨会话', '多会话', 'cross-session', 'multi-session'],
  ['上下文', 'context', 'ctx'],
  ['提示词', 'prompt', 'prompts'],
  ['智能体', '子代理', 'agent', 'subagent'],
  ['插件', '扩展', 'plugin', 'extension'],
  ['工作区', 'workspace', 'repo', 'repository'],
  ['检查点', '快照', 'checkpoint', 'snapshot'],
  ['摘要', '总结', 'summary', 'summarize'],
  ['时间线', 'timeline', 'history'],
  ['工具调用', 'tool-call', 'tool_call', 'mcp'],
  ['标准输入输出', 'stdio', 'json-rpc', 'jsonrpc'],
  ['产物', '工件', 'artifact', 'artifacts'],
  ['技能', 'skill', 'skills'],
  ['规则', '约束', 'rule', 'rules'],
  ['工作流', '流水线', 'workflow', 'pipeline'],
  ['截断', '裁剪', 'truncate', 'truncation'],
  ['噪音', '噪声', 'noise', 'boilerplate'],

  // Errors, Debugging & Diagnostics
  ['报错', '错误', 'error', 'exception', 'failure'],
  ['崩溃', '闪退', 'crash', 'panic', 'segfault'],
  ['警告', '告警', 'warn', 'warning', 'alert'],
  ['堆栈', '调用栈', 'stacktrace', 'backtrace', 'stack'],
  ['调试', '断点', 'debug', 'debugger', 'breakpoint'],
  ['日志', 'log', 'logs', 'logging'],
  ['排查', '诊断', 'diagnose', 'troubleshoot', 'triage'],
  ['复现', '重现', 'repro', 'reproduce', 'reproduction'],
  ['兜底', '降级', 'fallback', 'degrade', 'degradation'],
  ['重试', '退避', 'retry', 'backoff'],
  ['修复', '补丁', 'fix', 'patch', 'hotfix'],
  ['回归', 'regression', 'regress'],
  ['根因', '原因', 'root-cause', 'cause'],
  ['断言', 'assert', 'assertion'],

  // Storage, SQLite, Search & Indexing
  ['索引', 'index', 'fts5', 'indexing'],
  ['重建索引', '重索引', 'reindex', 'rebuild'],
  ['缓存', 'cache', 'caching', 'cached'],
  ['数据库', 'sqlite', 'database', 'db'],
  ['查询', '检索', 'query', 'search', 'lookup'],
  ['分词', '分词器', 'tokenize', 'tokenizer', 'bigram'],
  ['事务', '数据库事务', 'transaction', 'atomicity', 'atomic'],
  ['损坏', '畸形', 'corrupt', 'corruption', 'malformed'],
  ['偏移量', '偏移', 'offset', 'byte_offset'],
  ['增量', 'incremental', 'delta'],
  ['分页', '游标', 'pagination', 'cursor', 'next_step'],
  ['表结构', '模式', 'schema', 'table'],
  ['排序', '排名', 'sort', 'ranking', 'bm25'],
  ['去重', 'dedup', 'dedupe', 'deduplicate'],
  ['同义词', '近义词', 'synonym', 'synonyms'],

  // Security, Auth, Permissions & Filesystem
  ['权限', 'permission', 'permissions', 'auth', 'acl'],
  ['认证', '鉴权', 'authentication', 'oauth', 'token'],
  ['授权', 'authorization', 'rbac', 'scope'],
  ['符号链接', '软链接', 'symlink', 'symlinks'],
  ['路径穿越', '目录穿越', 'traversal', 'path-traversal'],
  ['沙箱', '隔离', 'sandbox', 'isolation'],
  ['脱敏', '隐私', 'redact', 'redaction', 'privacy'],
  ['密钥', '凭据', 'secret', 'credential', 'apikey'],
  ['签名', '校验', 'signature', 'verify', 'checksum'],
  ['哈希', '摘要值', 'hash', 'sha256', 'digest'],
  ['漏洞', '安全', 'vulnerability', 'cve', 'security'],
  ['注入', 'injection', 'sqli', 'xss'],
  ['白名单', 'allowlist', 'whitelist'],
  ['黑名单', 'blocklist', 'blacklist'],
  ['只读', 'readonly', 'read-only'],
  ['清理', '净化', 'sanitize', 'sanitization', 'escape'],

  // Concurrency, Performance & Runtime
  ['并发', '竞态', 'concurrent', 'concurrency', 'race'],
  ['互斥锁', '死锁', 'mutex', 'deadlock', 'lock'],
  ['异步', 'async', 'asynchronous', 'promise'],
  ['阻塞', '卡死', 'block', 'blocking', 'hang'],
  ['超时', 'timeout', 'timed-out', 'deadline'],
  ['限流', '速率限制', '429', 'rate-limit', 'throttle'],
  ['内存', '堆内存', 'memory', 'heap', 'oom'],
  ['泄漏', '内存泄漏', 'leak', 'memleak'],
  ['性能', '基准', 'perf', 'performance', 'benchmark'],
  ['延迟', '耗时', 'latency', 'slow'],
  ['吞吐量', '吞吐', 'throughput', 'qps'],
  ['队列', 'queue', 'backlog'],
  ['流式', '流处理', 'stream', 'streaming'],
  ['配额', '额度', 'quota', 'budget'],

  // Network, HTTP & Serialization
  ['代理', '正向代理', 'proxy', 'upstream'],
  ['网关', 'gateway', 'ingress'],
  ['连接拒绝', 'econnrefused', 'refused', 'unreachable'],
  ['断连', '连接重置', 'econnreset', 'disconnect'],
  ['跨域', 'cors', 'preflight'],
  ['请求头', '响应头', 'header', 'headers'],
  ['载荷', '请求体', 'payload', 'body'],
  ['端点', '接口', 'endpoint', 'route'],
  ['套接字', '端口', 'socket', 'port'],
  ['证书', 'tls', 'ssl', 'https'],
  ['序列化', '反序列化', 'serialize', 'deserialize', 'json'],
  ['编码', '乱码', 'utf8', 'utf-8', 'encoding'],

  // Git, CI/CD, Testing & Deployment
  ['回滚', '回退', 'rollback', 'revert'],
  ['提交', '代码提交', 'commit', 'commits'],
  ['分支', 'branch', 'branches'],
  ['合并', '变基', 'merge', 'rebase'],
  ['冲突', 'conflict', 'conflicts'],
  ['拉取请求', 'merge-request', 'pull-request'],
  ['差异', '对比', 'diff', 'compare'],
  ['测试', '单测', 'test', 'tests', 'unittest'],
  ['覆盖率', 'coverage', 'cov'],
  ['构建', '编译', 'build', 'compile'],
  ['部署', '发布', 'deploy', 'deployment', 'release'],
  ['容器', '镜像', 'docker', 'container', 'image'],
  ['环境变量', '配置', 'env', 'config', 'configuration'],
  ['依赖', '包管理', 'dependency', 'dependencies', 'npm'],

  // Files, Strings, Regex & Tooling
  ['正则', '正则表达式', 'regex', 'regexp'],
  ['回溯', '灾难性回溯', 'redos', 'backtracking'],
  ['换行符', 'newline', 'crlf', 'lf'],
  ['文件句柄', '描述符', 'fd', 'emfile', 'descriptor'],
  ['路径', '目录', 'path', 'filepath', 'directory'],
  ['权限不足', 'eacces', 'eperm', 'denied'],
  ['找不到文件', 'enoent', 'not-found', 'missing'],
  ['安装', '卸载', 'install', 'uninstall'],
  ['升级', '迁移', 'upgrade', 'migrate', 'migration'],
  ['重构', 'refactor', 'refactoring'],
  ['脚本', '命令行', 'script', 'cli'],
].map((cluster) => Object.freeze([...cluster])));

const CJK_INDEX = new Map();
const LATIN_INDEX = new Map();

function isCjkTerm(term) {
  return HAS_CJK_RE.test(term);
}

for (const cluster of SYNONYM_CLUSTERS) {
  for (const term of cluster) {
    if (isCjkTerm(term)) {
      if (Array.from(term).length < 2) {
        throw new Error(`Invalid 1-char CJK synonym entry: ${term}`);
      }
      let list = CJK_INDEX.get(term);
      if (!list) {
        list = [];
        CJK_INDEX.set(term, list);
      }
      list.push(cluster);
    } else {
      const key = term.toLowerCase();
      let list = LATIN_INDEX.get(key);
      if (!list) {
        list = [];
        LATIN_INDEX.set(key, list);
      }
      list.push(cluster);
    }
  }
}

/**
 * Look up deduplicated synonym alternatives for a single term.
 * Case-insensitive for Latin/symbol terms; exact match for CJK terms.
 * Excludes the input term itself and caps output at maxAlts.
 */
export function expandTermSynonyms(term, maxAlts = MAX_SYNONYMS_PER_TERM) {
  if (typeof term !== 'string') return [];
  const trimmed = term.trim();
  if (!trimmed) return [];

  const cap = Number.isFinite(maxAlts)
    ? Math.max(0, Math.floor(maxAlts))
    : MAX_SYNONYMS_PER_TERM;
  if (cap === 0) return [];

  const inputIsCjk = isCjkTerm(trimmed);
  const inputLower = trimmed.toLowerCase();
  const clusters = inputIsCjk
    ? CJK_INDEX.get(trimmed)
    : LATIN_INDEX.get(inputLower);

  if (!clusters || clusters.length === 0) {
    return [];
  }

  const out = [];
  const seenCjk = new Set();
  const seenLatin = new Set();

  for (const cluster of clusters) {
    for (const candidate of cluster) {
      const candIsCjk = isCjkTerm(candidate);
      if (inputIsCjk) {
        if (candIsCjk && candidate === trimmed) continue;
      } else if (!candIsCjk && candidate.toLowerCase() === inputLower) {
        continue;
      }

      if (candIsCjk) {
        if (seenCjk.has(candidate)) continue;
        seenCjk.add(candidate);
      } else {
        const candLower = candidate.toLowerCase();
        if (seenLatin.has(candLower)) continue;
        seenLatin.add(candLower);
      }

      out.push(candidate);
      if (out.length >= cap) {
        return out;
      }
    }
  }

  return out;
}

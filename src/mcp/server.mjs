#!/usr/bin/env node
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { PACKAGE_VERSION, PLUGIN_ID, SCHEMA_VERSION, isPlainObject, readLocalConfigFile } from '../core/config.mjs';
import { assertDataOutsideBrainDirs, collectCandidateBrainRoots, resolveBrainRoots, resolveDataDir, resolveGuardDbPath, resolveIndexDbPath, resolveLocalReanchorPath } from '../core/paths.mjs';
import { findNonDirAncestor, isGenuineCorruptionError, isSqliteBusyOrLocked } from '../core/sqlite.mjs';
import { inspectGuardSchema } from '../guard/state.mjs';
import { assertExistingDbPathsSafe, inspectSchemaState } from '../index/db.mjs';
import { resolveSemanticConfig } from '../semantic/provider.mjs';
import { TOOL_DEFINITIONS, buildToolDefinitions, executeToolCall, sanitizeErrorMessage, sanitizeIdentifierEcho } from './tools.mjs';

export const SERVER_INFO = Object.freeze({ name: PLUGIN_ID, version: PACKAGE_VERSION });
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const MAX_LINE_BYTES = 16 * 1024 * 1024;

const isValidJsonRpcId = id => typeof id === 'string' || (typeof id === 'number' && Number.isInteger(id));
const makeErrorResponse = (id, code, message, data) => ({ jsonrpc: '2.0', id, error: data === undefined ? { code, message: sanitizeErrorMessage(message) } : { code, message: sanitizeErrorMessage(message), data: typeof data === 'string' ? sanitizeErrorMessage(data) : data } });

function statSizeSafe(filePath) {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) return { exists: false, size_bytes: 0, error: 'SYMLINK_NOT_ALLOWED' };
    if (!st.isFile()) return { exists: false, size_bytes: 0, error: 'INVALID_DATA_FILE' };
    if (Number(st.nlink) > 1) return { exists: false, size_bytes: 0, error: 'HARDLINK_NOT_ALLOWED' };
    return { exists: true, size_bytes: st.size };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return findNonDirAncestor(filePath)
        ? { exists: false, size_bytes: 0, error: 'INVALID_DATA_DIR' }
        : { exists: false, size_bytes: 0 };
    }
    if (err?.code === 'ENOTDIR') return { exists: false, size_bytes: 0, error: 'INVALID_DATA_DIR' };
    return { exists: false, size_bytes: 0, error: err?.code || String(err?.message || err) };
  }
}

function inspectGuardDb(dataDir, dbPath, sizeBytes, outsideBrain, brainOverlapErr) {
  if (!outsideBrain) return { guard_ok: false, guard_error: brainOverlapErr?.code || 'CACHE_BRAIN_OVERLAP' };
  let db = null;
  try {
    const exists = assertExistingDbPathsSafe(dataDir, dbPath);
    if (!exists || !sizeBytes) return { guard_ok: true };
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 500;');
    const st = inspectGuardSchema(db);
    if (!st.hasTable || !st.coreOk) {
      return { guard_ok: false, guard_error: 'CORRUPT_OR_INCOMPLETE_GUARD_DB' };
    }
    db.prepare('SELECT conversation_id FROM guard_state LIMIT 1').all();
    return st.missingCols.length === 0 ? { guard_ok: true } : { guard_ok: true, guard_needs_migration: true };
  } catch (err) {
    if (isSqliteBusyOrLocked(err)) return { guard_ok: false, guard_busy: true, guard_error: 'SQLITE_BUSY' };
    if (err?.code === 'ERR_SQLITE_ERROR' || isGenuineCorruptionError(err)) {
      return { guard_ok: false, guard_error: 'CORRUPT_OR_INCOMPLETE_GUARD_DB' };
    }
    return { guard_ok: false, guard_error: err?.code || 'GUARD_DB_INVALID' };
  } finally {
    if (db?.isOpen !== false) db?.close();
  }
}

function inspectIndexSchema(dataDir, dbPath, sizeBytes) {
  const base = { expected_schema_version: SCHEMA_VERSION, schema_version: null, schema_ok: true, schema_needs_rebuild: false };
  let db = null;
  try {
    const exists = assertExistingDbPathsSafe(dataDir, dbPath);
    if (!exists || !sizeBytes) return base;
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 500;');
    const st = inspectSchemaState(db);
    const actual = st.schemaVersion !== null && st.schemaVersion !== undefined ? String(st.schemaVersion) : null;
    if (st.isEmpty) return { ...base, schema_needs_rebuild: true };
    if (actual !== null && actual !== '1' && actual !== SCHEMA_VERSION) {
      return { ...base, schema_version: actual, schema_ok: false, schema_error: 'UNSUPPORTED_SCHEMA_VERSION' };
    }
    if (actual === SCHEMA_VERSION && st.schemaComplete) {
      const embeddingCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM step_embeddings').get()?.cnt ?? 0);
      return { ...base, schema_version: actual, embedding_count: embeddingCount };
    }
    const schemaError = actual === '1' ? 'LEGACY_SCHEMA_NEEDS_REBUILD' : 'CORRUPT_OR_INCOMPLETE_SCHEMA';
    return { ...base, schema_version: actual, schema_ok: false, schema_needs_rebuild: true, schema_error: schemaError };
  } catch (err) {
    if (isSqliteBusyOrLocked(err)) return { ...base, schema_ok: false, schema_busy: true, schema_error: 'SQLITE_BUSY' };
    return { ...base, schema_ok: false, schema_error: err?.code || 'SCHEMA_PROBE_FAILED' };
  } finally {
    if (db?.isOpen !== false) db?.close();
  }
}

function inspectLocalReanchorNote(reanchorPath) {
  let fd = null;
  try {
    const st = lstatSync(reanchorPath, { bigint: true });
    if (st.isSymbolicLink() || !st.isFile() || st.size === 0n || st.size > 2048n) return { path: reanchorPath, present: false };
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
    fd = openSync(reanchorPath, flags);
    const fdStat = fstatSync(fd, { bigint: true });
    if (!fdStat.isFile() || fdStat.dev !== st.dev || fdStat.ino !== st.ino || fdStat.size === 0n || fdStat.size > 2048n) {
      return { path: reanchorPath, present: false };
    }
    const buf = Buffer.allocUnsafe(Number(fdStat.size));
    const n = readSync(fd, buf, 0, buf.length, 0);
    return { path: reanchorPath, present: buf.subarray(0, n).toString('utf8').trim().length > 0 };
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { path: reanchorPath, present: false };
    return { path: reanchorPath, present: false, error: err?.code || String(err?.message || err) };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function probeSqlite() {
  const [major, minor] = String(process.versions.node || '').split('.').map(Number);
  const nodeOk = Number.isInteger(major) && Number.isInteger(minor) && (major > 22 || (major === 22 && minor >= 17));
  let fts5Ok = false;
  let autoVacuumOk = false;
  let db = null;
  try {
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
    autoVacuumOk = Number(db.prepare('PRAGMA auto_vacuum').get()?.auto_vacuum) === 2;
    db.exec("CREATE VIRTUAL TABLE __doc_fts USING fts5(a, tokenize='unicode61', content='', contentless_delete=1);");
    db.exec("INSERT INTO __doc_fts(rowid, a) VALUES (1, 'ok'); DELETE FROM __doc_fts WHERE rowid = 1;");
    fts5Ok = true;
  } catch {
    fts5Ok = false;
  } finally {
    if (db?.isOpen !== false) db?.close();
  }
  return { nodeVersion: process.versions.node, nodeOk, fts5Ok, autoVacuumOk };
}

export function runDoctor(opts = {}) {
  const { nodeVersion, nodeOk, fts5Ok, autoVacuumOk } = probeSqlite();
  const roots = resolveBrainRoots(opts).map(({ kind, dir }) => {
    try {
      const st = lstatSync(dir);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        const count = readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.')).length;
        return { kind, dir, exists: true, session_count: count };
      }
      return { kind, dir, exists: false, session_count: 0 };
    } catch (err) {
      return err?.code === 'ENOENT' || err?.code === 'ENOTDIR'
        ? { kind, dir, exists: false, session_count: 0 }
        : { kind, dir, exists: false, session_count: 0, error: err?.code || String(err?.message || err) };
    }
  });

  const dataDir = resolveDataDir(opts);
  let brainOverlapErr = null;
  try { assertDataOutsideBrainDirs(dataDir, collectCandidateBrainRoots(opts)); } catch (err) { brainOverlapErr = err; }
  const outsideBrain = !brainOverlapErr;

  const dbInfo = p => ({ path: p, ...statSizeSafe(p), wal_bytes: statSizeSafe(`${p}-wal`).size_bytes, shm_bytes: statSizeSafe(`${p}-shm`).size_bytes });
  const indexDb = dbInfo(resolveIndexDbPath(opts));
  Object.assign(
    indexDb,
    outsideBrain
      ? inspectIndexSchema(dataDir, indexDb.path, indexDb.size_bytes)
      : { expected_schema_version: SCHEMA_VERSION, schema_version: null, schema_ok: false, schema_needs_rebuild: false, schema_error: brainOverlapErr?.code || 'CACHE_BRAIN_OVERLAP' },
  );
  const guardDb = dbInfo(resolveGuardDbPath(opts));
  Object.assign(guardDb, inspectGuardDb(dataDir, guardDb.path, guardDb.size_bytes, outsideBrain, brainOverlapErr));

  let semantic = { configured: false, loopback_ok: false, allow_remote: false, default_mode: 'fts' };
  try {
    const semCfg = resolveSemanticConfig(opts);
    if (semCfg?.enabled || semCfg?.endpoint) {
      semantic = {
        configured: true,
        model: semCfg.model || null,
        dimensions: semCfg.dimensions ?? null,
        query_instruction_set: Boolean(semCfg.query_instruction),
        ...(semCfg.query_input_type || semCfg.passage_input_type ? { input_type: { query: semCfg.query_input_type || null, passage: semCfg.passage_input_type || null } } : {}),
        ...(semCfg.truncate ? { truncate: semCfg.truncate } : {}),
        min_score: semCfg.min_score ?? 0,
        default_mode: semCfg.default_search_mode === 'fts' ? 'fts' : 'hybrid',
        loopback_ok: Boolean(semCfg.is_loopback ?? semCfg.loopback_ok ?? true),
        allow_remote: Boolean(semCfg.allow_remote),
      };
    }
  } catch (err) {
    semantic = { configured: true, loopback_ok: false, allow_remote: false, default_mode: 'fts', error: err?.code || String(err?.message || err) };
  }

  const localCfg = readLocalConfigFile(opts);
  const localConfig = {
    path: localCfg.path,
    present: localCfg.present,
    ok: localCfg.ok,
    ...(localCfg.error ? { error: localCfg.error } : {}),
  };
  const reanchorLocal = inspectLocalReanchorNote(resolveLocalReanchorPath(opts));
  const ok = nodeOk && fts5Ok && autoVacuumOk && outsideBrain && indexDb.schema_ok && guardDb.guard_ok && localConfig.ok && (!semantic.configured || semantic.loopback_ok || semantic.allow_remote);
  return {
    ok, version: PACKAGE_VERSION, schema_version: SCHEMA_VERSION, node_version: nodeVersion,
    node_ok: nodeOk, sqlite_fts5_ok: fts5Ok, auto_vacuum_ok: autoVacuumOk, outside_brain_dirs: outsideBrain,
    data_dir: dataDir, brain_roots: roots, databases: { index_sqlite: indexDb, guard_sqlite: guardDb },
    local_config: localConfig, semantic, reanchor_local: reanchorLocal,
  };
}

export function createMcpServer(opts = {}) {
  const serverInfo = isPlainObject(opts.serverInfo)
    ? {
        name: typeof opts.serverInfo.name === 'string' && opts.serverInfo.name ? opts.serverInfo.name : SERVER_INFO.name,
        version: typeof opts.serverInfo.version === 'string' && opts.serverInfo.version ? opts.serverInfo.version : SERVER_INFO.version,
      }
    : { ...SERVER_INFO };

  const tools = Array.isArray(opts.tools) ? opts.tools : buildToolDefinitions(opts);
  const toolMap = new Map(tools.filter(t => t?.name).map(t => [t.name, t]));
  let hasInitialize = false;
  let initialized = false;
  let negotiatedProtocolVersion = null;

  async function handleToolCall(name, rawArgs = {}, callOpts = {}) {
    const res = await executeToolCall(name, rawArgs, { ...opts, ...callOpts });
    return { content: res.content, isError: Boolean(res.isError) };
  }

  async function dispatchSingleMessage(msg) {
    if (!isPlainObject(msg)) return makeErrorResponse(null, -32600, 'Invalid Request');
    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
    const rawId = hasId ? msg.id : null;
    if (hasId && !isValidJsonRpcId(rawId)) return makeErrorResponse(null, -32600, 'Invalid Request: invalid id');
    if (msg.jsonrpc !== '2.0') return makeErrorResponse(rawId, -32600, 'Invalid Request: jsonrpc must be "2.0"');
    const method = typeof msg.method === 'string' ? msg.method : '';
    if (!method) return makeErrorResponse(rawId, -32600, 'Invalid Request: missing method');

    if (!hasId) {
      if (method === 'notifications/initialized' && hasInitialize) initialized = true;
      return null;
    }
    if (method === 'initialize') {
      const requested = typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion.trim() : '';
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
      hasInitialize = true;
      initialized = true;
      negotiatedProtocolVersion = protocolVersion;
      return { jsonrpc: '2.0', id: rawId, result: { protocolVersion, capabilities: { tools: {} }, serverInfo } };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id: rawId, result: {} };
    if (method === 'tools/list') {
      return hasInitialize && initialized ? { jsonrpc: '2.0', id: rawId, result: { tools } } : makeErrorResponse(rawId, -32002, 'Server not initialized');
    }
    if (method === 'tools/call') {
      if (!hasInitialize || !initialized) return makeErrorResponse(rawId, -32002, 'Server not initialized');
      if (!isPlainObject(msg.params)) return makeErrorResponse(rawId, -32602, 'Invalid params: params must be an object');
      const toolName = typeof msg.params.name === 'string' ? msg.params.name : '';
      const label = sanitizeIdentifierEcho(toolName);
      if (!toolName || !toolMap.has(toolName)) return makeErrorResponse(rawId, -32602, `Unknown tool: ${label}`);

      const rawArgs = msg.params.arguments;
      let parsedArgs;
      if (rawArgs === undefined || rawArgs === null) parsedArgs = {};
      else if (isPlainObject(rawArgs)) parsedArgs = rawArgs;
      else if (typeof rawArgs === 'string' && rawArgs.trim().startsWith('{')) {
        try {
          const decoded = JSON.parse(rawArgs);
          if (!isPlainObject(decoded)) return makeErrorResponse(rawId, -32602, `Invalid params: arguments for "${label}" must be a JSON object`);
          parsedArgs = decoded;
        } catch {
          return makeErrorResponse(rawId, -32602, `Invalid params: malformed JSON arguments for "${label}"`);
        }
      } else {
        return makeErrorResponse(rawId, -32602, `Invalid params: arguments for "${label}" must be an object`);
      }
      return { jsonrpc: '2.0', id: rawId, result: await handleToolCall(toolName, parsedArgs) };
    }
    return makeErrorResponse(rawId, -32601, `Method not found: ${sanitizeIdentifierEcho(method, true)}`);
  }

  async function dispatchMessage(rawMessage) {
    let parsed = rawMessage;
    if (typeof rawMessage === 'string') {
      try { parsed = JSON.parse(rawMessage); } catch { return makeErrorResponse(null, -32700, 'Parse error'); }
    }
    if (Array.isArray(parsed)) {
      if (!hasInitialize) return makeErrorResponse(null, -32600, 'Invalid Request: batch requests are not allowed before initialize');
      if (negotiatedProtocolVersion && negotiatedProtocolVersion >= '2025-06-18') {
        return makeErrorResponse(null, -32600, `Invalid Request: batch requests are not supported in protocol version ${negotiatedProtocolVersion}`);
      }
      if (parsed.length === 0) return makeErrorResponse(null, -32600, 'Invalid Request: empty batch');
      const responses = (await Promise.all(parsed.map(item => dispatchSingleMessage(item)))).filter(item => item !== null);
      return responses.length > 0 ? responses : null;
    }
    return dispatchSingleMessage(parsed);
  }

  return { serverInfo, tools, handleToolCall, dispatchMessage, get initialized() { return initialized; }, get protocolVersion() { return negotiatedProtocolVersion; } };
}

function printHelp() {
  process.stdout.write([
    `${SERVER_INFO.name} v${SERVER_INFO.version} — local read-only Antigravity context & transcript MCP server`,
    '',
    'Usage: node src/mcp/server.mjs [--help] [--version] [--doctor]',
    '',
    'Environment variables:',
    '  AGY_CONTEXT_BRAIN_DIR           Override Antigravity brain directory',
    '  AGY_CONTEXT_DATA_DIR            Override plugin data directory',
    '  ANTIGRAVITY_APP_DATA_DIR        Override Antigravity app data root',
    '  AGY_CONTEXT_EMBEDDING_ENDPOINT  Optional local OpenAI/Ollama embedding endpoint',
    '',
  ].join('\n'));
}

function startStdioServer() {
  const server = createMcpServer();
  let buffer = Buffer.alloc(0);
  let discardingOversized = false;
  let stdinEnded = false;
  let closing = false;
  let inFlight = 0;
  let dispatchChain = Promise.resolve();
  const writeJsonLine = payload => { if (!closing && !process.stdout.destroyed) process.stdout.write(`${JSON.stringify(payload)}\n`); };
  const maybeExitOnEof = () => { if (stdinEnded && inFlight === 0 && !closing) { closing = true; process.exitCode = 0; } };

  function processLine(lineText) {
    const trimmed = lineText.trim();
    if (!trimmed) return;
    inFlight += 1;
    dispatchChain = dispatchChain
      .then(() => server.dispatchMessage(trimmed))
      .then(res => { if (res !== null) writeJsonLine(res); })
      .catch(err => writeJsonLine(makeErrorResponse(null, -32603, `Internal error: ${err instanceof Error ? err.message : String(err)}`)))
      .finally(() => { inFlight -= 1; maybeExitOnEof(); });
  }

  function drainBuffer(flushTail = false) {
    while (buffer.length > 0) {
      const nl = buffer.indexOf(0x0a);
      if (discardingOversized) {
        if (nl === -1) { buffer = Buffer.alloc(0); return; }
        discardingOversized = false; buffer = buffer.subarray(nl + 1); continue;
      }
      if (nl === -1) {
        if (buffer.length > MAX_LINE_BYTES) {
          writeJsonLine(makeErrorResponse(null, -32600, 'Invalid Request: line exceeds maximum size'));
          discardingOversized = true; buffer = Buffer.alloc(0); return;
        }
        if (flushTail) { const line = buffer.toString('utf8').replace(/\r$/, ''); buffer = Buffer.alloc(0); processLine(line); }
        return;
      }
      if (nl > MAX_LINE_BYTES) {
        writeJsonLine(makeErrorResponse(null, -32600, 'Invalid Request: line exceeds maximum size'));
        buffer = buffer.subarray(nl + 1); continue;
      }
      const line = buffer.subarray(0, nl).toString('utf8').replace(/\r$/, '');
      buffer = buffer.subarray(nl + 1);
      processLine(line);
    }
  }

  const onSignal = () => {
    if (closing) return;
    closing = true; process.stdin.pause();
    if (inFlight === 0) process.exit(0);
    setInterval(() => { if (inFlight === 0) process.exit(0); }, 10).unref?.();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.stdout.on('error', err => { if (err?.code === 'EPIPE') { closing = true; process.stdin.pause(); process.exitCode = 0; } });
  process.stdin.on('data', chunk => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    if (buf.length > 0) { buffer = buffer.length === 0 ? buf : Buffer.concat([buffer, buf]); drainBuffer(false); }
  });
  process.stdin.on('end', () => { stdinEnded = true; drainBuffer(true); maybeExitOnEof(); });
  process.stdin.on('error', () => { stdinEnded = true; maybeExitOnEof(); });
  process.stdin.resume();
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try { return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (isMainModule()) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) { printHelp(); process.exit(0); }
  if (args.includes('--version') || args.includes('-v')) { process.stdout.write(`${SERVER_INFO.version}\n`); process.exit(0); }
  if (args.includes('--doctor')) {
    const report = runDoctor();
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exit(report.ok ? 0 : 1);
  }
  if (args.length > 0) { process.stderr.write(`Unknown argument(s): ${args.join(' ')}\n`); process.exit(1); }
  startStdioServer();
}

import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { MAX_RESPONSE_BYTES, PACKAGE_VERSION, SCHEMA_VERSION } from '../src/core/config.mjs';
import { closeDbQuietly, openIndexDb } from '../src/index/db.mjs';
import { syncConversationSteps } from '../src/index/sync.mjs';
import { SERVER_INFO, createMcpServer, runDoctor } from '../src/mcp/server.mjs';
import { executeToolCall, sanitizeErrorMessage, sanitizeIdentifierEcho } from '../src/mcp/tools.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MCP_SERVER_PATH = join(REPO_ROOT, 'src', 'mcp', 'server.mjs');

function trySymlink(target, linkPath, type) {
  try {
    symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (process.platform === 'win32' && err && (err.code === 'EPERM' || err.code === 'EACCES')) return false;
    throw err;
  }
}

function createJsonRpcClient(child) {
  let stdoutBuf = '';
  let stderrText = '';
  const queuedMessages = [];
  const waiters = [];

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    stdoutBuf += chunk;
    while (true) {
      const nlIdx = stdoutBuf.indexOf('\n');
      if (nlIdx === -1) break;
      const line = stdoutBuf.slice(0, nlIdx).trim();
      stdoutBuf = stdoutBuf.slice(nlIdx + 1);
      if (!line) continue;
      const parsed = JSON.parse(line);
      if (waiters.length > 0) {
        waiters.shift()(parsed);
      } else {
        queuedMessages.push(parsed);
      }
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => {
    stderrText += chunk;
  });

  function nextMessage(timeoutMs = 5000) {
    if (queuedMessages.length > 0) {
      return Promise.resolve(queuedMessages.shift());
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onMsg);
        if (idx !== -1) waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for JSON-RPC response after ${timeoutMs}ms (stderr: ${stderrText})`));
      }, timeoutMs);
      timer.unref?.();

      const onMsg = msg => {
        clearTimeout(timer);
        resolve(msg);
      };
      waiters.push(onMsg);
    });
  }

  return {
    sendRaw: line => child.stdin.write(`${line}\n`),
    sendJson: obj => child.stdin.write(`${JSON.stringify(obj)}\n`),
    nextMessage,
    getStderr: () => stderrText,
  };
}

function writeConv(brainDir, convId, records, mtimeSec = null) {
  const logsDir = join(brainDir, convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const filePath = join(logsDir, 'transcript_full.jsonl');
  const body = Array.isArray(records) ? `${records.map(r => JSON.stringify(r)).join('\n')}\n` : records;
  writeFileSync(filePath, body, 'utf8');
  if (mtimeSec !== null) {
    utimesSync(filePath, mtimeSec, mtimeSec);
  }
  return filePath;
}

describe('MCP stdio server v2 end-to-end', () => {
  it('handles full JSON-RPC 2.0 stdio lifecycle, all 4 ctx_* tools <=4096B, and clean shutdown', async (t) => {
    const sandbox = mkdtempSync(join(tmpdir(), 'agy-ctx-stdio-'));
    const appDataDir = join(sandbox, 'antigravity');
    const brainDir = join(appDataDir, 'brain');
    const dataDir = join(sandbox, 'plugin_data');
    mkdirSync(brainDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const baseSec = 1_764_600_000;
    const bigCjkPad = '跨会话超长多字节中文预算控制验证文本'.repeat(180);

    writeConv(
      brainDir,
      'conv-stdio-a',
      [
        { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '2026-12-01T08:00:00Z', content: 'STDIO_NOISE_KEY system banner' },
        {
          step_index: 1,
          source: 'USER',
          type: 'USER_INPUT',
          created_at: '2026-12-01T08:01:00Z',
          content: 'Active Workspaces: /srv/projects/posix-app\n\n<USER_REQUEST>\n实现精确 压缩 与 byte_offset 校验。\n</USER_REQUEST>',
        },
        {
          step_index: 2,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-01T08:02:00Z',
          content: `Updated src/core/paths.mjs for ECONNREFUSED retry. ${bigCjkPad}`,
          tool_calls: [{ name: 'edit_file', args: { TargetFile: 'src/core/paths.mjs' } }],
        },
        { step_index: 3, source: 'SYSTEM', type: 'CHECKPOINT', created_at: '2026-12-01T08:03:00Z', content: 'checkpoint 1' },
        { step_index: 4, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T08:04:00Z', content: '<USER_REQUEST>\nFinal follow-up\n</USER_REQUEST>' },
      ],
      baseSec + 10,
    );

    writeConv(
      brainDir,
      '11111111-2222-4333-8444-555555555555',
      [
        {
          step_index: 0,
          source: 'USER',
          type: 'USER_INPUT',
          created_at: '2026-12-01T09:00:00Z',
          content: `Active Workspaces: D:\\projects\\win-app\n\n<USER_REQUEST>\nCheck Wi-Fi and compaction handling. ${bigCjkPad}\n</USER_REQUEST>`,
        },
        {
          step_index: 1,
          source: 'ERROR',
          type: 'ERROR_MESSAGE',
          created_at: '2026-12-01T09:01:00Z',
          error: `connect ECONNRESET during 压缩测试 ${bigCjkPad}`,
        },
      ],
      baseSec + 30,
    );

    writeConv(
      brainDir,
      'conv-stdio-subagent',
      [
        { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '2026-12-01T10:00:00Z', content: 'Subagent prompt banner' },
        { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: 'Subagent done' },
      ],
      baseSec + 50,
    );

    const outsideDir = join(sandbox, 'outside-stdio');
    mkdirSync(join(outsideDir, '.system_generated', 'logs'), { recursive: true });
    writeFileSync(
      join(outsideDir, '.system_generated', 'logs', 'transcript_full.jsonl'),
      `${JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', content: 'OUTSIDE_STDIO_SECRET' })}\n`,
      'utf8',
    );
    try {
      symlinkSync(outsideDir, join(brainDir, 'conv-stdio-sym'), 'dir');
    } catch {
      // Ignore on OSes disallowing unprivileged symlinks
    }

    const child = spawn(process.execPath, [MCP_SERVER_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        AGY_CONTEXT_BRAIN_DIR: brainDir,
        AGY_CONTEXT_DATA_DIR: dataDir,
        AGY_CONTEXT_NO_NOTIFY: '1',
      },
    });

    t.after(() => {
      try {
        if (child.exitCode === null && !child.killed) child.kill('SIGTERM');
      } catch {}
      rmSync(sandbox, { recursive: true, force: true });
    });

    const rpc = createJsonRpcClient(child);

    // Pre-init tools/list -> -32002
    rpc.sendJson({ jsonrpc: '2.0', id: 0, method: 'tools/list' });
    const preInitRes = await rpc.nextMessage();
    assert.equal(preInitRes.id, 0);
    assert.equal(preInitRes.error.code, -32002);

    // initialize
    rpc.sendJson({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'v2-test', version: PACKAGE_VERSION } },
    });
    const initRes = await rpc.nextMessage();
    assert.equal(initRes.id, 1);
    assert.equal(initRes.result.protocolVersion, '2025-11-25');
    assert.equal(initRes.result.serverInfo.name, SERVER_INFO.name);
    assert.equal(initRes.result.serverInfo.version, PACKAGE_VERSION);

    // notifications/initialized (silent) + ping
    rpc.sendJson({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    rpc.sendJson({ jsonrpc: '2.0', id: 2, method: 'ping' });
    const pingRes = await rpc.nextMessage();
    assert.equal(pingRes.id, 2);
    assert.deepEqual(pingRes.result, {});

    // tools/list -> 4 ctx_* read-only tools
    rpc.sendJson({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const listRes = await rpc.nextMessage();
    assert.equal(listRes.id, 3);
    assert.deepEqual(
      listRes.result.tools.map(tool => tool.name),
      ['ctx_sessions', 'ctx_search', 'ctx_read', 'ctx_timeline'],
    );
    for (const tool of listRes.result.tools) {
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.destructiveHint, false);
      assert.equal(tool.annotations.idempotentHint, true);
      assert.equal(tool.annotations.openWorldHint, false);
    }

    let nextId = 10;
    const callTool = async (name, args) => {
      const id = nextId++;
      rpc.sendJson({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
      const res = await rpc.nextMessage();
      assert.equal(res.id, id);
      const rawText = res.result.content[0].text;
      assert.ok(Buffer.byteLength(rawText, 'utf8') <= MAX_RESPONSE_BYTES, `${name} exceeded 4096B`);
      return { isError: res.result.isError, data: JSON.parse(rawText) };
    };

    // 1. ctx_sessions
    const sessRes = await callTool('ctx_sessions', { limit: 20 });
    assert.equal(sessRes.isError, false);
    assert.equal(sessRes.data.ok, true);
    assert.equal(sessRes.data.sessions.some(s => s.conversation_id === 'conv-stdio-subagent'), false);
    assert.equal(sessRes.data.sessions.some(s => s.conversation_id === 'conv-stdio-sym'), false);

    // 2. ctx_search (single + array + wildcard with exclude + error)
    const singleSearch = await callTool('ctx_search', {
      conversation_id: 'conv-stdio-a',
      query: '压缩 byte_offset',
    });
    assert.equal(singleSearch.isError, false);
    assert.deepEqual(singleSearch.data.hits.map(h => h.step_index), [1]);

    const batchSearch = await callTool('ctx_search', {
      conversation_ids: ['conv-stdio-a', '11111111-2222-4333-8444-555555555555'],
      query: 'ECONNREFUSED|ECONNRESET',
      mode: 'regex',
    });
    assert.equal(batchSearch.isError, false);
    assert.equal(batchSearch.data.cross_session, true);
    assert.equal(batchSearch.data.hits.length, 2);

    const wildcardSearch = await callTool('ctx_search', {
      conversation_id: '*',
      exclude_conversation_id: 'conv-stdio-a',
      query: 'Wi-Fi',
    });
    assert.equal(wildcardSearch.isError, false);
    assert.deepEqual(
      wildcardSearch.data.hits.map(h => h.conversation_id),
      ['11111111-2222-4333-8444-555555555555'],
    );

    const semErr = await callTool('ctx_search', {
      conversation_id: 'conv-stdio-a',
      query: 'test',
      mode: 'semantic',
    });
    assert.equal(semErr.isError, true);
    assert.equal(semErr.data.code, 'SEMANTIC_NOT_CONFIGURED');

    // 3. ctx_read (batch ranges & steps <= 4096B)
    const readRes = await callTool('ctx_read', {
      conversation_id: 'conv-stdio-a',
      ranges: [
        { start_step: 1, end_step: 2 },
        { start_step: 4, end_step: 4 },
      ],
      clean_user: true,
      max_chars: 3800,
    });
    assert.equal(readRes.isError, false);
    assert.equal(readRes.data.ok, true);
    assert.ok(readRes.data.steps.length >= 2);
    assert.equal(readRes.data.steps[0].content.includes('<USER_REQUEST>'), false);

    // 4. ctx_timeline (checkpoints)
    const tlRes = await callTool('ctx_timeline', {
      conversation_id: 'conv-stdio-a',
      kind: 'checkpoints',
    });
    assert.equal(tlRes.isError, false);
    assert.deepEqual(tlRes.data.entries.map(e => e.step_index), [3]);

    // Invalid JSON -> -32700, Unknown method -> -32601, Invalid conversation_id -> isError
    rpc.sendRaw('{bad json');
    assert.equal((await rpc.nextMessage()).error.code, -32700);

    rpc.sendJson({ jsonrpc: '2.0', id: 90, method: 'nonexistent/method' });
    assert.equal((await rpc.nextMessage()).error.code, -32601);

    const badCid = await callTool('ctx_read', { conversation_id: '../etc', steps: [0] });
    assert.equal(badCid.isError, true);
    assert.equal(badCid.data.code, 'INVALID_CONVERSATION_ID');

    const exitPromise = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    child.stdin.end();
    const exited = await exitPromise;
    assert.equal(exited.code, 0);

    const stderrLines = rpc.getStderr().split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const sawSqliteWarn = stderrLines.some(l => /ExperimentalWarning.*SQLite/i.test(l));
    const unexpected = stderrLines.filter(l => {
      if (/ExperimentalWarning.*SQLite/i.test(l)) return false;
      if (sawSqliteWarn && /^\(Use `\S+ --trace-warnings \.\.\.` to show where the warning was created\)$/.test(l)) return false;
      return true;
    });
    assert.deepEqual(unexpected, []);
  });

  it('enforces protocol guards (pre-init, batch 2025-06-18/2025-11-25) and CLI --version, --help, --doctor', (t) => {
    const server = createMcpServer();
    assert.equal(server.serverInfo.name, SERVER_INFO.name);
    assert.equal(server.serverInfo.version, PACKAGE_VERSION);
    assert.equal(server.tools.length, 4);

    return (async () => {
      assert.equal(await server.dispatchMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
      assert.equal(
        (await server.dispatchMessage({ jsonrpc: '2.0', id: 'pre-1', method: 'tools/call', params: { name: 'ctx_search', arguments: {} } })).error.code,
        -32002,
      );
      assert.equal(
        (await server.dispatchMessage([{ jsonrpc: '2.0', id: 'pb-1', method: 'initialize', params: { protocolVersion: '2025-06-18' } }])).error.code,
        -32600,
      );
      assert.equal((await server.dispatchMessage({ jsonrpc: '2.0', id: null, method: 'ping' })).error.code, -32600);
      assert.equal((await server.dispatchMessage({ jsonrpc: '2.0', id: 1.5, method: 'ping' })).error.code, -32600);

      const initRes = await server.dispatchMessage({
        jsonrpc: '2.0',
        id: 'init-1',
        method: 'initialize',
        params: { protocolVersion: '2025-11-25' },
      });
      assert.equal(initRes.result.protocolVersion, '2025-11-25');
      await server.dispatchMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
      assert.equal(
        (await server.dispatchMessage([{ jsonrpc: '2.0', id: 'b1', method: 'ping' }])).error.code,
        -32600,
      );

      assert.equal(execFileSync(process.execPath, [MCP_SERVER_PATH, '--version'], { encoding: 'utf8' }).trim(), PACKAGE_VERSION);
      assert.equal(execFileSync(process.execPath, [MCP_SERVER_PATH, '-v'], { encoding: 'utf8' }).trim(), PACKAGE_VERSION);

      const helpOut = execFileSync(process.execPath, [MCP_SERVER_PATH, '--help'], { encoding: 'utf8' });
      assert.ok(helpOut.includes('AGY_CONTEXT_BRAIN_DIR'));
      assert.ok(helpOut.includes('--doctor'));

      const sandbox = mkdtempSync(join(tmpdir(), 'agy-ctx-doc-'));
      t.after(() => rmSync(sandbox, { recursive: true, force: true }));
      const brainDir = join(sandbox, 'brain');
      const dataDir = join(sandbox, 'plugin_data');
      mkdirSync(brainDir, { recursive: true });
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(join(dataDir, 'reanchor.local.md'), 'Custom doctor anchor', 'utf8');

      const docOk = spawnSync(process.execPath, [MCP_SERVER_PATH, '--doctor'], {
        encoding: 'utf8',
        env: { ...process.env, AGY_CONTEXT_BRAIN_DIR: brainDir, AGY_CONTEXT_DATA_DIR: dataDir },
      });
      assert.equal(docOk.status, 0);
      const parsedDoc = JSON.parse(docOk.stdout);
      assert.equal(parsedDoc.ok, true);
      assert.equal(parsedDoc.version, PACKAGE_VERSION);
      assert.equal(parsedDoc.sqlite_fts5_ok, true);
      assert.equal(parsedDoc.auto_vacuum_ok, true);
      assert.equal(parsedDoc.reanchor_local.present, true);
      assert.equal(parsedDoc.semantic.configured, false);

      // Direct runDoctor check with remote endpoint blocked
      const docRemote = runDoctor({
        brainDir,
        dataDir,
        env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: 'https://remote.example.com/v1/embeddings' },
      });
      assert.equal(docRemote.ok, false);
      assert.equal(docRemote.semantic.error, 'REMOTE_EMBEDDING_BLOCKED');
    })();
  });

  it('enforces Gate 2 strict runDoctor schema checks and sanitizeErrorMessage host path redaction', async (t) => {
    const sandbox = mkdtempSync(join(tmpdir(), 'agy-ctx-gate2-mcp-'));
    t.after(() => rmSync(sandbox, { recursive: true, force: true }));
    const brainDir = join(sandbox, 'brain');
    const dataDir = join(sandbox, 'plugin_data');
    mkdirSync(brainDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    // 1. Schema '2' -> schema_ok: true, schema_needs_rebuild: false
    const opened = openIndexDb({ brainDir, dataDir });
    closeDbQuietly(opened.db);
    const docV2 = runDoctor({ brainDir, dataDir, env: {} });
    assert.equal(docV2.ok, true);
    assert.equal(docV2.databases.index_sqlite.schema_version, SCHEMA_VERSION);
    assert.equal(docV2.databases.index_sqlite.schema_ok, true);
    assert.equal(docV2.databases.index_sqlite.schema_needs_rebuild, false);

    // 2. Schema '1' -> schema_ok: true, schema_needs_rebuild: true
    const dbPath = join(dataDir, 'index.sqlite');
    const dbMut = new DatabaseSync(dbPath);
    try {
      dbMut.prepare("UPDATE meta SET value = '1' WHERE key = 'schema_version'").run();
    } finally {
      dbMut.close();
    }
    const docV1 = runDoctor({ brainDir, dataDir, env: {} });
    assert.equal(docV1.ok, false);
    assert.equal(docV1.databases.index_sqlite.schema_version, '1');
    assert.equal(docV1.databases.index_sqlite.schema_ok, false);
    assert.equal(docV1.databases.index_sqlite.schema_needs_rebuild, true);
    assert.equal(docV1.databases.index_sqlite.schema_error, 'LEGACY_SCHEMA_NEEDS_REBUILD');

    // 3. Invalid/unsupported schema tags ('0', '02', '2.1') -> schema_ok: false, UNSUPPORTED_SCHEMA_VERSION
    for (const badTag of ['0', '02', '2.1']) {
      const dbBad = new DatabaseSync(dbPath);
      try {
        dbBad.prepare('UPDATE meta SET value = ? WHERE key = ?').run(badTag, 'schema_version');
      } finally {
        dbBad.close();
      }
      const docBad = runDoctor({ brainDir, dataDir, env: {} });
      assert.equal(docBad.ok, false);
      assert.equal(docBad.databases.index_sqlite.schema_version, badTag);
      assert.equal(docBad.databases.index_sqlite.schema_ok, false);
      assert.equal(docBad.databases.index_sqlite.schema_error, 'UNSUPPORTED_SCHEMA_VERSION');
    }

    // 4. sanitizeErrorMessage redacts host homedir() path to '~' in MCP tool error payloads
    const fakeHome = join(sandbox, 'fake-home');
    mkdirSync(fakeHome, { recursive: true });
    const badDataFile = join(fakeHome, 'not-a-dir');
    writeFileSync(badDataFile, 'file-blocks-datadir', 'utf8');

    const child = spawn(process.execPath, [MCP_SERVER_PATH], {
      env: {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        AGY_CONTEXT_BRAIN_DIR: brainDir,
        AGY_CONTEXT_DATA_DIR: badDataFile,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const client = createJsonRpcClient(child);
    t.after(() => {
      try { child.kill(); } catch {}
    });

    client.sendJson({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'gate2-test', version: '1.0' } },
    });
    await client.nextMessage();
    client.sendJson({ jsonrpc: '2.0', method: 'notifications/initialized' });
    client.sendJson({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'ctx_sessions', arguments: {} },
    });
    const toolRes = await client.nextMessage();
    assert.equal(toolRes.result.isError, true);
    const errPayload = JSON.parse(toolRes.result.content[0].text);
    assert.equal(errPayload.ok, false);
    assert.equal(errPayload.code, 'INVALID_DATA_DIR');
    assert.equal(errPayload.error.includes(fakeHome), false);
    assert.equal(errPayload.error.includes('~'), false);
    assert.equal(errPayload.error.includes('not-a-dir'), false);
    assert.ok(errPayload.error.includes('[path]'));

    child.stdin.end();
    await new Promise(resolve => child.once('exit', resolve));
  });

  it('enforces R3 strict --doctor schema completeness, SQLITE_BUSY handling, and JSON-RPC/tool path redaction', async (t) => {
    const sandbox = mkdtempSync(join(tmpdir(), 'agy-ctx-r3-mcp-'));
    t.after(() => rmSync(sandbox, { recursive: true, force: true }));
    const brainDir = join(sandbox, 'brain');
    const dataDir = join(sandbox, 'plugin_data');
    mkdirSync(brainDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    // 1. Fake v2 DB carrying schema_version='2' but missing tables/columns -> CORRUPT_OR_INCOMPLETE_SCHEMA
    const dbPath = join(dataDir, 'index.sqlite');
    const fakeV2 = new DatabaseSync(dbPath);
    try {
      fakeV2.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schema_version', '2');");
    } finally {
      fakeV2.close();
    }
    const docIncomplete = runDoctor({ brainDir, dataDir, env: {} });
    assert.equal(docIncomplete.ok, false);
    assert.equal(docIncomplete.databases.index_sqlite.schema_version, '2');
    assert.equal(docIncomplete.databases.index_sqlite.schema_ok, false);
    assert.equal(docIncomplete.databases.index_sqlite.schema_needs_rebuild, true);
    assert.equal(docIncomplete.databases.index_sqlite.schema_error, 'CORRUPT_OR_INCOMPLETE_SCHEMA');

    // 2. SQLITE_BUSY during --doctor probe marks schema_ok: false and schema_busy: true
    rmSync(dbPath, { force: true });
    const lockDb = new DatabaseSync(dbPath);
    try {
      lockDb.exec("PRAGMA journal_mode = DELETE; CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO meta VALUES ('schema_version', '2');");
      lockDb.exec('BEGIN EXCLUSIVE;');
      const docBusy = runDoctor({ brainDir, dataDir, env: {} });
      assert.equal(docBusy.ok, false);
      assert.equal(docBusy.databases.index_sqlite.schema_ok, false);
      assert.equal(docBusy.databases.index_sqlite.schema_busy, true);
      assert.equal(docBusy.databases.index_sqlite.schema_error, 'SQLITE_BUSY');
    } finally {
      try { lockDb.exec('ROLLBACK;'); } catch {}
      lockDb.close();
    }

    // 3. sanitizeErrorMessage + JSON-RPC + tool responses strictly redact to [path] with zero dirname/username leakage
    const posixSanitized = sanitizeErrorMessage('Failed reading /private/var/folders/xx/secret.sqlite inside store');
    assert.equal(posixSanitized.includes('/private'), false);
    assert.equal(posixSanitized.includes('secret.sqlite'), false);
    assert.ok(posixSanitized.includes('[path]'));

    const tildeSub = sanitizeErrorMessage('Cannot stat ~/priv/sub/secret.md');
    assert.equal(tildeSub.includes('priv'), false);
    assert.equal(tildeSub.includes('secret.md'), false);
    assert.equal(tildeSub.includes('~'), false);
    assert.ok(tildeSub.includes('[path]'));

    const quotedSpaced = sanitizeErrorMessage('Blocked "/Volumes/My Disk/team/secret.txt"');
    assert.equal(quotedSpaced.includes('Volumes'), false);
    assert.equal(quotedSpaced.includes('My Disk'), false);
    assert.equal(quotedSpaced.includes('secret.txt'), false);
    assert.ok(quotedSpaced.includes('"[path]"'));

    const standaloneRoot = sanitizeErrorMessage('Denied access to /secret');
    assert.equal(standaloneRoot.includes('/secret'), false);
    assert.ok(standaloneRoot.includes('[path]'));

    const dirNoSlash = ['', 'Users', 'alice', 'SecretRepo'].join('/');
    const dirSanitized = sanitizeErrorMessage(`Repo missing: ${dirNoSlash}`);
    assert.equal(dirSanitized.includes('alice'), false);
    assert.equal(dirSanitized.includes('SecretRepo'), false);
    assert.equal(dirSanitized, 'Repo missing: [path]');

    const fwdUnc = sanitizeErrorMessage('Remote share //server/share/hidden_dir blocked');
    assert.equal(fwdUnc.includes('server'), false);
    assert.equal(fwdUnc.includes('hidden_dir'), false);
    assert.equal(fwdUnc, 'Remote share [path] blocked');

    const tildeUser = sanitizeErrorMessage('Cannot access ~bob/private_notes');
    assert.equal(tildeUser.includes('bob'), false);
    assert.equal(tildeUser.includes('private_notes'), false);
    assert.equal(tildeUser, 'Cannot access [path]');

    const relTrav = sanitizeErrorMessage('Traversal ../../etc/passwd rejected');
    assert.equal(relTrav.includes('etc'), false);
    assert.equal(relTrav.includes('passwd'), false);
    assert.equal(relTrav, 'Traversal [path] rejected');

    const winDrivePath = ['C:', 'Users', 'My Name', 'dir', 'secret.txt'].join('\\');
    const winSanitized = sanitizeErrorMessage(`Failed opening ${winDrivePath}`);
    assert.equal(winSanitized.includes('C:\\'), false);
    assert.equal(winSanitized.includes('My Name'), false);
    assert.equal(winSanitized.includes('secret.txt'), false);
    assert.ok(winSanitized.includes('[path]'));

    const uncSpaced = sanitizeErrorMessage('Share //server/share/Quarterly Reports denied');
    assert.equal(uncSpaced.includes('server'), false);
    assert.equal(uncSpaced.includes('Quarterly'), false);
    assert.equal(uncSpaced, 'Share [path] denied');

    const lowerUnc = sanitizeErrorMessage('Remote share //server/share/quarterly reports blocked');
    assert.equal(lowerUnc, 'Remote share [path] blocked');

    const lowerHome = sanitizeErrorMessage(`Data directory path does not exist: ${['', 'home', 'alice', 'quarterly reports'].join('/')}`);
    assert.equal(lowerHome, 'Data directory path does not exist: [path]');

    const lowerRel = sanitizeErrorMessage('Traversal ./dir/quarterly reports rejected');
    assert.equal(lowerRel, 'Traversal [path] rejected');

    assert.equal(sanitizeErrorMessage(`Open ${['', 'home', 'alice', 'a b c d e'].join('/')}`), 'Open [path]');
    assert.equal(sanitizeErrorMessage('Open /tmp/Quarterly reports for Project Atlas.txt'), 'Open [path]');
    assert.equal(sanitizeErrorMessage('Open /tmp/Reports are confidential.txt'), 'Open [path]');
    assert.equal(sanitizeErrorMessage('Open /tmp/Quarterly reports for Project Atlas'), 'Open [path]');
    assert.equal(sanitizeErrorMessage('Open /tmp/Quarterly reports for Project Atlas see https://example.com/a'), 'Open [path] see https://example.com/a');
    assert.equal(sanitizeErrorMessage('Open //server/share/Quarterly reports for Project Atlas.txt please retry'), 'Open [path] please retry');
    assert.equal(sanitizeErrorMessage('Open /var/db/x.db see https://example.com/a'), 'Open [path] see https://example.com/a');
    const lowerTilde = sanitizeErrorMessage('Cannot read ~/priv/quarterly reports; SQLITE_BUSY: database is locked');
    assert.equal(lowerTilde, 'Cannot read [path]; SQLITE_BUSY: database is locked');

    // R8: spaced trailing redaction at end-of-string, never swallowing following URL / SQLITE_* / prose
    const synthUserFile = ['', 'Users', 'bob', 'file'].join('/');
    const synthHomeSpaced = ['', 'home', 'alice', 'quarterly reports'].join('/');
    for (const bare of ['//server/share/quarterly reports', synthHomeSpaced, './dir/quarterly reports', '~/priv/quarterly reports']) {
      assert.equal(sanitizeErrorMessage(bare), '[path]');
    }
    assert.equal(sanitizeErrorMessage(`open ${synthUserFile} https://example.com/a`), 'open [path] https://example.com/a');
    assert.equal(sanitizeErrorMessage(`open ${synthUserFile} SQLITE_BUSY`), 'open [path] SQLITE_BUSY');
    assert.equal(sanitizeErrorMessage(`open ${synthUserFile} please retry`), 'open [path] please retry');
    assert.equal(sanitizeErrorMessage(`open '${synthUserFile}' please retry`), "open '[path]' please retry");
    assert.equal(
      sanitizeErrorMessage(`Data directory path is not a directory: ${['', 'home', 'alice', 'my dir', 'not-a-dir'].join('/')}`),
      'Data directory path is not a directory: [path]',
    );

    assert.equal(sanitizeErrorMessage('Open //server/share/quarterly https://example.com/a'), 'Open [path] https://example.com/a');
    assert.equal(sanitizeErrorMessage(`Open ${['', 'home', 'alice', 'quarterly'].join('/')} SQLITE_BUSY`), 'Open [path] SQLITE_BUSY');
    assert.equal(sanitizeErrorMessage(`Open ${['', 'Users', 'bob', 'file'].join('/')} please retry`), 'Open [path] please retry');
    assert.equal(sanitizeErrorMessage(`Open ${['', 'home', 'alice', 'my dir', 'quarterly reports'].join('/')}; please retry`), 'Open [path]; please retry');

    const relDot = sanitizeErrorMessage('Relative ./folder/document.txt blocked');
    assert.equal(relDot.includes('folder'), false);
    assert.equal(relDot.includes('document.txt'), false);
    assert.equal(relDot, 'Relative [path] blocked');

    const winExtUnc = sanitizeErrorMessage(`Extended ${'\\\\?\\UNC\\server\\share\\file'} blocked`);
    assert.equal(winExtUnc.includes('server'), false);
    assert.equal(winExtUnc, 'Extended [path] blocked');

    const tildeBare = sanitizeErrorMessage('Home ~alice inaccessible; approx ~4096 bytes at https://example.com/a/b');
    assert.equal(tildeBare.includes('alice'), false);
    assert.equal(tildeBare, 'Home [path] inaccessible; approx ~4096 bytes at https://example.com/a/b');

    assert.equal(sanitizeIdentifierEcho('limit'), 'limit');
    assert.equal(sanitizeIdentifierEcho('tools/call', true), 'tools/call');
    assert.equal(sanitizeIdentifierEcho('//server/share/Quarterly Reports'), '[redacted]');
    assert.equal(sanitizeIdentifierEcho('./folder/document.txt'), '[redacted]');

    const server = createMcpServer();
    const rpcErr = await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 'r3-err',
      method: '/private/tmp/hidden/evil_method',
    });
    assert.equal(rpcErr.error.code, -32601);
    assert.equal(rpcErr.error.message, 'Method not found: [redacted]');

    const longPath = `/private/${'very_long_secret_dir/'.repeat(6)}final_secret_file.txt`;
    const rpcLongErr = await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 'r5-long-rpc',
      method: longPath,
    });
    assert.equal(rpcLongErr.error.message, 'Method not found: [redacted]');

    const toolLongArgRes = await executeToolCall('ctx_sessions', { [longPath]: 'x' }, { brainDir, dataDir });
    assert.equal(toolLongArgRes.isError, true);
    assert.equal(JSON.parse(toolLongArgRes.content[0].text).error, 'Unexpected argument: [redacted]');

    await server.dispatchMessage({ jsonrpc: '2.0', id: 'r4-init', method: 'initialize', params: { protocolVersion: '2025-11-25' } });
    await server.dispatchMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const rpcToolSpaceErr = await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 'r4-space-err',
      method: 'tools/call',
      params: { name: '"/Volumes/My Disk/bad_tool"' },
    });
    assert.equal(rpcToolSpaceErr.error.code, -32602);
    assert.equal(rpcToolSpaceErr.error.message, 'Unknown tool: [redacted]');

    // 4. --doctor rejects missing sessions.size_bytes, missing meta columns, missing UNIQUE index, and decoy index columns
    const validV2Sql = `
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE sessions (
        conversation_id TEXT PRIMARY KEY, source_root TEXT NOT NULL, source_file TEXT NOT NULL,
        source_dev TEXT NOT NULL, source_ino TEXT NOT NULL, mtime_ns TEXT NOT NULL, size_bytes INTEGER NOT NULL,
        started_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        first_step INTEGER NOT NULL DEFAULT 0, first_epoch_ms INTEGER, approx_steps INTEGER NOT NULL DEFAULT 0,
        indexed_steps INTEGER NOT NULL DEFAULT 0, max_step INTEGER NOT NULL DEFAULT -1,
        indexed_offset INTEGER NOT NULL DEFAULT 0, prefix_sha256 TEXT NOT NULL DEFAULT '',
        first_prompt TEXT NOT NULL DEFAULT '', workspaces_json TEXT NOT NULL DEFAULT '[]',
        is_subagent INTEGER NOT NULL DEFAULT 0, last_accessed_ms INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE steps (
        id INTEGER PRIMARY KEY AUTOINCREMENT, conversation_id TEXT NOT NULL, step_index INTEGER NOT NULL,
        source TEXT NOT NULL, type TEXT NOT NULL, created_at TEXT NOT NULL, raw_text TEXT NOT NULL,
        fts_text TEXT, preview_text TEXT NOT NULL, files_json TEXT NOT NULL,
        is_noise INTEGER NOT NULL DEFAULT 0, UNIQUE(conversation_id, step_index)
      );
      CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);
      CREATE TABLE step_embeddings (
        step_id INTEGER PRIMARY KEY, model TEXT NOT NULL, dims INTEGER NOT NULL, vec BLOB NOT NULL,
        FOREIGN KEY(step_id) REFERENCES steps(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_steps_conv_noise_step ON steps(conversation_id, is_noise, step_index);
      CREATE INDEX idx_sessions_updated ON sessions(mtime_ns);
      INSERT INTO meta VALUES ('schema_version', '2');
    `;

    const brokenVariants = [
      validV2Sql.replace('size_bytes INTEGER NOT NULL,', ''),
      validV2Sql
        .replace('CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);', 'CREATE TABLE meta (k TEXT PRIMARY KEY);')
        .replace("INSERT INTO meta VALUES ('schema_version', '2');", "INSERT INTO meta VALUES ('x');"),
      validV2Sql.replace(', UNIQUE(conversation_id, step_index)', ''),
      validV2Sql.replace(
        'CREATE INDEX idx_steps_conv_noise_step ON steps(conversation_id, is_noise, step_index);',
        'CREATE INDEX idx_steps_conv_noise_step ON steps(conversation_id);',
      ),
      `${validV2Sql.replace(', UNIQUE(conversation_id, step_index)', '')} CREATE UNIQUE INDEX idx_steps_partial_uniq ON steps(conversation_id, step_index) WHERE is_noise = 0;`,
      validV2Sql.replace(
        "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);",
        "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, tokenize='unicode61', content='', contentless_delete=1);",
      ),
      validV2Sql.replace('contentless_delete=1', 'contentless_delete=0'),
      validV2Sql.replace(
        "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);",
        "CREATE TABLE steps_fts (raw_text TEXT CHECK ('unicode61' != '' AND 'contentless_delete=1' != ''), cjk_bigrams TEXT);",
      ),
      validV2Sql.replace(
        'step_id INTEGER PRIMARY KEY,',
        'step_id INTEGER NOT NULL,',
      ),
      validV2Sql.replace(
        'conversation_id TEXT PRIMARY KEY,',
        'conversation_id TEXT NOT NULL,',
      ),
      validV2Sql.replace(
        'id INTEGER PRIMARY KEY AUTOINCREMENT,',
        'id TEXT PRIMARY KEY,',
      ),
      validV2Sql.replace(
        'id INTEGER PRIMARY KEY AUTOINCREMENT,',
        'id INTEGER PRIMARY KEY DESC,',
      ),
      validV2Sql
        .replace('id INTEGER PRIMARY KEY AUTOINCREMENT,', 'id INTEGER PRIMARY KEY,')
        .replace('is_noise INTEGER NOT NULL DEFAULT 0, UNIQUE(conversation_id, step_index)\n      );', 'is_noise INTEGER NOT NULL DEFAULT 0, UNIQUE(conversation_id, step_index)\n      ) WITHOUT ROWID;'),
      validV2Sql.replace(
        "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);",
        "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text UNINDEXED, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);",
      ),
      validV2Sql.replace(
        "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);",
        "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1, detail='none');",
      ),
      validV2Sql.replace(
        "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1);",
        "CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, tokenize='unicode61', content='', contentless_delete=1, detail='column');",
      ),
      validV2Sql.replace(
        'FOREIGN KEY(step_id) REFERENCES steps(id) ON DELETE CASCADE',
        '/* FOREIGN KEY(step_id) REFERENCES steps(id) ON DELETE CASCADE */ model TEXT NOT NULL DEFAULT "" CHECK (length(model) >= 0)',
      ).replace('model TEXT NOT NULL, dims INTEGER NOT NULL, vec BLOB NOT NULL,', 'dims INTEGER NOT NULL, vec BLOB NOT NULL,'),
      validV2Sql.replace(
        'FOREIGN KEY(step_id) REFERENCES steps(id) ON DELETE CASCADE\n      );',
        'FOREIGN KEY(step_id) REFERENCES steps(id) ON DELETE CASCADE\n      ) WITHOUT ROWID;',
      ),
    ];

    writeConv(brainDir, 'r6-doctor-sync-probe', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Probe sync schema rejection' },
    ]);

    for (const [idx, sql] of brokenVariants.entries()) {
      rmSync(dbPath, { force: true });
      const badDb = new DatabaseSync(dbPath);
      try {
        badDb.exec(sql);
        if (idx === 4 || idx === 5) {
          // Raw partial unique index or missing steps_fts.cjk_bigrams must fail initial syncConversationSteps
          assert.throws(() => syncConversationSteps(badDb, 'r6-doctor-sync-probe', { brainDir, dataDir }));
        } else if (idx === 7) {
          // Ordinary non-virtual steps_fts table fails FTS5 MATCH queries and fails --doctor ftsOk
          assert.throws(
            () => badDb.prepare("SELECT rowid FROM steps_fts WHERE steps_fts MATCH 'probe'").all(),
            /MATCH|no such module|no such column: steps_fts|unable to use/i,
          );
        } else if (idx === 6) {
          // contentless_delete=0 permits initial insert but fails rebuild/delete inside syncConversationSteps and fails --doctor ftsOk
          writeConv(brainDir, 'r6-doctor-sync-delete-probe', [
            { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Probe sync schema rejection' },
          ]);
          syncConversationSteps(badDb, 'r6-doctor-sync-delete-probe', { brainDir, dataDir });
          writeConv(brainDir, 'r6-doctor-sync-delete-probe', [
            { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Short' },
          ]);
          assert.throws(
            () => syncConversationSteps(badDb, 'r6-doctor-sync-delete-probe', { brainDir, dataDir }),
            /cannot DELETE from contentless fts5 table/i,
          );
        }
      } finally {
        badDb.close();
      }
      const docBadSchema = runDoctor({ brainDir, dataDir, env: {} });
      assert.equal(docBadSchema.ok, false);
      assert.equal(docBadSchema.databases.index_sqlite.schema_ok, false);
      assert.equal(docBadSchema.databases.index_sqlite.schema_error, 'CORRUPT_OR_INCOMPLETE_SCHEMA');
    }

    // Corrupt FTS5 b-tree (deleted structure id=10 -> errcode 267 and dropped steps_fts_idx) fails live MATCH LIMIT 1 and shadow check inside --doctor
    for (const [ci, corruptSql] of [
      'DELETE FROM steps_fts_data WHERE id = 10;',
      'DROP TABLE IF EXISTS steps_fts_idx;',
    ].entries()) {
      rmSync(dbPath, { force: true });
      const ftsBrokenDb = new DatabaseSync(dbPath);
      let corrupted = false;
      try {
        ftsBrokenDb.exec(validV2Sql);
        if (typeof ftsBrokenDb.enableDefensive === 'function') {
          ftsBrokenDb.enableDefensive(false);
          ftsBrokenDb.exec(corruptSql);
          corrupted = true;
        }
        if (corrupted && ci === 0) {
          let err267 = null;
          try { ftsBrokenDb.prepare("SELECT rowid FROM steps_fts WHERE steps_fts MATCH 'probe' LIMIT 1").all(); }
          catch (err) { err267 = err; }
          assert.equal(err267?.errcode, 267);
        }
      } finally {
        ftsBrokenDb.close();
      }
      if (corrupted) {
        const docCorruptFts = runDoctor({ brainDir, dataDir, env: {} });
        assert.equal(docCorruptFts.ok, false);
        assert.equal(docCorruptFts.databases.index_sqlite.schema_ok, false);
        assert.equal(docCorruptFts.databases.index_sqlite.schema_error, 'CORRUPT_OR_INCOMPLETE_SCHEMA');
      }
    }
  });

  it('runDoctor rejects brain-overlapping dataDir and symlinked dataDir/db/wal/shm before opening SQLite', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'agy-ctx-r12-doc-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const brainDir = join(root, 'brain');
    const seedDataDir = join(root, 'seed-data');
    mkdirSync(brainDir, { recursive: true });
    writeConv(brainDir, 'r12-doc-seed', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Doctor seed' },
    ]);
    const seeded = openIndexDb({ brainDir, dataDir: seedDataDir });
    try {
      syncConversationSteps(seeded.db, 'r12-doc-seed', { brainDir, dataDir: seedDataDir });
    } finally {
      closeDbQuietly(seeded.db);
    }

    const overlapDir = join(brainDir, 'overlap-data');
    mkdirSync(overlapDir, { recursive: true });
    const overlapDb = join(overlapDir, 'index.sqlite');
    copyFileSync(seeded.db_path, overlapDb);
    const docOverlap = runDoctor({ brainDir, dataDir: overlapDir, env: {} });
    assert.equal(docOverlap.ok, false);
    assert.equal(docOverlap.outside_brain_dirs, false);
    assert.equal(docOverlap.databases.index_sqlite.schema_version, null);
    assert.equal(docOverlap.databases.index_sqlite.schema_ok, false);
    assert.equal(docOverlap.databases.index_sqlite.schema_error, 'CACHE_BRAIN_OVERLAP');
    assert.equal(existsSync(`${overlapDb}-shm`), false);

    const symRoot = join(root, 'symlinks');
    mkdirSync(symRoot, { recursive: true });
    const targetDb = join(symRoot, 'target.sqlite');
    const dummySidecar = join(symRoot, 'dummy.sidecar');
    copyFileSync(seeded.db_path, targetDb);
    writeFileSync(dummySidecar, '', 'utf8');

    const symDataDir = join(symRoot, 'sym-data-dir');
    if (trySymlink(seedDataDir, symDataDir, 'dir')) {
      const docSymDir = runDoctor({ brainDir, dataDir: symDataDir, env: {} });
      assert.equal(docSymDir.ok, false);
      assert.equal(docSymDir.databases.index_sqlite.schema_ok, false);
      assert.equal(docSymDir.databases.index_sqlite.schema_error, 'SYMLINK_NOT_ALLOWED');
    }

    const caseDb = join(symRoot, 'case-db');
    mkdirSync(caseDb, { recursive: true });
    if (trySymlink(targetDb, join(caseDb, 'index.sqlite'), 'file')) {
      const docSymDb = runDoctor({ brainDir, dataDir: caseDb, env: {} });
      assert.equal(docSymDb.ok, false);
      assert.equal(docSymDb.databases.index_sqlite.schema_ok, false);
      assert.equal(docSymDb.databases.index_sqlite.schema_error, 'SYMLINK_NOT_ALLOWED');
    }

    for (const suffix of ['-wal', '-shm']) {
      const caseSidecar = join(symRoot, `case${suffix}`);
      mkdirSync(caseSidecar, { recursive: true });
      copyFileSync(targetDb, join(caseSidecar, 'index.sqlite'));
      if (trySymlink(dummySidecar, join(caseSidecar, `index.sqlite${suffix}`), 'file')) {
        const docSidecar = runDoctor({ brainDir, dataDir: caseSidecar, env: {} });
        assert.equal(docSidecar.ok, false);
        assert.equal(docSidecar.databases.index_sqlite.schema_ok, false);
        assert.equal(docSidecar.databases.index_sqlite.schema_error, 'SYMLINK_NOT_ALLOWED');
      }
    }

    const caseOrphanWal = join(symRoot, 'case-orphan-wal');
    mkdirSync(caseOrphanWal, { recursive: true });
    if (trySymlink(dummySidecar, join(caseOrphanWal, 'index.sqlite-wal'), 'file')) {
      const docOrphanWal = runDoctor({ brainDir, dataDir: caseOrphanWal, env: {} });
      assert.equal(docOrphanWal.ok, false);
      assert.equal(docOrphanWal.databases.index_sqlite.schema_ok, false);
      assert.equal(docOrphanWal.databases.index_sqlite.schema_error, 'SYMLINK_NOT_ALLOWED');
    }

    const caseDirGuard = join(symRoot, 'case-dir-guard');
    mkdirSync(join(caseDirGuard, 'guard.sqlite'), { recursive: true });
    const docBadGuard = runDoctor({ brainDir, dataDir: caseDirGuard, env: {} });
    assert.equal(docBadGuard.ok, false);
    assert.equal(docBadGuard.databases.guard_sqlite.exists, false);
    assert.equal(docBadGuard.databases.guard_sqlite.error, 'INVALID_DATA_FILE');
    assert.equal(docBadGuard.databases.guard_sqlite.guard_ok, false);
    assert.equal(docBadGuard.databases.guard_sqlite.guard_error, 'INVALID_DATA_FILE');

    const badAncestorFile = join(symRoot, 'not-a-dir');
    writeFileSync(badAncestorFile, 'file', 'utf8');
    const docEnotdir = runDoctor({ brainDir, dataDir: join(badAncestorFile, 'gate14'), env: {} });
    assert.equal(docEnotdir.ok, false);
    assert.equal(docEnotdir.databases.index_sqlite.schema_ok, false);
    assert.equal(docEnotdir.databases.index_sqlite.schema_error, 'INVALID_DATA_DIR');
    assert.equal(docEnotdir.databases.guard_sqlite.guard_ok, false);
    assert.equal(docEnotdir.databases.guard_sqlite.guard_error, 'INVALID_DATA_DIR');

    const caseCorruptGuard = join(symRoot, 'case-corrupt-guard');
    mkdirSync(caseCorruptGuard, { recursive: true });
    writeFileSync(join(caseCorruptGuard, 'guard.sqlite'), 'not a sqlite database\n', 'utf8');
    const docCorruptGuard = runDoctor({ brainDir, dataDir: caseCorruptGuard, env: {} });
    assert.equal(docCorruptGuard.ok, false);
    assert.equal(docCorruptGuard.databases.guard_sqlite.exists, true);
    assert.equal(docCorruptGuard.databases.guard_sqlite.guard_ok, false);
    assert.equal(docCorruptGuard.databases.guard_sqlite.guard_error, 'CORRUPT_OR_INCOMPLETE_GUARD_DB');

    const caseIncompleteGuard = join(symRoot, 'case-incomplete-guard');
    mkdirSync(caseIncompleteGuard, { recursive: true });
    const incGuardDb = new DatabaseSync(join(caseIncompleteGuard, 'guard.sqlite'));
    try {
      incGuardDb.exec(`
        CREATE TABLE guard_state (
          conversation_id TEXT PRIMARY KEY, last_checkpoint INTEGER, checked_offset INTEGER NOT NULL DEFAULT 0,
          active_tokens INTEGER NOT NULL DEFAULT 0, warned_tier INTEGER NOT NULL DEFAULT 0,
          compaction_count INTEGER NOT NULL DEFAULT 0, source_file TEXT NOT NULL DEFAULT '',
          source_dev TEXT NOT NULL DEFAULT '', source_ino TEXT NOT NULL DEFAULT '',
          prefix_sha256 TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
        );
      `);
    } finally { incGuardDb.close(); }
    const docIncompleteGuard = runDoctor({ brainDir, dataDir: caseIncompleteGuard, env: {} });
    assert.equal(docIncompleteGuard.ok, false);
    assert.equal(docIncompleteGuard.databases.guard_sqlite.guard_ok, false);
    assert.equal(docIncompleteGuard.databases.guard_sqlite.guard_error, 'CORRUPT_OR_INCOMPLETE_GUARD_DB');

    // R18: commented /* contentless_delete=1 */ spoofed FTS DDL must fail runDoctor
    const caseCommentSpoof = join(symRoot, 'case-comment-spoof');
    const { db: dbSpoof } = openIndexDb({ brainDir, dataDir: caseCommentSpoof, env: {} });
    closeDbQuietly(dbSpoof);
    const spoofDb = new DatabaseSync(join(caseCommentSpoof, 'index.sqlite'));
    try {
      spoofDb.exec(`
        DROP TABLE steps_fts;
        CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, content='', tokenize='unicode61' /* contentless_delete=1 */);
      `);
    } finally { spoofDb.close(); }
    const docSpoof = runDoctor({ brainDir, dataDir: caseCommentSpoof, env: {} });
    assert.equal(docSpoof.ok, false);
    assert.equal(docSpoof.databases.index_sqlite.schema_ok, false);
    assert.equal(docSpoof.databases.index_sqlite.schema_error, 'CORRUPT_OR_INCOMPLETE_SCHEMA');

    // R18: composite FK on step_embeddings must fail runDoctor
    const caseCompFk = join(symRoot, 'case-composite-fk');
    const { db: dbComp } = openIndexDb({ brainDir, dataDir: caseCompFk, env: {} });
    closeDbQuietly(dbComp);
    const compDb = new DatabaseSync(join(caseCompFk, 'index.sqlite'));
    try {
      compDb.exec(`
        DROP TABLE step_embeddings;
        CREATE UNIQUE INDEX idx_test_id_step ON steps(id, step_index);
        CREATE TABLE step_embeddings (
          step_id INTEGER PRIMARY KEY,
          model TEXT NOT NULL,
          dims INTEGER NOT NULL,
          vec BLOB NOT NULL,
          FOREIGN KEY(step_id, dims) REFERENCES steps(id, step_index) ON DELETE CASCADE
        );
      `);
    } finally { compDb.close(); }
    const docCompFk = runDoctor({ brainDir, dataDir: caseCompFk, env: {} });
    assert.equal(docCompFk.ok, false);
    assert.equal(docCompFk.databases.index_sqlite.schema_ok, false);
    assert.equal(docCompFk.databases.index_sqlite.schema_error, 'CORRUPT_OR_INCOMPLETE_SCHEMA');

    // R18: guard_state with unexpected un-defaulted NOT NULL column must fail runDoctor
    const caseExtraNotNullGuard = join(symRoot, 'case-extra-notnull-guard');
    mkdirSync(caseExtraNotNullGuard, { recursive: true });
    const extraGuardDb = new DatabaseSync(join(caseExtraNotNullGuard, 'guard.sqlite'));
    try {
      extraGuardDb.exec(`
        CREATE TABLE guard_state (
          conversation_id TEXT PRIMARY KEY, last_checkpoint INTEGER, checked_offset INTEGER NOT NULL DEFAULT 0,
          active_tokens INTEGER NOT NULL DEFAULT 0, warned_tier INTEGER NOT NULL DEFAULT 0,
          compaction_count INTEGER NOT NULL DEFAULT 0, source_file TEXT NOT NULL DEFAULT '',
          source_dev TEXT NOT NULL DEFAULT '', source_ino TEXT NOT NULL DEFAULT '',
          prefix_sha256 TEXT NOT NULL DEFAULT '', fork_ancestors_json TEXT,
          last_notice_json TEXT, updated_at TEXT NOT NULL, extra_blocker TEXT NOT NULL
        );
      `);
    } finally { extraGuardDb.close(); }
    const docExtraNotNull = runDoctor({ brainDir, dataDir: caseExtraNotNullGuard, env: {} });
    assert.equal(docExtraNotNull.ok, false);
    assert.equal(docExtraNotNull.databases.guard_sqlite.guard_ok, false);
    assert.equal(docExtraNotNull.databases.guard_sqlite.guard_error, 'CORRUPT_OR_INCOMPLETE_GUARD_DB');

    // R18: pre-migration 9-column core guard_state should report guard_ok=true and guard_needs_migration=true
    const caseCoreOnlyGuard = join(symRoot, 'case-core-only-guard');
    mkdirSync(caseCoreOnlyGuard, { recursive: true });
    const coreOnlyDb = new DatabaseSync(join(caseCoreOnlyGuard, 'guard.sqlite'));
    try {
      coreOnlyDb.exec(`
        CREATE TABLE guard_state (
          conversation_id TEXT PRIMARY KEY, last_checkpoint INTEGER, checked_offset INTEGER NOT NULL DEFAULT 0,
          active_tokens INTEGER NOT NULL DEFAULT 0, warned_tier INTEGER NOT NULL DEFAULT 0,
          compaction_count INTEGER NOT NULL DEFAULT 0, fork_ancestors_json TEXT,
          last_notice_json TEXT, updated_at TEXT NOT NULL
        );
      `);
    } finally { coreOnlyDb.close(); }
    const docCoreOnly = runDoctor({ brainDir, dataDir: caseCoreOnlyGuard, env: {} });
    assert.equal(docCoreOnly.ok, true);
    assert.equal(docCoreOnly.databases.guard_sqlite.guard_ok, true);
    assert.equal(docCoreOnly.databases.guard_sqlite.guard_needs_migration, true);

    // R19: quoted column name and quoted option token spoofs must fail runDoctor FTS checks
    for (const [label, ddl] of [
      ['case-quoted-col-spoof', `CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, "contentless_delete = 1", content='', tokenize='unicode61');`],
      ['case-quoted-opt-spoof', `CREATE VIRTUAL TABLE steps_fts USING fts5(raw_text, cjk_bigrams, content='', tokenize="unicode61 tokenchars 'contentless_delete=1'");`],
    ]) {
      const spoofDir = join(symRoot, label);
      const { db: dbS } = openIndexDb({ brainDir, dataDir: spoofDir, env: {} });
      closeDbQuietly(dbS);
      const rawS = new DatabaseSync(join(spoofDir, 'index.sqlite'));
      try { rawS.exec(`DROP TABLE steps_fts; ${ddl}`); } finally { rawS.close(); }
      const docS = runDoctor({ brainDir, dataDir: spoofDir, env: {} });
      assert.equal(docS.ok, false, label);
      assert.equal(docS.databases.index_sqlite.schema_ok, false, label);
      assert.equal(docS.databases.index_sqlite.schema_error, 'CORRUPT_OR_INCOMPLETE_SCHEMA', label);
    }

    // R19: extra incompatible FK alongside valid single-column FK must fail runDoctor
    const caseExtraFk = join(symRoot, 'case-extra-fk');
    const { db: dbExtraFk } = openIndexDb({ brainDir, dataDir: caseExtraFk, env: {} });
    closeDbQuietly(dbExtraFk);
    const extraFkDb = new DatabaseSync(join(caseExtraFk, 'index.sqlite'));
    try {
      extraFkDb.exec(`
        DROP TABLE step_embeddings;
        CREATE TABLE step_embeddings (
          step_id INTEGER PRIMARY KEY REFERENCES steps(id) ON DELETE CASCADE,
          model TEXT NOT NULL,
          dims INTEGER NOT NULL REFERENCES steps(id),
          vec BLOB NOT NULL
        );
      `);
    } finally { extraFkDb.close(); }
    const docExtraFk = runDoctor({ brainDir, dataDir: caseExtraFk, env: {} });
    assert.equal(docExtraFk.ok, false);
    assert.equal(docExtraFk.databases.index_sqlite.schema_ok, false);
    assert.equal(docExtraFk.databases.index_sqlite.schema_error, 'CORRUPT_OR_INCOMPLETE_SCHEMA');

    // R19: guard_state with unexpected NOT NULL on last_notice_json must fail runDoctor
    const caseNotNullNotice = join(symRoot, 'case-notnull-notice-guard');
    mkdirSync(caseNotNullNotice, { recursive: true });
    const noticeGuardDb = new DatabaseSync(join(caseNotNullNotice, 'guard.sqlite'));
    try {
      noticeGuardDb.exec(`
        CREATE TABLE guard_state (
          conversation_id TEXT PRIMARY KEY, last_checkpoint INTEGER, checked_offset INTEGER NOT NULL DEFAULT 0,
          active_tokens INTEGER NOT NULL DEFAULT 0, warned_tier INTEGER NOT NULL DEFAULT 0,
          compaction_count INTEGER NOT NULL DEFAULT 0, source_file TEXT NOT NULL DEFAULT '',
          source_dev TEXT NOT NULL DEFAULT '', source_ino TEXT NOT NULL DEFAULT '',
          prefix_sha256 TEXT NOT NULL DEFAULT '', fork_ancestors_json TEXT,
          last_notice_json TEXT NOT NULL, updated_at TEXT NOT NULL
        );
      `);
    } finally { noticeGuardDb.close(); }
    const docNoticeGuard = runDoctor({ brainDir, dataDir: caseNotNullNotice, env: {} });
    assert.equal(docNoticeGuard.ok, false);
    assert.equal(docNoticeGuard.databases.guard_sqlite.guard_ok, false);
    assert.equal(docNoticeGuard.databases.guard_sqlite.guard_error, 'CORRUPT_OR_INCOMPLETE_GUARD_DB');

    // R20: sanitizeErrorMessage redacts URL userinfo, query params, and fragments without breaking plain URLs
    assert.equal(
      sanitizeErrorMessage('Failed calling https://alice:pw@api.example.com/v1/embeddings?api_key=SECRET_URL_TOKEN#frag'),
      'Failed calling https://api.example.com/v1/embeddings?[redacted]',
    );
    assert.equal(
      sanitizeErrorMessage('IPv6 http://[::1]:11434/v1/embeddings?api_key=SECRET_IPV6 and https://u:p(w)@api.example.com/v1?k=a(b)SECRET_PAREN'),
      'IPv6 http://[::1]:11434/v1/embeddings?[redacted] and https://api.example.com/v1?[redacted]',
    );
    assert.equal(
      sanitizeErrorMessage('See (https://example.com/a) for details'),
      'See (https://example.com/a) for details',
    );

    // R20: conversation_id INTEGER PRIMARY KEY fails runDoctor guard_state inspection
    const caseIntPkGuard = join(symRoot, 'case-int-pk-guard');
    mkdirSync(caseIntPkGuard, { recursive: true });
    const intPkDb = new DatabaseSync(join(caseIntPkGuard, 'guard.sqlite'));
    try {
      intPkDb.exec(`
        CREATE TABLE guard_state (
          conversation_id INTEGER PRIMARY KEY, last_checkpoint INTEGER, checked_offset INTEGER NOT NULL DEFAULT 0,
          active_tokens INTEGER NOT NULL DEFAULT 0, warned_tier INTEGER NOT NULL DEFAULT 0,
          compaction_count INTEGER NOT NULL DEFAULT 0, source_file TEXT NOT NULL DEFAULT '',
          source_dev TEXT NOT NULL DEFAULT '', source_ino TEXT NOT NULL DEFAULT '',
          prefix_sha256 TEXT NOT NULL DEFAULT '', fork_ancestors_json TEXT,
          last_notice_json TEXT, updated_at TEXT NOT NULL
        );
      `);
    } finally { intPkDb.close(); }
    const docIntPkGuard = runDoctor({ brainDir, dataDir: caseIntPkGuard, env: {} });
    assert.equal(docIntPkGuard.ok, false);
    assert.equal(docIntPkGuard.databases.guard_sqlite.guard_ok, false);
    assert.equal(docIntPkGuard.databases.guard_sqlite.guard_error, 'CORRUPT_OR_INCOMPLETE_GUARD_DB');

    // R20: runDoctor rejects dataDir inside ANTIGRAVITY_APP_DATA_DIR/brain even when AGY_CONTEXT_BRAIN_DIR overrides active root
    const altAppData = join(symRoot, 'alt-app-data');
    const nestedAppBrainData = join(altAppData, 'brain', 'doctor-sub');
    mkdirSync(nestedAppBrainData, { recursive: true });
    const docMultiBrain = runDoctor({ env: { AGY_CONTEXT_BRAIN_DIR: brainDir, ANTIGRAVITY_APP_DATA_DIR: altAppData, AGY_CONTEXT_DATA_DIR: nestedAppBrainData } });
    assert.equal(docMultiBrain.ok, false);
    assert.equal(docMultiBrain.databases.index_sqlite.schema_error, 'CACHE_BRAIN_OVERLAP');
    assert.equal(docMultiBrain.databases.guard_sqlite.guard_error, 'CACHE_BRAIN_OVERLAP');
  });

  it('enforces R25 dynamic openWorldHint, ctx_sessions budget, and array search isError', async (t) => {
    const sandbox = mkdtempSync(join(tmpdir(), 'agy-ctx-r25-mcp-'));
    t.after(() => rmSync(sandbox, { recursive: true, force: true }));
    const brainDir = join(sandbox, 'brain');
    const dataDir = join(sandbox, 'plugin_data');
    mkdirSync(brainDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const localSrv = createMcpServer({ brainDir, dataDir, env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: 'http://127.0.0.1:11434/v1/embeddings' } });
    await localSrv.dispatchMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } });
    const localList = await localSrv.dispatchMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(localList.result.tools.find(tool => tool.name === 'ctx_search').annotations.openWorldHint, false);

    const remoteSrv = createMcpServer({
      brainDir, dataDir,
      env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: 'https://embed.example.com/v1/embeddings', AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING: '1' },
    });
    await remoteSrv.dispatchMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {} } });
    const remoteList = await remoteSrv.dispatchMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    assert.equal(remoteList.result.tools.find(tool => tool.name === 'ctx_search').annotations.openWorldHint, true);
    assert.equal(remoteList.result.tools.find(tool => tool.name === 'ctx_sessions').annotations.openWorldHint, false);

    const r25Logs = join(brainDir, 'r25-mcp-cid', '.system_generated', 'logs');
    mkdirSync(r25Logs, { recursive: true });
    writeFileSync(join(r25Logs, 'transcript.jsonl'), `${JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'MCP R25 session budget check' })}\n`, 'utf8');

    const sessTimed = await executeToolCall('ctx_sessions', {}, { brainDir, dataDir, deadlineAt: 0 });
    assert.equal(sessTimed.isError, false);
    assert.equal(JSON.parse(sessTimed.content[0].text).partial, true);

    const arrSearchTimed = await executeToolCall('ctx_search', { conversation_ids: ['r25-mcp-cid'], query: 'budget' }, { brainDir, dataDir, deadlineAt: 0 });
    assert.equal(arrSearchTimed.isError, true);
    assert.equal(JSON.parse(arrSearchTimed.content[0].text).reason, 'TIMED_OUT');
  });
});

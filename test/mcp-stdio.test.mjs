import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { MAX_RESPONSE_BYTES } from '../src/tools.mjs';
import { SERVER_INFO, createMcpServer } from '../src/mcp-server.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MCP_SERVER_PATH = join(REPO_ROOT, 'src', 'mcp-server.mjs');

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
        const resolveWaiter = waiters.shift();
        resolveWaiter(parsed);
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

  function sendRaw(line) {
    child.stdin.write(`${line}\n`);
  }

  function sendJson(obj) {
    sendRaw(JSON.stringify(obj));
  }

  function getStderr() {
    return stderrText;
  }

  return { sendRaw, sendJson, nextMessage, getStderr };
}

function seedConversation(brainDir, conversationId) {
  const logsDir = join(brainDir, conversationId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const bigPadding = '详细日志输出信息 budget_check_padding '.repeat(220);
  const records = [
    {
      step_index: 0,
      source: 'USER',
      type: 'USER_INPUT',
      created_at: '2026-12-01T12:00:00Z',
      content: '请帮我排查 ECONNREFUSED 和压缩策略问题。',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T12:00:10Z',
      content: `Fixed retry loop in src/auth/token-store.mjs for ECONNREFUSED. ${bigPadding}`,
      tool_calls: [
        { name: 'edit_file', args: { TargetFile: 'src/auth/token-store.mjs' } },
      ],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-01T12:01:00Z',
      content: `Verified CJK 压缩 search and byte_offset alignment. ${bigPadding}`,
    },
  ];
  const filePath = join(logsDir, 'transcript_full.jsonl');
  writeFileSync(filePath, `${records.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

describe('MCP Stdio Server End-to-End', () => {
  it('handles full MCP stdio JSON-RPC lifecycle, 4 tools <= 4096 bytes, and error codes', async (t) => {
    const sandbox = mkdtempSync(join(tmpdir(), 'agy-ts-stdio-'));
    const brainDir = join(sandbox, 'brain');
    const dataDir = join(sandbox, 'plugin_data');
    mkdirSync(brainDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const convId = 'conv-stdio-001';
    seedConversation(brainDir, convId);

    const child = spawn(process.execPath, [MCP_SERVER_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        AGY_TRANSCRIPT_SEARCH_BRAIN_DIR: brainDir,
        AGY_TRANSCRIPT_SEARCH_DATA_DIR: dataDir,
      },
    });

    t.after(() => {
      try {
        if (child.exitCode === null && !child.killed) {
          child.kill('SIGTERM');
        }
      } catch {}
      rmSync(sandbox, { recursive: true, force: true });
    });

    const rpc = createJsonRpcClient(child);

    // 0. Pre-initialize tools/list must fail with -32002
    rpc.sendJson({
      jsonrpc: '2.0',
      id: 0,
      method: 'tools/list',
    });
    const preInitRes = await rpc.nextMessage();
    assert.equal(preInitRes.id, 0);
    assert.equal(preInitRes.error.code, -32002);

    // 1. initialize
    rpc.sendJson({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      },
    });
    const initRes = await rpc.nextMessage();
    assert.equal(initRes.jsonrpc, '2.0');
    assert.equal(initRes.id, 1);
    assert.equal(initRes.result.protocolVersion, '2025-03-26');
    assert.equal(initRes.result.serverInfo.name, 'agy-transcript-search');
    assert.equal(initRes.result.serverInfo.version, '1.2.0');
    assert.ok(initRes.result.capabilities.tools);

    // 2. notifications/initialized (must produce NO response) + ping verification
    rpc.sendJson({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    });
    rpc.sendJson({
      jsonrpc: '2.0',
      id: 2,
      method: 'ping',
    });
    const pingRes = await rpc.nextMessage();
    assert.equal(pingRes.id, 2);
    assert.deepEqual(pingRes.result, {});

    // 3. tools/list -> exactly 4 read-only tools
    rpc.sendJson({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
    });
    const listRes = await rpc.nextMessage();
    assert.equal(listRes.id, 3);
    assert.equal(listRes.result.tools.length, 4);
    assert.deepEqual(
      listRes.result.tools.map(tool => tool.name),
      ['transcript_search', 'transcript_read_steps', 'transcript_timeline', 'transcript_list_sessions'],
    );
    for (const tool of listRes.result.tools) {
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.destructiveHint, false);
      assert.equal(tool.annotations.idempotentHint, true);
      assert.equal(tool.annotations.openWorldHint, false);
    }

    // 4. tools/call -> transcript_search
    rpc.sendJson({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'transcript_search',
        arguments: {
          conversation_id: convId,
          query: '压缩 byte_offset',
        },
      },
    });
    const searchRes = await rpc.nextMessage();
    assert.equal(searchRes.id, 4);
    assert.equal(searchRes.result.isError, false);
    const searchText = searchRes.result.content[0].text;
    assert.ok(Buffer.byteLength(searchText, 'utf8') <= MAX_RESPONSE_BYTES);
    const searchJson = JSON.parse(searchText);
    assert.equal(searchJson.ok, true);
    assert.equal(searchJson.found, true);
    assert.deepEqual(searchJson.hits.map(h => h.step_index), [2]);
    assert.ok(Number.isInteger(searchJson.hits[0].chars) && searchJson.hits[0].chars > 280);

    // 5. tools/call -> transcript_read_steps (verify <= 4096 bytes even on large steps)
    rpc.sendJson({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'transcript_read_steps',
        arguments: {
          conversation_id: convId,
          start_step: 0,
          end_step: 2,
          max_chars: 3800,
        },
      },
    });
    const readRes = await rpc.nextMessage();
    assert.equal(readRes.id, 5);
    assert.equal(readRes.result.isError, false);
    const readText = readRes.result.content[0].text;
    assert.ok(Buffer.byteLength(readText, 'utf8') <= MAX_RESPONSE_BYTES);
    const readJson = JSON.parse(readText);
    assert.equal(readJson.ok, true);
    assert.ok(readJson.steps.length >= 1);
    assert.ok(Number.isInteger(readJson.steps[0].chars));

    // 6. tools/call -> transcript_timeline
    rpc.sendJson({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'transcript_timeline',
        arguments: {
          conversation_id: convId,
          kind: 'all',
          limit: 10,
        },
      },
    });
    const timelineRes = await rpc.nextMessage();
    assert.equal(timelineRes.id, 6);
    assert.equal(timelineRes.result.isError, false);
    const timelineText = timelineRes.result.content[0].text;
    assert.ok(Buffer.byteLength(timelineText, 'utf8') <= MAX_RESPONSE_BYTES);
    const timelineJson = JSON.parse(timelineText);
    assert.equal(timelineJson.ok, true);
    assert.equal(timelineJson.total_steps, 3);
    assert.equal(timelineJson.entries.length, 3);
    assert.ok(Number.isInteger(timelineJson.entries[2].chars));

    // 7. Invalid JSON -> -32700 Parse error
    rpc.sendRaw('{not valid json');
    const parseErrRes = await rpc.nextMessage();
    assert.equal(parseErrRes.id, null);
    assert.equal(parseErrRes.error.code, -32700);

    // 8. Unknown method -> -32601 Method not found
    rpc.sendJson({
      jsonrpc: '2.0',
      id: 7,
      method: 'nonexistent/method',
    });
    const methodErrRes = await rpc.nextMessage();
    assert.equal(methodErrRes.id, 7);
    assert.equal(methodErrRes.error.code, -32601);

    // 9. Invalid conversation_id -> isError: true
    rpc.sendJson({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: {
        name: 'transcript_search',
        arguments: {
          conversation_id: '../etc',
          query: 'secret',
        },
      },
    });
    const badConvRes = await rpc.nextMessage();
    assert.equal(badConvRes.id, 8);
    assert.equal(badConvRes.result.isError, true);
    const badConvText = badConvRes.result.content[0].text;
    assert.ok(Buffer.byteLength(badConvText, 'utf8') <= MAX_RESPONSE_BYTES);
    assert.equal(JSON.parse(badConvText).code, 'INVALID_CONVERSATION_ID');

    // Clean shutdown on stdin EOF
    const exitPromise = new Promise(resolve => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    child.stdin.end();
    const exited = await exitPromise;
    assert.equal(exited.code, 0);
    const stderrLines = rpc
      .getStderr()
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean);
    const sawSqliteExperimentalWarning = stderrLines.some(line =>
      /ExperimentalWarning.*SQLite/i.test(line),
    );
    const unexpectedStderr = stderrLines.filter(line => {
      if (/ExperimentalWarning.*SQLite/i.test(line)) return false;
      if (
        sawSqliteExperimentalWarning &&
        /^\(Use `\S+ --trace-warnings \.\.\.` to show where the warning was created\)$/.test(line)
      ) {
        return false;
      }
      return true;
    });
    assert.deepEqual(unexpectedStderr, []);
  });

  it('exposes createMcpServer lifecycle, protocol guards, error capping, and CLI flags', async () => {
    const server = createMcpServer();
    assert.equal(server.serverInfo.name, SERVER_INFO.name);
    assert.equal(server.serverInfo.version, '1.2.0');
    assert.equal(server.tools.length, 4);

    // Bare notifications/initialized before initialize must NOT unlock tools (-32002)
    const bareInitNotif = await server.dispatchMessage({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    assert.equal(bareInitNotif, null);

    // Pre-initialize rejection (-32002) and pre-init batch rejection (-32600)
    const preInitCall = await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 'pre-1',
      method: 'tools/call',
      params: { name: 'transcript_search', arguments: {} },
    });
    assert.equal(preInitCall.error.code, -32002);

    const preInitBatch = await server.dispatchMessage([
      { jsonrpc: '2.0', id: 'pb-1', method: 'initialize', params: { protocolVersion: '2025-06-18' } },
    ]);
    assert.equal(preInitBatch.error.code, -32600);

    // Invalid request IDs (null and non-integer float -> -32600)
    const nullIdRes = await server.dispatchMessage({ jsonrpc: '2.0', id: null, method: 'ping' });
    assert.equal(nullIdRes.error.code, -32600);
    const floatIdRes = await server.dispatchMessage({ jsonrpc: '2.0', id: 1.5, method: 'ping' });
    assert.equal(floatIdRes.error.code, -32600);

    // Missing or invalid jsonrpc version (-32600)
    const missingRpc = await server.dispatchMessage({ id: 'bad-1', method: 'ping' });
    assert.equal(missingRpc.error.code, -32600);
    const wrongRpc = await server.dispatchMessage({ jsonrpc: '1.0', id: 'bad-2', method: 'ping' });
    assert.equal(wrongRpc.error.code, -32600);

    // Initialize under 2025-11-25 (batches disallowed in >= 2025-06-18)
    const initRes = await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 'init-1',
      method: 'initialize',
      params: { protocolVersion: '2025-11-25' },
    });
    assert.equal(initRes.result.protocolVersion, '2025-11-25');
    await server.dispatchMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });

    const batchErr = await server.dispatchMessage([
      { jsonrpc: '2.0', id: 'b1', method: 'ping' },
    ]);
    assert.equal(batchErr.error.code, -32600);

    // Unknown tool (-32602) and capped oversized method/tool echo
    const unknownTool = await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 'u1',
      method: 'tools/call',
      params: { name: 't'.repeat(200), arguments: {} },
    });
    assert.equal(unknownTool.error.code, -32602);
    assert.ok(unknownTool.error.message.length < 96);

    const unknownMethod = await server.dispatchMessage({
      jsonrpc: '2.0',
      id: 'u2',
      method: 'm'.repeat(200),
    });
    assert.equal(unknownMethod.error.code, -32601);
    assert.ok(unknownMethod.error.message.length < 96);

    const versionOut = execFileSync(process.execPath, [MCP_SERVER_PATH, '--version'], { encoding: 'utf8' });
    assert.equal(versionOut.trim(), SERVER_INFO.version);
    assert.equal(versionOut.trim(), '1.2.0');

    const helpOut = execFileSync(process.execPath, [MCP_SERVER_PATH, '--help'], { encoding: 'utf8' });
    assert.ok(helpOut.includes('AGY_TRANSCRIPT_SEARCH_BRAIN_DIR'));
  });

  it('supports v1.2.0 tools over stdio: subagent filtering, workspaces preservation, conversation_id="*", OR/regex, <=4096B', async (t) => {
    const sandbox = mkdtempSync(join(tmpdir(), 'agy-ts-stdio-v11-'));
    const brainDir = join(sandbox, 'brain');
    const dataDir = join(sandbox, 'plugin_data');
    mkdirSync(brainDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const writeConv = (convId, records, mtimeSec) => {
      const logsDir = join(brainDir, convId, '.system_generated', 'logs');
      mkdirSync(logsDir, { recursive: true });
      const filePath = join(logsDir, 'transcript_full.jsonl');
      const body = Array.isArray(records)
        ? `${records.map(r => JSON.stringify(r)).join('\n')}\n`
        : records;
      writeFileSync(filePath, body, 'utf8');
      utimesSync(filePath, mtimeSec, mtimeSec);
      return filePath;
    };

    const baseSec = Math.floor(Date.now() / 1000) - 300;
    const bigCjkPad = '跨会话超长多字节中文预算控制验证文本'.repeat(180);

    // Older session: exact CJK "压缩", plus noisy SYSTEM_MESSAGE/CHECKPOINT and steps 0..5 for around_step
    writeConv('conv-v11-a', [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '2026-12-01T08:00:00Z', content: 'STDIO_NOISE_KEY system banner' },
      { step_index: 1, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T08:01:00Z', content: 'Active Workspaces: /srv/projects/posix-app\n\n<USER_REQUEST>\n实现精确 压缩 与 STDIO_NOISE_KEY 测试。\n</USER_REQUEST>' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T08:02:00Z', content: `Step 2 context for around_step window. ${bigCjkPad}` },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T08:03:00Z', content: 'Step 3 center target for around_step.' },
      { step_index: 4, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T08:04:00Z', content: 'Step 4 follow-up prompt.' },
      { step_index: 5, source: 'SYSTEM', type: 'CHECKPOINT', created_at: '2026-12-01T08:05:00Z', content: 'STDIO_NOISE_KEY checkpoint' },
    ], baseSec + 10);

    // Newer session: English "compaction", Windows workspace, ECONNRESET regex target, and big CJK payload
    writeConv('11111111-2222-4333-8444-555555555555', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T09:00:00Z', content: 'Active Workspaces: D:\\projects\\win-app\n\n<USER_REQUEST>\nCheck Wi-Fi and compaction handling.\n</USER_REQUEST>' },
      { step_index: 1, source: 'ERROR', type: 'ERROR_MESSAGE', created_at: '2026-12-01T09:01:00Z', error: `connect ECONNRESET during 压缩测试 ${bigCjkPad}` },
    ], baseSec + 30);

    // Extra session for OR + oversized cross-session budget test
    writeConv('conv-v11-c', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: `5G modem diagnostics ${bigCjkPad}` },
    ], baseSec + 50);

    // Empty session and symlinked session dir should be skipped by list_sessions
    writeConv('conv-v11-empty', '', baseSec + 60);
    const outsideDir = join(sandbox, 'outside-stdio');
    mkdirSync(join(outsideDir, '.system_generated', 'logs'), { recursive: true });
    writeFileSync(
      join(outsideDir, '.system_generated', 'logs', 'transcript_full.jsonl'),
      `${JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', content: 'OUTSIDE_STDIO_SECRET' })}\n`,
      'utf8',
    );
    try {
      symlinkSync(outsideDir, join(brainDir, 'conv-v11-sym'), 'dir');
    } catch {
      // Ignore on OSes without unprivileged symlinks; regular entries still tested
    }

    // Promptless SYSTEM_MESSAGE subagent session (excluded by default, shown with include_subagents: true)
    writeConv('conv-v12-subagent', [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '2026-12-01T11:00:00Z', content: 'Subagent prompt banner' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T11:01:00Z', content: 'Subagent worker output' },
    ], baseSec + 70);

    // Seed extra oversized-workspace sessions to exercise list_sessions <= 4096 byte trimming over stdio
    for (let i = 0; i < 10; i += 1) {
      writeConv(`conv-v11-pad-${i}`, [
        {
          step_index: 0,
          source: 'USER',
          type: 'USER_INPUT',
          created_at: '2026-12-01T07:00:00Z',
          workspaces: [`/srv/projects/extra-${i}-${'w'.repeat(110)}`],
          content: '中文预算填充提示词记录'.repeat(15),
        },
      ], baseSec - 50 + i);
    }

    const child = spawn(process.execPath, [MCP_SERVER_PATH], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        AGY_TRANSCRIPT_SEARCH_BRAIN_DIR: brainDir,
        AGY_TRANSCRIPT_SEARCH_DATA_DIR: dataDir,
      },
    });

    t.after(() => {
      try {
        if (child.exitCode === null && !child.killed) {
          child.kill('SIGTERM');
        }
      } catch {}
      rmSync(sandbox, { recursive: true, force: true });
    });

    const rpc = createJsonRpcClient(child);

    rpc.sendJson({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'v12-stdio-client', version: '1.2.0' },
      },
    });
    const initRes = await rpc.nextMessage();
    assert.equal(initRes.result.serverInfo.version, '1.2.0');
    rpc.sendJson({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

    let nextId = 2;
    const callTool = async (name, args) => {
      const id = nextId++;
      rpc.sendJson({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
      const res = await rpc.nextMessage();
      assert.equal(res.id, id);
      const rawText = res.result.content[0].text;
      assert.ok(Buffer.byteLength(rawText, 'utf8') <= MAX_RESPONSE_BYTES, `${name} exceeded 4096 bytes`);
      return { isError: res.result.isError, data: JSON.parse(rawText) };
    };

    // 1. transcript_list_sessions: reverse mtime, skips empty/subagent/symlink, preserves workspaces <= 4096B even with limit=30
    const listAll = await callTool('transcript_list_sessions', { limit: 30 });
    assert.equal(listAll.isError, false);
    assert.equal(listAll.data.ok, true);
    assert.equal(listAll.data.sessions[0].conversation_id, 'conv-v11-c');
    assert.equal(listAll.data.sessions.some(s => s.conversation_id === 'conv-v11-empty' || s.conversation_id === 'conv-v11-sym' || s.conversation_id === 'conv-v12-subagent'), false);
    for (const s of listAll.data.sessions) {
      if (s.conversation_id !== 'conv-v11-c') {
        assert.ok(s.workspaces.length >= 1, `Expected workspace preserved on ${s.conversation_id}`);
      }
    }

    const listWithSub = await callTool('transcript_list_sessions', { limit: 10, include_subagents: true });
    assert.equal(listWithSub.isError, false);
    const subRow = listWithSub.data.sessions.find(s => s.conversation_id === 'conv-v12-subagent');
    assert.ok(subRow);
    assert.equal(subRow.is_subagent, true);

    // Windows backslash workspace filter
    const listWin = await callTool('transcript_list_sessions', { workspace: 'D:\\projects\\win-app' });
    assert.equal(listWin.isError, false);
    assert.deepEqual(listWin.data.sessions.map(s => s.conversation_id), ['11111111-2222-4333-8444-555555555555']);

    // 2. Cross-session search "*": Stage 1 exact CJK + oversized CJK response <= 4096 bytes
    const crossExact = await callTool('transcript_search', {
      conversation_id: '*',
      query: '压缩',
      limit: 20,
    });
    assert.equal(crossExact.isError, false);
    assert.equal(crossExact.data.cross_session, true);
    assert.equal(crossExact.data.match_mode, 'exact');
    assert.ok(crossExact.data.hits.some(h => h.conversation_id === 'conv-v11-a'));
    assert.ok(Number.isInteger(crossExact.data.hits[0].chars));

    // Cross-session OR across sessions
    const crossOr = await callTool('transcript_search', {
      conversation_id: '*',
      query: '5G OR Wi-Fi',
    });
    assert.equal(crossOr.isError, false);
    assert.deepEqual(
      crossOr.data.hits.map(h => h.conversation_id).sort(),
      ['11111111-2222-4333-8444-555555555555', 'conv-v11-c'],
    );

    // Cross-session regex mode
    const crossRegex = await callTool('transcript_search', {
      conversation_id: '*',
      query: 'ECONNREFUSED|ECONNRESET',
      mode: 'regex',
    });
    assert.equal(crossRegex.isError, false);
    assert.equal(crossRegex.data.match_mode, 'regex');
    assert.deepEqual(crossRegex.data.hits.map(h => h.conversation_id), ['11111111-2222-4333-8444-555555555555']);

    // Cross-session oversized multi-byte CJK hits stay <= 4096 bytes valid JSON
    const crossBigCjk = await callTool('transcript_search', {
      conversation_id: '*',
      query: '跨会话超长多字节',
      max_sessions: 15,
      limit: 20,
    });
    assert.equal(crossBigCjk.isError, false);
    assert.ok(crossBigCjk.data.hits.length >= 1);

    // 3. around_step + window + chars & error guards
    const aroundRes = await callTool('transcript_read_steps', {
      conversation_id: 'conv-v11-a',
      around_step: 3,
      window: 1,
    });
    assert.equal(aroundRes.isError, false);
    assert.equal(aroundRes.data.around_step, 3);
    assert.equal(aroundRes.data.window, 1);
    assert.deepEqual(aroundRes.data.steps.map(s => s.step_index), [2, 3, 4]);
    assert.ok(Number.isInteger(aroundRes.data.steps[0].chars));

    // Timeline noise suppression vs include_system
    const tlDefault = await callTool('transcript_timeline', { conversation_id: 'conv-v11-a', kind: 'all' });
    assert.equal(tlDefault.isError, false);
    assert.deepEqual(tlDefault.data.entries.map(e => e.step_index), [4, 3, 2, 1]);
    assert.ok(Number.isInteger(tlDefault.data.entries[1].chars));

    const tlWithSys = await callTool('transcript_timeline', {
      conversation_id: 'conv-v11-a',
      kind: 'all',
      include_system: true,
    });
    assert.equal(tlWithSys.isError, false);
    assert.deepEqual(tlWithSys.data.entries.map(e => e.step_index), [5, 4, 3, 2, 1, 0]);

    // 4. Error codes over stdio: INVALID_REGEX, mixed around_step/start_step, '*' guards
    for (const badQuery of ['(.+)+', '', 123, 'a'.repeat(201)]) {
      const badRegex = await callTool('transcript_search', {
        conversation_id: 'conv-v11-a',
        query: badQuery,
        mode: 'regex',
      });
      assert.equal(badRegex.isError, true);
      assert.equal(badRegex.data.code, 'INVALID_REGEX');
    }

    const badMixed = await callTool('transcript_read_steps', {
      conversation_id: 'conv-v11-a',
      start_step: 0,
      end_step: 2,
      around_step: 1,
    });
    assert.equal(badMixed.isError, true);
    assert.equal(badMixed.data.code, 'INVALID_ARGUMENT');

    const badWildcardSteps = await callTool('transcript_read_steps', {
      conversation_id: '*',
      start_step: 0,
      end_step: 1,
    });
    assert.equal(badWildcardSteps.isError, true);
    assert.equal(badWildcardSteps.data.code, 'INVALID_CONVERSATION_ID');

    const badWildcardAfter = await callTool('transcript_search', {
      conversation_id: '*',
      query: 'foo',
      after_step: 0,
    });
    assert.equal(badWildcardAfter.isError, true);
    assert.equal(badWildcardAfter.data.code, 'INVALID_ARGUMENT');

    const exitPromise = new Promise(resolve => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    child.stdin.end();
    const exited = await exitPromise;
    assert.equal(exited.code, 0);
    const unexpectedStderr = rpc
      .getStderr()
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean)
      .filter(line => !/ExperimentalWarning.*SQLite/i.test(line) && !/^\(Use `\S+ --trace-warnings/.test(line));
    assert.deepEqual(unexpectedStderr, []);
  });
});

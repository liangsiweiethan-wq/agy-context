import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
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
  it('handles full MCP stdio JSON-RPC lifecycle, 3 tools <= 4096 bytes, and error codes', async (t) => {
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

    // 3. tools/list -> exactly 3 read-only tools
    rpc.sendJson({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/list',
    });
    const listRes = await rpc.nextMessage();
    assert.equal(listRes.id, 3);
    assert.equal(listRes.result.tools.length, 3);
    assert.deepEqual(
      listRes.result.tools.map(tool => tool.name),
      ['transcript_search', 'transcript_read_steps', 'transcript_timeline'],
    );
    for (const tool of listRes.result.tools) {
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.equal(tool.annotations.destructiveHint, false);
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
    assert.equal(server.tools.length, 3);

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

    const helpOut = execFileSync(process.execPath, [MCP_SERVER_PATH, '--help'], { encoding: 'utf8' });
    assert.ok(helpOut.includes('AGY_TRANSCRIPT_SEARCH_BRAIN_DIR'));
  });
});

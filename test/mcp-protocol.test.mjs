import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { MAX_RESPONSE_BYTES, PACKAGE_VERSION } from '../src/core/config.mjs';
import { SERVER_INFO, createMcpServer, runDoctor } from '../src/mcp/server.mjs';
import { MCP_SERVER_PATH, createJsonRpcClient } from './helpers/mcp-client.mjs';
import { makeTempDir, writeTranscript } from './helpers/sandbox.mjs';

describe('MCP stdio protocol lifecycle & CLI flags', () => {
  it('handles full JSON-RPC 2.0 stdio lifecycle, all 4 ctx_* tools <=4096B, and clean shutdown', async (t) => {
    const sandbox = makeTempDir(t, 'agy-ctx-stdio-');
    const appDataDir = join(sandbox, 'antigravity');
    const brainDir = join(appDataDir, 'brain');
    const dataDir = join(sandbox, 'plugin_data');
    mkdirSync(brainDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    const baseSec = 1_764_600_000;
    const bigCjkPad = '跨会话超长多字节中文预算控制验证文本'.repeat(180);

    writeTranscript(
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

    writeTranscript(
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

    writeTranscript(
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
    });

    const rpc = createJsonRpcClient(child);

    rpc.sendJson({ jsonrpc: '2.0', id: 0, method: 'tools/list' });
    const preInitRes = await rpc.nextMessage();
    assert.equal(preInitRes.id, 0);
    assert.equal(preInitRes.error.code, -32002);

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

    rpc.sendJson({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });
    rpc.sendJson({ jsonrpc: '2.0', id: 2, method: 'ping' });
    const pingRes = await rpc.nextMessage();
    assert.equal(pingRes.id, 2);
    assert.deepEqual(pingRes.result, {});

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

    const sessRes = await callTool('ctx_sessions', { limit: 20 });
    assert.equal(sessRes.isError, false);
    assert.equal(sessRes.data.ok, true);
    assert.equal(sessRes.data.sessions.some(s => s.conversation_id === 'conv-stdio-subagent'), false);
    assert.equal(sessRes.data.sessions.some(s => s.conversation_id === 'conv-stdio-sym'), false);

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

    const tlRes = await callTool('ctx_timeline', {
      conversation_id: 'conv-stdio-a',
      kind: 'checkpoints',
    });
    assert.equal(tlRes.isError, false);
    assert.deepEqual(tlRes.data.entries.map(e => e.step_index), [3]);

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

  it('enforces protocol guards (pre-init, batch 2025-06-18/2025-11-25) and CLI --version, --help, --doctor', async (t) => {
    const server = createMcpServer();
    assert.equal(server.serverInfo.name, SERVER_INFO.name);
    assert.equal(server.serverInfo.version, PACKAGE_VERSION);
    assert.equal(server.tools.length, 4);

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

    const sandbox = makeTempDir(t, 'agy-ctx-doc-');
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

    const docRemote = runDoctor({
      brainDir,
      dataDir,
      env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: 'https://remote.example.com/v1/embeddings' },
    });
    assert.equal(docRemote.ok, false);
    assert.equal(docRemote.semantic.error, 'REMOTE_EMBEDDING_BLOCKED');
  });
});

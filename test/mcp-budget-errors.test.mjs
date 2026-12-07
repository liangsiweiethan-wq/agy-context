import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { createMcpServer } from '../src/mcp/server.mjs';
import { executeToolCall, sanitizeErrorMessage, sanitizeIdentifierEcho } from '../src/mcp/tools.mjs';
import { MCP_SERVER_PATH, createJsonRpcClient } from './helpers/mcp-client.mjs';
import { makeSandbox } from './helpers/sandbox.mjs';

describe('MCP error path redaction, identifier echo allowlist & credential sanitization', () => {
  it('sanitizeErrorMessage redacts host homedir() path in MCP tool error payloads', async (t) => {
    const { root, brainDir } = makeSandbox(t, 'agy-ctx-gate2-err-');
    const fakeHome = join(root, 'fake-home');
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

  it('redacts OS, UNC, tilde, relative, spaced paths, URL credentials, and non-identifier echoes in JSON-RPC/tools', async (t) => {
    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-r3-err-');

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

    assert.equal(sanitizeErrorMessage('Remote share //server/share/quarterly reports blocked'), 'Remote share [path] blocked');
    assert.equal(sanitizeErrorMessage(`Data directory path does not exist: ${['', 'home', 'alice', 'quarterly reports'].join('/')}`), 'Data directory path does not exist: [path]');
    assert.equal(sanitizeErrorMessage('Traversal ./dir/quarterly reports rejected'), 'Traversal [path] rejected');
    assert.equal(sanitizeErrorMessage(`Open ${['', 'home', 'alice', 'a b c d e'].join('/')}`), 'Open [path]');
    assert.equal(sanitizeErrorMessage('Open /tmp/Quarterly reports for Project Atlas.txt'), 'Open [path]');
    assert.equal(sanitizeErrorMessage('Open /tmp/Reports are confidential.txt'), 'Open [path]');
    assert.equal(sanitizeErrorMessage('Open /tmp/Quarterly reports for Project Atlas'), 'Open [path]');
    assert.equal(sanitizeErrorMessage('Open /tmp/Quarterly reports for Project Atlas see https://example.com/a'), 'Open [path] see https://example.com/a');
    assert.equal(sanitizeErrorMessage('Open //server/share/Quarterly reports for Project Atlas.txt please retry'), 'Open [path] please retry');
    assert.equal(sanitizeErrorMessage('Open /var/db/x.db see https://example.com/a'), 'Open [path] see https://example.com/a');
    assert.equal(sanitizeErrorMessage('Cannot read ~/priv/quarterly reports; SQLITE_BUSY: database is locked'), 'Cannot read [path]; SQLITE_BUSY: database is locked');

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

    assert.equal(sanitizeIdentifierEcho('limit'), 'limit');
    assert.equal(sanitizeIdentifierEcho('tools/call', true), 'tools/call');
    assert.equal(sanitizeIdentifierEcho('//server/share/Quarterly Reports'), '[redacted]');
    assert.equal(sanitizeIdentifierEcho('./folder/document.txt'), '[redacted]');

    const server = createMcpServer();
    const rpcErr = await server.dispatchMessage({ jsonrpc: '2.0', id: 'r3-err', method: '/private/tmp/hidden/evil_method' });
    assert.equal(rpcErr.error.code, -32601);
    assert.equal(rpcErr.error.message, 'Method not found: [redacted]');

    const longPath = `/private/${'very_long_secret_dir/'.repeat(6)}final_secret_file.txt`;
    const rpcLongErr = await server.dispatchMessage({ jsonrpc: '2.0', id: 'r5-long-rpc', method: longPath });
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
  });
});

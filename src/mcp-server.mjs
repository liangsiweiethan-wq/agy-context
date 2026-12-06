#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { executeToolCall, TOOL_DEFINITIONS } from './tools.mjs';

export const SERVER_INFO = Object.freeze({
  name: 'agy-transcript-search',
  version: '1.0.1',
});

const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const MAX_LINE_BYTES = 16 * 1024 * 1024;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidJsonRpcId(id) {
  return (
    typeof id === 'string' ||
    (typeof id === 'number' && Number.isInteger(id))
  );
}

function truncateLabel(value, maxLen = 64) {
  const str = String(value ?? '');
  if (str.length <= maxLen) return str;
  return `${str.slice(0, maxLen - 3)}...`;
}

function makeErrorResponse(id, code, message, data) {
  const error = data === undefined ? { code, message } : { code, message, data };
  return {
    jsonrpc: '2.0',
    id,
    error,
  };
}

function normalizeToolResult(res) {
  if (res && typeof res === 'object' && Array.isArray(res.content)) {
    return {
      content: res.content,
      isError: Boolean(res.isError),
    };
  }
  const text = typeof res === 'string' ? res : JSON.stringify(res ?? { ok: true });
  return {
    content: [{ type: 'text', text }],
    isError: false,
  };
}

export function createMcpServer(opts = {}) {
  const serverInfo = isPlainObject(opts.serverInfo)
    ? {
        name: typeof opts.serverInfo.name === 'string' && opts.serverInfo.name ? opts.serverInfo.name : SERVER_INFO.name,
        version:
          typeof opts.serverInfo.version === 'string' && opts.serverInfo.version
            ? opts.serverInfo.version
            : SERVER_INFO.version,
      }
    : { ...SERVER_INFO };

  const tools = Array.isArray(opts.tools) ? opts.tools : TOOL_DEFINITIONS;
  const toolMap = new Map();
  for (const tool of tools) {
    if (tool && typeof tool.name === 'string' && tool.name) {
      toolMap.set(tool.name, tool);
    }
  }

  let hasInitialize = false;
  let initialized = false;
  let negotiatedProtocolVersion = null;

  async function handleToolCall(name, rawArgs = {}, callOpts = {}) {
    const mergedOpts = { ...opts, ...callOpts };
    try {
      const result = await executeToolCall(name, rawArgs, mergedOpts);
      return normalizeToolResult(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: message }) }],
        isError: true,
      };
    }
  }

  async function dispatchSingleMessage(msg) {
    if (!isPlainObject(msg)) {
      return makeErrorResponse(null, -32600, 'Invalid Request');
    }

    const hasId = Object.hasOwn(msg, 'id') && msg.id !== undefined;
    const rawId = hasId ? msg.id : null;
    if (hasId && !isValidJsonRpcId(rawId)) {
      return makeErrorResponse(null, -32600, 'Invalid Request: invalid id');
    }

    if (msg.jsonrpc !== '2.0') {
      return makeErrorResponse(rawId, -32600, 'Invalid Request: jsonrpc must be "2.0"');
    }

    const method = typeof msg.method === 'string' ? msg.method : '';
    if (!method) {
      return makeErrorResponse(rawId, -32600, 'Invalid Request: missing method');
    }

    // JSON-RPC 2.0 notifications have no id and MUST NOT produce a response.
    if (!hasId) {
      if (method === 'notifications/initialized') {
        if (hasInitialize) {
          initialized = true;
        }
      } else if (method === 'notifications/cancelled') {
        // Safe no-op for synchronous/fast local tool calls.
      }
      return null;
    }

    if (method === 'initialize') {
      const requested =
        typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion.trim() : '';
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
        ? requested
        : DEFAULT_PROTOCOL_VERSION;
      hasInitialize = true;
      initialized = true;
      negotiatedProtocolVersion = protocolVersion;
      return {
        jsonrpc: '2.0',
        id: rawId,
        result: {
          protocolVersion,
          capabilities: {
            tools: {},
          },
          serverInfo,
        },
      };
    }

    if (method === 'ping') {
      return {
        jsonrpc: '2.0',
        id: rawId,
        result: {},
      };
    }

    if (method === 'tools/list') {
      if (!hasInitialize || !initialized) {
        return makeErrorResponse(rawId, -32002, 'Server not initialized');
      }
      return {
        jsonrpc: '2.0',
        id: rawId,
        result: {
          tools,
        },
      };
    }

    if (method === 'tools/call') {
      if (!hasInitialize || !initialized) {
        return makeErrorResponse(rawId, -32002, 'Server not initialized');
      }
      if (!isPlainObject(msg.params)) {
        return makeErrorResponse(rawId, -32602, 'Invalid params: params must be an object');
      }
      const toolName = typeof msg.params.name === 'string' ? msg.params.name : '';
      const safeToolLabel = truncateLabel(toolName, 64);
      if (!toolName || !toolMap.has(toolName)) {
        return makeErrorResponse(rawId, -32602, `Unknown tool: ${safeToolLabel}`);
      }

      const rawArgs = msg.params.arguments;
      let parsedArgs;
      if (rawArgs === undefined || rawArgs === null) {
        parsedArgs = {};
      } else if (isPlainObject(rawArgs)) {
        parsedArgs = rawArgs;
      } else if (typeof rawArgs === 'string' && rawArgs.trim().startsWith('{')) {
        try {
          const decoded = JSON.parse(rawArgs);
          if (!isPlainObject(decoded)) {
            return makeErrorResponse(
              rawId,
              -32602,
              `Invalid params: arguments for "${safeToolLabel}" must be a JSON object`,
            );
          }
          parsedArgs = decoded;
        } catch {
          return makeErrorResponse(
            rawId,
            -32602,
            `Invalid params: malformed JSON arguments for "${safeToolLabel}"`,
          );
        }
      } else {
        return makeErrorResponse(
          rawId,
          -32602,
          `Invalid params: arguments for "${safeToolLabel}" must be an object`,
        );
      }

      const toolResult = await handleToolCall(toolName, parsedArgs);
      return {
        jsonrpc: '2.0',
        id: rawId,
        result: toolResult,
      };
    }

    return makeErrorResponse(rawId, -32601, `Method not found: ${truncateLabel(method, 64)}`);
  }

  async function dispatchMessage(rawMessage) {
    let parsed = rawMessage;
    if (typeof rawMessage === 'string') {
      try {
        parsed = JSON.parse(rawMessage);
      } catch {
        return makeErrorResponse(null, -32700, 'Parse error');
      }
    }

    if (Array.isArray(parsed)) {
      if (!hasInitialize) {
        return makeErrorResponse(
          null,
          -32600,
          'Invalid Request: batch requests are not allowed before initialize',
        );
      }
      if (negotiatedProtocolVersion && negotiatedProtocolVersion >= '2025-06-18') {
        return makeErrorResponse(
          null,
          -32600,
          `Invalid Request: batch requests are not supported in protocol version ${negotiatedProtocolVersion}`,
        );
      }
      if (parsed.length === 0) {
        return makeErrorResponse(null, -32600, 'Invalid Request: empty batch');
      }
      const responses = (await Promise.all(parsed.map(item => dispatchSingleMessage(item)))).filter(
        item => item !== null,
      );
      return responses.length > 0 ? responses : null;
    }

    return dispatchSingleMessage(parsed);
  }

  return {
    serverInfo,
    tools,
    handleToolCall,
    dispatchMessage,
    get initialized() {
      return initialized;
    },
    get protocolVersion() {
      return negotiatedProtocolVersion;
    },
  };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const entryReal = realpathSync(resolve(process.argv[1]));
    const moduleReal = realpathSync(fileURLToPath(import.meta.url));
    return entryReal === moduleReal;
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
  }
}

function printHelp() {
  process.stdout.write(
    [
      `${SERVER_INFO.name} v${SERVER_INFO.version} — local read-only Antigravity transcript MCP server`,
      '',
      'Usage:',
      '  node src/mcp-server.mjs [--help] [--version]',
      '',
      'Transport:',
      '  Newline-delimited JSON-RPC 2.0 over stdio (stdin/stdout).',
      '',
      'Environment variables:',
      '  AGY_TRANSCRIPT_SEARCH_BRAIN_DIR   Override Antigravity brain directory',
      '  AGY_TRANSCRIPT_SEARCH_DATA_DIR    Override plugin cache data directory',
      '  ANTIGRAVITY_APP_DATA_DIR          Override Antigravity app data root',
      '',
    ].join('\n'),
  );
}

function startStdioServer() {
  const server = createMcpServer();
  let buffer = Buffer.alloc(0);
  let discardingOversized = false;
  let stdinEnded = false;
  let closing = false;
  let inFlight = 0;
  let dispatchChain = Promise.resolve();

  function writeJsonLine(payload) {
    if (closing || process.stdout.destroyed) return;
    process.stdout.write(`${JSON.stringify(payload)}\n`);
  }

  function maybeExitOnEof() {
    if (stdinEnded && inFlight === 0 && !closing) {
      closing = true;
      process.exitCode = 0;
    }
  }

  function processLine(lineText) {
    const trimmed = lineText.trim();
    if (!trimmed) return;
    inFlight += 1;
    dispatchChain = dispatchChain
      .then(() => server.dispatchMessage(trimmed))
      .then(response => {
        if (response !== null) {
          writeJsonLine(response);
        }
      })
      .catch(err => {
        const message = err instanceof Error ? err.message : String(err);
        writeJsonLine(makeErrorResponse(null, -32603, `Internal error: ${message}`));
      })
      .finally(() => {
        inFlight -= 1;
        maybeExitOnEof();
      });
  }

  function drainBuffer(flushTail = false) {
    while (buffer.length > 0) {
      if (discardingOversized) {
        const nlIdx = buffer.indexOf(0x0a);
        if (nlIdx === -1) {
          buffer = Buffer.alloc(0);
          return;
        }
        discardingOversized = false;
        buffer = buffer.subarray(nlIdx + 1);
        continue;
      }

      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) {
        if (buffer.length > MAX_LINE_BYTES) {
          writeJsonLine(makeErrorResponse(null, -32600, 'Invalid Request: line exceeds maximum size'));
          discardingOversized = true;
          buffer = Buffer.alloc(0);
          return;
        }
        if (flushTail) {
          const line = buffer.toString('utf8').replace(/\r$/, '');
          buffer = Buffer.alloc(0);
          processLine(line);
        }
        return;
      }

      if (nlIdx > MAX_LINE_BYTES) {
        writeJsonLine(makeErrorResponse(null, -32600, 'Invalid Request: line exceeds maximum size'));
        buffer = buffer.subarray(nlIdx + 1);
        continue;
      }

      const line = buffer.subarray(0, nlIdx).toString('utf8').replace(/\r$/, '');
      buffer = buffer.subarray(nlIdx + 1);
      processLine(line);
    }
  }

  const onSignal = () => {
    if (closing) return;
    closing = true;
    process.stdin.pause();
    if (inFlight === 0) {
      process.exit(0);
    } else {
      const checkExit = setInterval(() => {
        if (inFlight === 0) {
          clearInterval(checkExit);
          process.exit(0);
        }
      }, 10);
      checkExit.unref?.();
    }
  };

  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  process.stdout.on('error', err => {
    if (err && err.code === 'EPIPE') {
      closing = true;
      process.stdin.pause();
      process.exitCode = 0;
    }
  });

  process.stdin.on('data', chunk => {
    const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    if (chunkBuf.length === 0) return;
    buffer = buffer.length === 0 ? chunkBuf : Buffer.concat([buffer, chunkBuf]);
    drainBuffer(false);
  });

  process.stdin.on('end', () => {
    stdinEnded = true;
    drainBuffer(true);
    maybeExitOnEof();
  });

  process.stdin.on('error', () => {
    stdinEnded = true;
    maybeExitOnEof();
  });

  process.stdin.resume();
}

if (isMainModule()) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printHelp();
    process.exit(0);
  }
  if (args.includes('--version') || args.includes('-v')) {
    process.stdout.write(`${SERVER_INFO.version}\n`);
    process.exit(0);
  }
  if (args.length > 0) {
    process.stderr.write(`Unknown argument(s): ${args.join(' ')}\n`);
    process.exit(1);
  }
  startStdioServer();
}

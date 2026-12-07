import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const MCP_SERVER_PATH = join(REPO_ROOT, 'src', 'mcp', 'server.mjs');

export function createJsonRpcClient(child) {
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

import http from 'node:http';

export function trackAndCloseServer(t, server) {
  const sockets = new Set();
  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });
  t.after(() => {
    for (const s of sockets) s.destroy();
    server.closeAllConnections?.();
    server.closeIdleConnections?.();
    return new Promise((resolve) => server.close(() => resolve()));
  });
}

export function textToVec(text) {
  const lower = String(text || '').toLowerCase();
  return [
    lower.includes('database') || lower.includes('sqlite') || lower.includes('schema') ? 1 : 0,
    lower.includes('network') || lower.includes('retry') || lower.includes('socket') ? 1 : 0,
    lower.includes('ui') || lower.includes('theme') || lower.includes('color') ? 1 : 0,
  ];
}

export async function startMockEmbeddingServer(t, mode = 'openai') {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      body += chunk;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      requests.push({ url: req.url, headers: req.headers, body: parsed });

      res.writeHead(200, { 'content-type': 'application/json' });
      if (mode === 'ollama') {
        const input = Array.isArray(parsed.input) ? parsed.input : [parsed.prompt || parsed.input || ''];
        if (req.url?.includes('/api/embed')) {
          res.end(JSON.stringify({ embeddings: input.map(textToVec) }));
        } else {
          res.end(JSON.stringify({ embedding: textToVec(input[0]) }));
        }
      } else {
        const inputs = Array.isArray(parsed.input) ? parsed.input : [String(parsed.input || '')];
        res.end(
          JSON.stringify({
            data: inputs.map((txt, index) => ({ index, embedding: textToVec(txt) })),
          }),
        );
      }
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  trackAndCloseServer(t, server);
  const addr = server.address();
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
  };
}

export async function startConstVecServer(t, vec) {
  const s = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: inputs.map((_, index) => ({ index, embedding: vec })) }));
    });
  });
  await new Promise((resolve) => s.listen(0, '127.0.0.1', resolve));
  trackAndCloseServer(t, s);
  return `http://127.0.0.1:${s.address().port}/v1/embeddings`;
}

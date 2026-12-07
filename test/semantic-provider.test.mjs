import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { describe, it } from 'node:test';

import { embedTexts, resolvePinnedTargets, resolveSemanticConfig } from '../src/semantic/provider.mjs';
import { startMockEmbeddingServer, trackAndCloseServer } from './helpers/semantic-mock.mjs';

describe('semantic loopback SSRF guard & transport contracts', () => {
  it('disables semantic by default and enforces loopback SSRF guard unless opted in', () => {
    const disabled = resolveSemanticConfig({ env: {} });
    assert.equal(disabled.enabled, false);

    for (const remoteUrl of [
      'https://api.example.com/v1/embeddings',
      'http://10.0.0.5:8080/v1/embeddings',
      'http://192.168.1.10:11434/api/embeddings',
      'ftp://127.0.0.1/v1/embeddings',
    ]) {
      assert.throws(
        () => resolveSemanticConfig({ env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: remoteUrl } }),
        err => err && (err.code === 'REMOTE_EMBEDDING_BLOCKED' || err.code === 'INVALID_EMBEDDING_ENDPOINT'),
        `Expected rejection for ${remoteUrl}`,
      );
    }

    for (const localUrl of [
      'http://127.0.0.1:11434/api/embeddings',
      'http://localhost:8080/v1/embeddings',
      'http://[::1]:8080/v1/embeddings',
    ]) {
      const cfg = resolveSemanticConfig({
        env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: localUrl, AGY_CONTEXT_EMBEDDING_MODEL: 'bge-m3' },
      });
      assert.equal(cfg.enabled, true);
      assert.equal(cfg.model, 'bge-m3');
    }

    const remoteAllowed = resolveSemanticConfig({
      env: {
        AGY_CONTEXT_EMBEDDING_ENDPOINT: 'https://embed.example.com/v1/embeddings',
        AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING: '1',
      },
    });
    assert.equal(remoteAllowed.enabled, true);
  });

  it('blocks HTTP 302/307 redirects without connecting to redirect target', async (t) => {
    let destHits = 0;
    const destServer = http.createServer((_req, res) => {
      destHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }] }));
    });
    await new Promise(resolve => destServer.listen(0, '127.0.0.1', resolve));
    trackAndCloseServer(t, destServer);
    const destUrl = `http://127.0.0.1:${destServer.address().port}/v1/embeddings`;

    for (const statusCode of [302, 307]) {
      const redirector = http.createServer((_req, res) => {
        res.writeHead(statusCode, { location: destUrl });
        res.end();
      });
      await new Promise(resolve => redirector.listen(0, '127.0.0.1', resolve));
      const redirCfg = resolveSemanticConfig({
        env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${redirector.address().port}/v1/embeddings` },
      });
      await assert.rejects(
        () => embedTexts(['database'], redirCfg),
        err => err && err.code === 'EMBEDDING_REQUEST_FAILED',
      );
      redirector.closeAllConnections?.();
      redirector.closeIdleConnections?.();
      await new Promise(resolve => redirector.close(() => resolve()));
    }
    assert.equal(destHits, 0);
  });

  it('enforces Gate 2 REMOTE_HTTPS_REQUIRED, 2 MiB cap, and direct loopback Host pinning', async (t) => {
    assert.throws(
      () => resolveSemanticConfig({
        env: {
          AGY_CONTEXT_EMBEDDING_ENDPOINT: 'http://remote.example.com/v1/embeddings',
          AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING: '1',
        },
      }),
      err => err && err.code === 'REMOTE_HTTPS_REQUIRED',
    );

    const localMock = await startMockEmbeddingServer(t, 'openai');
    const localPort = new URL(localMock.baseUrl).port;
    const localhostCfg = resolveSemanticConfig({
      env: {
        AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://localhost:${localPort}/v1/embeddings`,
        AGY_CONTEXT_EMBEDDING_MODEL: 'mock-host-pin',
      },
    });
    const hostVecs = await embedTexts(['database schema'], localhostCfg);
    assert.equal(hostVecs.length, 1);
    assert.equal(localMock.requests[0].headers.host, `localhost:${localPort}`);

    const hugeServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }], padding: 'P'.repeat(2_200_000) }));
    });
    await new Promise(resolve => hugeServer.listen(0, '127.0.0.1', resolve));
    trackAndCloseServer(t, hugeServer);
    const hugeCfg = resolveSemanticConfig({
      env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${hugeServer.address().port}/v1/embeddings` },
    });
    await assert.rejects(
      () => embedTexts(['database'], hugeCfg),
      err => err && err.code === 'EMBEDDING_REQUEST_FAILED' && err.message.includes('2 MiB'),
    );
  });

  it('enforces transport error redaction, IPv6 pinning, mid-body stall, DNS timeout, and retry budget', async (t) => {
    const remoteIpv6 = await resolvePinnedTargets(new URL('https://[2001:db8::1]/v1/embeddings'), true);
    assert.deepEqual(remoteIpv6, [{ host: '2001:db8::1', family: 6 }]);

    const badBodyServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{ not valid json SECRET_BODY_TOKEN');
    });
    await new Promise((resolve) => badBodyServer.listen(0, '127.0.0.1', resolve));
    trackAndCloseServer(t, badBodyServer);
    const badBodyCfg = resolveSemanticConfig({
      env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${badBodyServer.address().port}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'bad-json-model' },
    });
    await assert.rejects(
      () => embedTexts(['q'], badBodyCfg),
      (err) => err?.code === 'EMBEDDING_REQUEST_FAILED' && !String(err?.message || '').includes('SECRET_BODY_TOKEN'),
    );

    await assert.rejects(
      () => embedTexts(['q'], { enabled: true, endpoint: 'http://127.0.0.1:1/v1/embeddings?route=fetch', model: 'fetch-model', timeout_ms: 2000, allow_remote: false }, Infinity, {
        fetchImpl: async () => ({ ok: true, text: async () => '{ bad json SECRET_FETCH_TOKEN' }),
      }),
      (err) => err?.code === 'EMBEDDING_REQUEST_FAILED' && !String(err?.message || '').includes('SECRET_FETCH_TOKEN'),
    );

    const stallServer = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"data":[{"index":0');
    });
    await new Promise(resolve => stallServer.listen(0, '127.0.0.1', resolve));
    trackAndCloseServer(t, stallServer);
    const stallCfg = resolveSemanticConfig({
      env: { AGY_CONTEXT_EMBEDDING_ENDPOINT: `http://127.0.0.1:${stallServer.address().port}/v1/embeddings`, AGY_CONTEXT_EMBEDDING_MODEL: 'mock-stall' },
    });
    await assert.rejects(
      () => embedTexts(['stall mid body'], stallCfg, Date.now() + 80),
      err => err && err.code === 'EMBEDDING_TIMEOUT',
    );

    const dnsStart = Date.now();
    await assert.rejects(
      () => embedTexts(
        ['dns-timeout'],
        { enabled: true, endpoint: 'http://localhost:11434/v1/embeddings', model: 'dns-model', timeout_ms: 500, allow_remote: false },
        Date.now() + 40,
        { lookupImpl: () => new Promise((resolve) => setTimeout(resolve, 5_000).unref()) },
      ),
      (err) => err?.code === 'EMBEDDING_TIMEOUT',
    );
    assert.ok(Date.now() - dnsStart < 400);

    const bhSockets = new Set();
    const blackhole = net.createServer((sock) => { bhSockets.add(sock); sock.on('close', () => bhSockets.delete(sock)); });
    await new Promise(resolve => blackhole.listen(0, '127.0.0.1', resolve));
    t.after(() => { for (const s of bhSockets) s.destroy(); blackhole.close(); });
    const bhPort = blackhole.address().port;
    const t0 = Date.now();
    await assert.rejects(
      () => embedTexts(
        ['retry-budget'],
        { enabled: true, endpoint: `http://localhost:${bhPort}/v1/embeddings`, model: 'm', timeout_ms: 5000, allow_remote: false },
        Date.now() + 60,
        { lookupImpl: async () => [{ address: '::1' }, { address: '127.0.0.1' }] },
      ),
      (err) => err?.code === 'EMBEDDING_TIMEOUT' || err?.code === 'EMBEDDING_REQUEST_FAILED',
    );
    assert.ok(Date.now() - t0 < 500);
  });
});

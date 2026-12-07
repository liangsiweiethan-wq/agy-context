import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DISPLAY_NAME,
  LOCAL_CONFIG_FILENAME,
  MAX_RESPONSE_BYTES,
  MCP_SERVER_NAME,
  PACKAGE_VERSION,
  PLUGIN_ID,
  SCHEMA_VERSION,
  VALID_SOURCES,
  isForeignPluginDataDir,
  readLocalConfigFile,
  resolveRuntimeConfig,
} from '../src/core/config.mjs';
import { collectCandidateBrainRoots, resolveBrainRoots, resolveDataDir } from '../src/core/paths.mjs';
import { runDoctor } from '../src/mcp/server.mjs';
import { resolveSemanticConfig } from '../src/semantic/provider.mjs';
import { makeSandbox, trySymlink } from './helpers/sandbox.mjs';

describe('config constants & cross-platform root collection contracts', () => {
  it('exposes unified v2 config constants, VALID_SOURCES, and fails explicitly if package.json is missing/invalid', async (t) => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(PLUGIN_ID, 'agy-context');
    assert.equal(DISPLAY_NAME, 'AGY Context');
    assert.equal(MCP_SERVER_NAME, 'ctx');
    assert.equal(SCHEMA_VERSION, '2');
    assert.equal(MAX_RESPONSE_BYTES, 4096);
    assert.equal(PACKAGE_VERSION, pkg.version);
    assert.deepEqual([...VALID_SOURCES].sort(), ['all', 'cli', 'desktop']);

    const cfg = resolveRuntimeConfig({
      env: {
        AGY_CONTEXT_CACHE_MAX_MB: '0',
        AGY_CONTEXT_NO_NOTIFY: '1',
      },
    });
    assert.equal(typeof cfg, 'object');

    const sandbox = makeSandbox(t, 'agy-ctx-pkgmeta-');
    const nestedSrcCore = join(sandbox.root, 'pkg-test', 'src', 'core');
    mkdirSync(nestedSrcCore, { recursive: true });
    const copiedConfig = join(nestedSrcCore, 'config.mjs');
    writeFileSync(copiedConfig, readFileSync(fileURLToPath(new URL('../src/core/config.mjs', import.meta.url)), 'utf8'), 'utf8');

    await assert.rejects(
      () => import(`${pathToFileURL(copiedConfig).href}?case=missing`),
      err => err && err.code === 'PACKAGE_METADATA_MISSING',
    );
    writeFileSync(join(sandbox.root, 'pkg-test', 'package.json'), '{not-json', 'utf8');
    await assert.rejects(
      () => import(`${pathToFileURL(copiedConfig).href}?case=invalid`),
      err => err && err.code === 'PACKAGE_METADATA_INVALID',
    );
  });

  it('collectCandidateBrainRoots preserves unshadowed custom/appData/USERPROFILE/home/default roots cross-platform', (t) => {
    const { root } = makeSandbox(t, 'agy-ctx-roots-');
    const optBrain = join(root, 'opt-brain');
    const envBrain = join(root, 'env-brain');
    const optApp = join(root, 'opt-app', 'Antigravity');
    const envApp = join(root, 'env-app', 'Antigravity-CLI');
    const optHome = join(root, 'opt-home');
    const envHome = join(root, 'env-home');
    const winHome = join(root, 'win-home');
    const rawCands = collectCandidateBrainRoots({
      brainDir: optBrain,
      appDataDir: optApp,
      home: optHome,
      env: { AGY_CONTEXT_BRAIN_DIR: envBrain, ANTIGRAVITY_APP_DATA_DIR: envApp, HOME: envHome, USERPROFILE: winHome },
    });
    const cands = rawCands.map(r => r.dir);
    assert.ok(cands.includes(optBrain));
    assert.ok(cands.includes(envBrain));
    assert.ok(cands.includes(join(optApp, 'brain')));
    assert.ok(cands.includes(join(envApp, 'brain')));
    assert.ok(cands.includes(join(optHome, '.gemini', 'antigravity', 'brain')));
    assert.ok(cands.includes(join(envHome, '.gemini', 'antigravity', 'brain')));
    assert.ok(cands.includes(join(winHome, '.gemini', 'antigravity', 'brain')));
    for (const defRoot of resolveBrainRoots({ env: {} })) assert.ok(cands.includes(defRoot.dir));
    if (process.platform !== 'win32') {
      assert.ok(cands.includes(join(dirname(optApp), 'antigravity', 'brain')));
      const lowCliEntry = rawCands.find(r => r.dir === join(dirname(envApp), 'antigravity-cli', 'brain'));
      assert.equal(lowCliEntry?.kind, 'cli');
    }
  });

  it('loads config.local.json with options > env > local precedence and never loads API keys from disk', (t) => {
    const { root, dataDir } = makeSandbox(t, 'agy-ctx-local-cfg-');
    const localPath = join(dataDir, LOCAL_CONFIG_FILENAME);
    writeFileSync(localPath, JSON.stringify({
      embeddingEndpoint: 'https://local.example.com/v1/embeddings',
      embeddingModel: 'local-embed-model',
      embeddingTimeoutMs: 7500,
      allowRemoteEmbedding: true,
      embeddingApiKey: 'should-never-load-camel',
      embedding_api_key: 'should-never-load-snake',
    }), 'utf8');

    const fromLocal = resolveRuntimeConfig({ dataDir, env: {} });
    assert.equal(fromLocal.embedding_endpoint, 'https://local.example.com/v1/embeddings');
    assert.equal(fromLocal.embedding_model, 'local-embed-model');
    assert.equal(fromLocal.embedding_timeout_ms, 7500);
    assert.equal(fromLocal.allow_remote_embedding, true);
    assert.equal(fromLocal.embedding_api_key, '');

    const semFromLocal = resolveSemanticConfig({ dataDir, env: {} });
    assert.equal(semFromLocal.enabled, true);
    assert.equal(semFromLocal.model, 'local-embed-model');
    assert.equal(semFromLocal.timeout_ms, 7500);
    assert.equal(semFromLocal.allow_remote, true);
    assert.equal(semFromLocal.api_key, null);

    const envOverridden = resolveRuntimeConfig({
      dataDir,
      env: {
        AGY_CONTEXT_EMBEDDING_ENDPOINT: 'http://127.0.0.1:11434/v1/embeddings',
        AGY_CONTEXT_EMBEDDING_MODEL: 'env-model',
        AGY_CONTEXT_EMBEDDING_TIMEOUT_MS: '5200',
        AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING: '0',
      },
    });
    assert.equal(envOverridden.embedding_endpoint, 'http://127.0.0.1:11434/v1/embeddings');
    assert.equal(envOverridden.embedding_model, 'env-model');
    assert.equal(envOverridden.embedding_timeout_ms, 5200);
    assert.equal(envOverridden.allow_remote_embedding, false);
    assert.equal(envOverridden.embedding_api_key, '');

    const optOverridden = resolveRuntimeConfig({
      dataDir,
      embeddingEndpoint: 'http://127.0.0.1:8080/v1/embeddings',
      embeddingModel: 'opt-model',
      embeddingTimeoutMs: 9100,
      allowRemoteEmbedding: true,
      embeddingApiKey: 'opt-key-only',
      env: {
        AGY_CONTEXT_EMBEDDING_ENDPOINT: 'http://127.0.0.1:11434/v1/embeddings',
        AGY_CONTEXT_EMBEDDING_MODEL: 'env-model',
        AGY_CONTEXT_EMBEDDING_TIMEOUT_MS: '5200',
        AGY_CONTEXT_ALLOW_REMOTE_EMBEDDING: '0',
      },
    });
    assert.equal(optOverridden.embedding_endpoint, 'http://127.0.0.1:8080/v1/embeddings');
    assert.equal(optOverridden.embedding_model, 'opt-model');
    assert.equal(optOverridden.embedding_timeout_ms, 9100);
    assert.equal(optOverridden.allow_remote_embedding, true);
    assert.equal(optOverridden.embedding_api_key, 'opt-key-only');

    const snakeDir = join(root, 'snake-data');
    mkdirSync(snakeDir, { recursive: true });
    writeFileSync(join(snakeDir, LOCAL_CONFIG_FILENAME), JSON.stringify({
      embedding_endpoint: 'http://127.0.0.1:3425/v1/embeddings',
      embedding_model: 'snake-model',
      embedding_timeout_ms: 6000,
      allow_remote_embedding: false,
    }), 'utf8');
    const fromSnake = resolveRuntimeConfig({ dataDir: snakeDir, env: {} });
    assert.equal(fromSnake.embedding_endpoint, 'http://127.0.0.1:3425/v1/embeddings');
    assert.equal(fromSnake.embedding_model, 'snake-model');
    assert.equal(fromSnake.embedding_timeout_ms, 6000);
    assert.equal(fromSnake.allow_remote_embedding, false);
  });

  it('rejects malformed, oversized, non-object, and symlinked config.local.json in readLocalConfigFile and runDoctor', (t) => {
    const { root, brainDir, dataDir } = makeSandbox(t, 'agy-ctx-bad-local-');
    const badPath = join(dataDir, LOCAL_CONFIG_FILENAME);

    writeFileSync(badPath, '{bad-json', 'utf8');
    const badRes = readLocalConfigFile({ dataDir, env: {} });
    assert.equal(badRes.present, true);
    assert.equal(badRes.ok, false);
    assert.equal(badRes.error, 'LOCAL_CONFIG_INVALID_JSON');
    const docBad = runDoctor({ brainDir, dataDir, env: {} });
    assert.equal(docBad.ok, false);
    assert.equal(docBad.local_config.present, true);
    assert.equal(docBad.local_config.ok, false);
    assert.equal(docBad.local_config.error, 'LOCAL_CONFIG_INVALID_JSON');

    writeFileSync(badPath, '["array-not-object"]', 'utf8');
    assert.equal(readLocalConfigFile({ dataDir, env: {} }).error, 'LOCAL_CONFIG_INVALID_ROOT');

    writeFileSync(badPath, JSON.stringify({ padding: 'x'.repeat(9000) }), 'utf8');
    assert.equal(readLocalConfigFile({ dataDir, env: {} }).error, 'LOCAL_CONFIG_TOO_LARGE');

    const symDataDir = join(root, 'sym-local-data');
    mkdirSync(symDataDir, { recursive: true });
    const outsideTarget = join(root, 'outside-local.json');
    writeFileSync(outsideTarget, JSON.stringify({ embeddingEndpoint: 'http://127.0.0.1:11434/v1/embeddings' }), 'utf8');
    const symConfig = join(symDataDir, LOCAL_CONFIG_FILENAME);
    if (trySymlink(outsideTarget, symConfig, 'file')) {
      const symRes = readLocalConfigFile({ dataDir: symDataDir, env: {} });
      assert.equal(symRes.present, true);
      assert.equal(symRes.ok, false);
      assert.equal(symRes.error, 'SYMLINK_NOT_ALLOWED');
      assert.equal(resolveRuntimeConfig({ dataDir: symDataDir, env: {} }).embedding_endpoint, '');
      const docSym = runDoctor({ brainDir, dataDir: symDataDir, env: {} });
      assert.equal(docSym.ok, false);
      assert.equal(docSym.local_config.error, 'SYMLINK_NOT_ALLOWED');
    }
  });

  it('keeps { env: {} } isolated from host config and ignores foreign PLUGIN_DATA directories', (t) => {
    const { root } = makeSandbox(t, 'agy-ctx-foreign-pdata-');
    const isolated = resolveSemanticConfig({ env: {} });
    assert.equal(isolated.enabled, false);
    assert.equal(isolated.endpoint, null);

    const posixForeign = join(root, 'plugin_data', 'agy-powertools');
    const posixTrailingForeign = `${join(root, 'plugin_data', 'agy-fast')}/`;
    const winSamePlugin = ['C:', 'Users', 'u', '.gemini', 'antigravity', 'plugin_data', 'agy-context'].join('\\');
    const winForeignPlugin = ['C:', 'Users', 'u', '.gemini', 'antigravity', 'plugin_data', 'agy-fast'].join('\\');
    const samePlugin = join(root, 'plugin_data', PLUGIN_ID);
    const customNonPluginData = join(root, 'custom-data');

    assert.equal(isForeignPluginDataDir(posixForeign), true);
    assert.equal(isForeignPluginDataDir(posixTrailingForeign), true);
    assert.equal(isForeignPluginDataDir(winForeignPlugin), true);
    assert.equal(isForeignPluginDataDir(winSamePlugin), false);
    assert.equal(isForeignPluginDataDir(samePlugin), false);
    assert.equal(isForeignPluginDataDir(customNonPluginData), false);
    assert.equal(isForeignPluginDataDir(''), false);
    assert.equal(isForeignPluginDataDir(null), false);

    mkdirSync(posixForeign, { recursive: true });
    writeFileSync(join(posixForeign, LOCAL_CONFIG_FILENAME), JSON.stringify({
      embeddingEndpoint: 'http://127.0.0.1:9999/v1/embeddings',
    }), 'utf8');
    mkdirSync(samePlugin, { recursive: true });
    writeFileSync(join(samePlugin, LOCAL_CONFIG_FILENAME), JSON.stringify({
      embeddingEndpoint: 'http://127.0.0.1:3425/v1/embeddings',
      embeddingModel: 'same-plugin-model',
    }), 'utf8');
    mkdirSync(customNonPluginData, { recursive: true });

    const customHome = join(root, 'home');
    const expectedDefaultData = join(customHome, '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID);
    mkdirSync(expectedDefaultData, { recursive: true });
    writeFileSync(join(expectedDefaultData, LOCAL_CONFIG_FILENAME), JSON.stringify({
      embeddingEndpoint: 'http://127.0.0.1:4444/v1/embeddings',
      embeddingModel: 'home-default-model',
    }), 'utf8');

    assert.equal(resolveDataDir({ home: customHome, env: { PLUGIN_DATA: posixForeign } }), expectedDefaultData);
    assert.equal(resolveDataDir({ home: customHome, env: { PLUGIN_DATA: posixTrailingForeign } }), expectedDefaultData);
    assert.equal(resolveDataDir({ home: customHome, env: { PLUGIN_DATA: samePlugin } }), samePlugin);
    assert.equal(resolveDataDir({ home: customHome, env: { PLUGIN_DATA: customNonPluginData } }), customNonPluginData);

    const cfgForeign = resolveRuntimeConfig({ env: { HOME: customHome, PLUGIN_DATA: posixForeign } });
    assert.equal(cfgForeign.data_dir, null);
    assert.equal(cfgForeign.embedding_endpoint, 'http://127.0.0.1:4444/v1/embeddings');
    assert.equal(cfgForeign.embedding_model, 'home-default-model');

    const cfgSame = resolveRuntimeConfig({ env: { HOME: customHome, PLUGIN_DATA: samePlugin } });
    assert.equal(cfgSame.data_dir, samePlugin);
    assert.equal(cfgSame.embedding_endpoint, 'http://127.0.0.1:3425/v1/embeddings');
    assert.equal(cfgSame.embedding_model, 'same-plugin-model');
  });
});

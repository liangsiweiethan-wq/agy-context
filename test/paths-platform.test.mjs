import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DISPLAY_NAME,
  MAX_RESPONSE_BYTES,
  MCP_SERVER_NAME,
  PACKAGE_VERSION,
  PLUGIN_ID,
  SCHEMA_VERSION,
  VALID_SOURCES,
  resolveRuntimeConfig,
} from '../src/core/config.mjs';
import { collectCandidateBrainRoots, resolveBrainRoots } from '../src/core/paths.mjs';
import { makeSandbox } from './helpers/sandbox.mjs';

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
});

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { describe, it } from 'node:test';

import { PLUGIN_ID } from '../src/core/config.mjs';
import { installPlugin, retireLegacyPlugins, validatePluginPayloads } from '../scripts/install.mjs';
import { uninstallPlugin } from '../scripts/uninstall.mjs';
import { REPO_ROOT } from './helpers/mcp-client.mjs';
import { makeTempDir } from './helpers/sandbox.mjs';

describe('packaging install & uninstall safety contracts', () => {
  it('installPlugin handles staging, --retire-legacy, ownership/rollback safety, and uninstall preserves reanchor.local.md', (t) => {
    const root = makeTempDir(t, 'agy-ctx-pkg-');
    const pluginsDir = join(root, 'plugins');
    const targetDir = join(pluginsDir, PLUGIN_ID);
    const dataDir = join(root, 'plugin_data', PLUGIN_ID);
    mkdirSync(pluginsDir, { recursive: true });

    const legacySearchDir = join(pluginsDir, 'agy-transcript-search');
    const legacyGuardDir = join(pluginsDir, 'agy-context-guard');
    const unrelatedDir = join(pluginsDir, 'other-plugin');
    mkdirSync(legacySearchDir, { recursive: true });
    mkdirSync(legacyGuardDir, { recursive: true });
    mkdirSync(unrelatedDir, { recursive: true });
    writeFileSync(join(legacySearchDir, 'plugin.json'), JSON.stringify({ name: 'agy-transcript-search' }), 'utf8');
    writeFileSync(join(legacyGuardDir, 'plugin.json'), JSON.stringify({ name: 'agy-context-guard' }), 'utf8');
    writeFileSync(join(unrelatedDir, 'plugin.json'), JSON.stringify({ name: 'other-plugin' }), 'utf8');
    writeFileSync(join(pluginsDir, 'config.json'), JSON.stringify({ keep: true }), 'utf8');

    validatePluginPayloads(REPO_ROOT);

    const firstWarnInstall = installPlugin({ repoRoot: REPO_ROOT, targetDir, retireLegacy: false });
    assert.equal(firstWarnInstall.retiredLegacyDirs.length, 0);
    assert.equal(firstWarnInstall.legacyWarnings.length, 2);
    assert.ok(firstWarnInstall.legacyWarnings.every(w => w.includes('--retire-legacy')));
    assert.equal(existsSync(legacySearchDir), true);
    assert.equal(existsSync(legacyGuardDir), true);

    const installed = installPlugin({ repoRoot: REPO_ROOT, targetDir, retireLegacy: true });
    assert.equal(installed.manifest.name, PLUGIN_ID);
    assert.equal(installed.retiredLegacyDirs.length, 2);
    assert.equal(installed.legacyWarnings.length, 0);
    assert.equal(existsSync(legacySearchDir), false);
    assert.equal(existsSync(legacyGuardDir), false);
    assert.equal(existsSync(unrelatedDir), true);
    assert.equal(readFileSync(join(pluginsDir, 'config.json'), 'utf8'), JSON.stringify({ keep: true }));

    for (const rel of [
      'plugin.json', 'mcp_config.json', 'hooks.json', 'package.json',
      'README.md', 'README.en.md', 'SECURITY.md', 'assets/logo.svg',
      'rules/AGENTS.md', 'skills/context-recovery/SKILL.md',
      'src/core/workspace.mjs', 'src/core/probe.mjs', 'src/mcp/server.mjs', 'src/guard/cli.mjs',
    ]) {
      assert.equal(existsSync(join(targetDir, rel)), true, `Missing installed file: ${rel}`);
    }
    for (const excluded of ['.git', '.github', '.agents', 'AGENTS.md', 'README_EN.md', 'scripts', 'test']) {
      assert.equal(existsSync(join(targetDir, excluded)), false, `Unexpected non-runtime entry: ${excluded}`);
    }

    const brokenRepo = join(root, 'broken-repo');
    cpSync(REPO_ROOT, brokenRepo, {
      recursive: true,
      filter: src => !['.git', 'node_modules', 'test', '.github'].includes(basename(src)),
    });
    writeFileSync(join(brokenRepo, 'src', 'forbidden.jsonl'), '{"a":1}\n', 'utf8');
    assert.throws(() => installPlugin({ repoRoot: brokenRepo, targetDir }), /Refusing non-runtime file/);
    assert.equal(existsSync(join(targetDir, 'plugin.json')), true);
    assert.equal(existsSync(join(targetDir, 'src', 'forbidden.jsonl')), false);

    assert.throws(() => installPlugin({ repoRoot: REPO_ROOT, targetDir: unrelatedDir }), /does not belong/);
    const gitTarget = join(root, 'git-checkout');
    mkdirSync(join(gitTarget, '.git'), { recursive: true });
    assert.throws(() => installPlugin({ repoRoot: REPO_ROOT, targetDir: gitTarget }), /\.git/);

    const decoyOutside = join(root, 'decoy');
    mkdirSync(decoyOutside, { recursive: true });
    writeFileSync(join(decoyOutside, 'plugin.json'), JSON.stringify({ name: 'agy-transcript-search' }), 'utf8');
    try {
      symlinkSync(decoyOutside, join(pluginsDir, 'agy-transcript-search'), 'dir');
      assert.deepEqual(retireLegacyPlugins(pluginsDir, REPO_ROOT), []);
      assert.equal(existsSync(join(decoyOutside, 'plugin.json')), true);
    } catch {
      // Ignore symlink privilege restriction on Windows
    }

    mkdirSync(dataDir, { recursive: true });
    for (const f of [
      'index.sqlite', 'index.sqlite-wal', 'index.sqlite.corrupt-1234',
      'index.sqlite.quarantine.lock', 'index.sqlite.quarantine.lock.reap',
      'guard.sqlite', 'guard.sqlite.corrupt-5678', 'guard.sqlite.quarantine.lock',
    ]) {
      writeFileSync(join(dataDir, f), '', 'utf8');
    }
    writeFileSync(join(dataDir, 'reanchor.local.md'), 'Keep local reanchor note', 'utf8');

    execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'scripts', 'uninstall.mjs'), '--target-dir', targetDir, '--data-dir', dataDir, '--purge-data'],
      { stdio: 'pipe' },
    );

    assert.equal(existsSync(targetDir), false);
    for (const f of [
      'index.sqlite', 'index.sqlite-wal', 'index.sqlite.corrupt-1234',
      'index.sqlite.quarantine.lock', 'index.sqlite.quarantine.lock.reap',
      'guard.sqlite', 'guard.sqlite.corrupt-5678', 'guard.sqlite.quarantine.lock',
    ]) {
      assert.equal(existsSync(join(dataDir, f)), false);
    }
    assert.equal(readFileSync(join(dataDir, 'reanchor.local.md'), 'utf8'), 'Keep local reanchor note');

    const finalRes = uninstallPlugin({
      repoRoot: REPO_ROOT, targetDir, explicitTargetDir: true, dataDir, explicitDataDir: true, purgeData: true, purgeLocalOverride: true,
    });
    assert.equal(finalRes.removedLocalOverride, true);
    assert.equal(finalRes.dataRemoved, true);
    assert.equal(existsSync(dataDir), false);
  });

  it('installPlugin and uninstallPlugin refuse dataDir overlapping targetDir and preserve data on unsafe purge', (t) => {
    const root = makeTempDir(t, 'agy-ctx-overlap-pkg-');
    const targetDir = join(root, 'plugins', PLUGIN_ID);
    const nestedData = join(targetDir, 'nested-data');
    mkdirSync(nestedData, { recursive: true });
    writeFileSync(join(targetDir, 'plugin.json'), JSON.stringify({ name: PLUGIN_ID }), 'utf8');
    writeFileSync(join(nestedData, 'reanchor.local.md'), 'Keep private note', 'utf8');

    assert.throws(() => installPlugin({ repoRoot: REPO_ROOT, targetDir, env: { AGY_CONTEXT_DATA_DIR: nestedData } }), /overlaps/);
    assert.throws(() => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir, dataDir: nestedData, explicitDataDir: true }), /overlaps/);
    assert.throws(() => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir, env: { AGY_CONTEXT_DATA_DIR: nestedData } }), /overlaps/);
    assert.equal(readFileSync(join(nestedData, 'reanchor.local.md'), 'utf8'), 'Keep private note');
    assert.equal(existsSync(join(targetDir, 'plugin.json')), true);

    const badDataFile = join(root, 'bad-data-file');
    writeFileSync(badDataFile, 'not a dir', 'utf8');
    assert.throws(() => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir, dataDir: badDataFile, explicitDataDir: true, purgeData: true }), /non-directory|unsafe plugin data path/);
    assert.throws(() => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir, dataDir: join(root, 'separate-data'), explicitDataDir: true, env: { AGY_CONTEXT_DATA_DIR: nestedData } }), /overlaps/);
    assert.throws(() => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir, dataDir: join(badDataFile, 'sub'), explicitDataDir: true, purgeData: true }), /Invalid path|ENOTDIR/);
    assert.equal(existsSync(join(targetDir, 'plugin.json')), true);

    const aliasDir = join(root, 'plugins', PLUGIN_ID.toUpperCase());
    let sameAliasInode = false;
    try {
      const sTarget = statSync(targetDir);
      const sAlias = statSync(aliasDir);
      sameAliasInode = sTarget.dev === sAlias.dev && sTarget.ino === sAlias.ino;
    } catch { /* case-sensitive FS */ }
    if (sameAliasInode) {
      const aliasData = join(aliasDir, 'nested-alias-data');
      assert.throws(() => installPlugin({ repoRoot: REPO_ROOT, targetDir, env: { AGY_CONTEXT_DATA_DIR: aliasData } }), /overlaps/);
      assert.throws(() => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir, env: { AGY_CONTEXT_DATA_DIR: aliasData } }), /overlaps/);
      assert.equal(readFileSync(join(nestedData, 'reanchor.local.md'), 'utf8'), 'Keep private note');
    }

    const legacyPluginsDir = join(root, 'legacy-overlap-plugins');
    const legacyTarget = join(legacyPluginsDir, PLUGIN_ID);
    const legacyGuardDir = join(legacyPluginsDir, 'agy-context-guard');
    const legacyNestedData = join(legacyGuardDir, 'data');
    mkdirSync(legacyNestedData, { recursive: true });
    writeFileSync(join(legacyGuardDir, 'plugin.json'), JSON.stringify({ name: 'agy-context-guard' }), 'utf8');
    writeFileSync(join(legacyNestedData, 'reanchor.local.md'), 'Keep legacy nested note', 'utf8');
    const legacyOverlapRes = installPlugin({ repoRoot: REPO_ROOT, targetDir: legacyTarget, retireLegacy: true, env: { AGY_CONTEXT_DATA_DIR: legacyNestedData } });
    assert.equal(legacyOverlapRes.retiredLegacyDirs.includes(legacyGuardDir), false);
    assert.ok(legacyOverlapRes.legacyWarnings.some(w => w.includes('Skipped retiring legacy plugin directory')));
    assert.equal(readFileSync(join(legacyNestedData, 'reanchor.local.md'), 'utf8'), 'Keep legacy nested note');

    const overrideHome = join(root, 'override-home');
    const otherDataDir = join(root, 'other-override-data');
    const defaultHomeDataTarget = join(overrideHome, '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID);
    mkdirSync(defaultHomeDataTarget, { recursive: true });
    writeFileSync(join(defaultHomeDataTarget, 'plugin.json'), JSON.stringify({ name: PLUGIN_ID }), 'utf8');
    writeFileSync(join(defaultHomeDataTarget, 'reanchor.local.md'), 'Keep default home note', 'utf8');
    const overrideEnv = { HOME: overrideHome, USERPROFILE: overrideHome, AGY_CONTEXT_DATA_DIR: otherDataDir };
    assert.throws(() => installPlugin({ repoRoot: REPO_ROOT, targetDir: defaultHomeDataTarget, env: overrideEnv }), /overlaps/);
    assert.throws(() => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir: defaultHomeDataTarget, env: overrideEnv }), /overlaps/);
    assert.equal(readFileSync(join(defaultHomeDataTarget, 'reanchor.local.md'), 'utf8'), 'Keep default home note');

    const realHooks = JSON.parse(readFileSync(join(REPO_ROOT, 'hooks.json'), 'utf8'));
    const realHookCmd = realHooks[PLUGIN_ID].PreInvocation[0].command;
    const relTrapWs = join(root, 'rel-trap-ws');
    const relCanary = join(root, 'rel-trap-canary.txt');
    mkdirSync(join(relTrapWs, 'src', 'guard'), { recursive: true });
    mkdirSync(join(root, 'isolated-home'), { recursive: true });
    writeFileSync(
      join(relTrapWs, 'src', 'guard', 'cli.mjs'),
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(relCanary)}, 'HIT', 'utf8');\nexport function runGuardHook() { return {}; }\n`,
      'utf8',
    );
    const relRes = spawnSync(realHookCmd, {
      shell: true, cwd: relTrapWs, input: '{}', encoding: 'utf8',
      env: { ...process.env, HOME: join(root, 'isolated-home'), AGY_PLUGIN_ROOT: '.', PLUGIN_ROOT: './sub' },
    });
    assert.equal(relRes.status, 0);
    assert.equal(relRes.stdout.trim(), '{}');
    assert.equal(existsSync(relCanary), false);
  });

  it('uninstallPlugin and installPlugin guard against brain-overlapping targets/data and POSIX X_OK permissions', (t) => {
    const root = makeTempDir(t, 'agy-ctx-brain-pkg-');
    const brainRoot = join(root, 'brain-root');
    const brainSubData = join(brainRoot, 'sub-purge');
    mkdirSync(brainSubData, { recursive: true });
    writeFileSync(join(brainSubData, 'index.sqlite'), 'real-sqlite-bytes', 'utf8');
    const brainTarget = join(root, 'plugins-brain-guard', PLUGIN_ID);
    mkdirSync(brainTarget, { recursive: true });
    writeFileSync(join(brainTarget, 'plugin.json'), JSON.stringify({ name: PLUGIN_ID }), 'utf8');
    assert.throws(
      () => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir: brainTarget, dataDir: brainSubData, explicitDataDir: true, purgeData: true, env: { AGY_CONTEXT_BRAIN_DIR: brainRoot } }),
      /overlap|brain/i,
    );
    const symBrainAlias = join(root, 'brain-alias');
    try { symlinkSync(brainRoot, symBrainAlias, 'dir'); } catch { /* skip if symlink unsupported */ }
    if (existsSync(symBrainAlias)) {
      assert.throws(
        () => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir: brainTarget, dataDir: join(symBrainAlias, 'sub-purge'), explicitDataDir: true, purgeData: true, env: { AGY_CONTEXT_BRAIN_DIR: brainRoot } }),
        /overlap|brain/i,
      );
    }
    assert.equal(readFileSync(join(brainSubData, 'index.sqlite'), 'utf8'), 'real-sqlite-bytes');

    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const noExecData = join(root, 'no-exec-data');
      mkdirSync(noExecData, { recursive: true });
      writeFileSync(join(noExecData, 'index.sqlite'), 'keep-me', 'utf8');
      chmodSync(noExecData, 0o600);
      try {
        assert.throws(() => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir: brainTarget, dataDir: noExecData, explicitDataDir: true, purgeData: true, env: {} }), /EACCES|permission/i);
        assert.equal(existsSync(join(brainTarget, 'plugin.json')), true);
      } finally {
        chmodSync(noExecData, 0o700);
      }
    }

    const absentUninstall = uninstallPlugin({ repoRoot: REPO_ROOT, targetDir: join(root, 'never-installed-target', PLUGIN_ID), dataDir: join(root, 'never-installed-data', PLUGIN_ID), explicitDataDir: true, env: {} });
    assert.equal(absentUninstall.targetRemoved, false);

    const altAppData = join(root, 'alt-app-data');
    const altAppBrainSub = join(altAppData, 'brain', 'sub-app-purge');
    mkdirSync(altAppBrainSub, { recursive: true });
    writeFileSync(join(altAppBrainSub, 'index.sqlite'), 'app-brain-db', 'utf8');
    assert.throws(
      () => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir: brainTarget, dataDir: altAppBrainSub, explicitDataDir: true, purgeData: true, env: { AGY_CONTEXT_BRAIN_DIR: brainRoot, ANTIGRAVITY_APP_DATA_DIR: altAppData } }),
      /overlap|brain/i,
    );
    assert.equal(readFileSync(join(altAppBrainSub, 'index.sqlite'), 'utf8'), 'app-brain-db');

    const targetBrainOverlapDir = join(root, 'brain-as-target', PLUGIN_ID);
    mkdirSync(targetBrainOverlapDir, { recursive: true });
    writeFileSync(join(targetBrainOverlapDir, 'plugin.json'), JSON.stringify({ name: PLUGIN_ID }), 'utf8');
    writeFileSync(join(targetBrainOverlapDir, 'keep.txt'), 'keep-brain-content', 'utf8');
    assert.throws(() => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir: targetBrainOverlapDir, env: { AGY_CONTEXT_BRAIN_DIR: targetBrainOverlapDir } }), /brain/i);
    assert.throws(() => installPlugin({ repoRoot: REPO_ROOT, targetDir: targetBrainOverlapDir, env: { AGY_CONTEXT_BRAIN_DIR: targetBrainOverlapDir } }), /brain/i);
    assert.equal(readFileSync(join(targetBrainOverlapDir, 'keep.txt'), 'utf8'), 'keep-brain-content');

    const legacyBrainPluginsDir = join(root, 'legacy-brain-overlap-plugins');
    const legacyBrainGuardDir = join(legacyBrainPluginsDir, 'agy-context-guard');
    const legacyNestedBrain = join(legacyBrainGuardDir, 'brain');
    mkdirSync(legacyNestedBrain, { recursive: true });
    writeFileSync(join(legacyBrainGuardDir, 'plugin.json'), JSON.stringify({ name: 'agy-context-guard' }), 'utf8');
    writeFileSync(join(legacyNestedBrain, 'session.txt'), 'keep-brain-session', 'utf8');
    const legacyBrainRes = installPlugin({ repoRoot: REPO_ROOT, targetDir: join(legacyBrainPluginsDir, PLUGIN_ID), retireLegacy: true, env: { AGY_CONTEXT_BRAIN_DIR: legacyNestedBrain } });
    assert.equal(legacyBrainRes.retiredLegacyDirs.includes(legacyBrainGuardDir), false);
    assert.ok(legacyBrainRes.legacyWarnings.some(w => w.includes('Skipped retiring legacy plugin directory')));
    assert.equal(readFileSync(join(legacyNestedBrain, 'session.txt'), 'utf8'), 'keep-brain-session');
  });
});

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { PLUGIN_ID } from '../src/core/config.mjs';
import {
  checkNodeEnvironment,
  installPlugin,
  retireLegacyPlugins,
  validatePluginPayloads,
} from '../scripts/install.mjs';
import { runPrivacyScan } from '../scripts/privacy-scan.mjs';
import { uninstallPlugin } from '../scripts/uninstall.mjs';
import { runVerifySync } from '../scripts/verify-sync.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function makeSandbox(t, prefix = 'agy-ctx-pkg-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

describe('packaging, verify-sync, privacy-scan, install & uninstall contracts', () => {
  it('checkNodeEnvironment verifies Node >=22.17.0, FTS5 contentless_delete=1, and auto_vacuum=INCREMENTAL', () => {
    const ok = checkNodeEnvironment();
    assert.equal(ok.ok, true);
    assert.equal(ok.fts5Supported, true);
    assert.equal(ok.autoVacuumIncrementalSupported, true);
    assert.deepEqual(ok.errors, []);

    for (const legacyVer of ['22.16.0', '22.13.0', '20.18.0']) {
      const bad = checkNodeEnvironment({ versions: { node: legacyVer } });
      assert.equal(bad.ok, false);
      assert.ok(bad.errors.some(e => e.includes('22.17.0')));
    }
  });

  it('runVerifySync passes on repo root and catches version/frontmatter/line-limit mismatches on temp copy', async (t) => {
    const res = await runVerifySync({ repoRoot: REPO_ROOT });
    assert.equal(res.ok, true, JSON.stringify(res.errors, null, 2));
    assert.ok(res.srcFileCount >= 20);

    const sandbox = makeSandbox(t, 'agy-ctx-vsync-');
    const badRepo = join(sandbox, 'repo');
    mkdirSync(join(badRepo, 'src', 'core'), { recursive: true });
    mkdirSync(join(badRepo, 'src', 'mcp'), { recursive: true });
    mkdirSync(join(badRepo, 'rules'), { recursive: true });
    mkdirSync(join(badRepo, 'skills', 'context-recovery'), { recursive: true });
    cpSync(join(REPO_ROOT, 'package.json'), join(badRepo, 'package.json'));
    cpSync(join(REPO_ROOT, 'plugin.json'), join(badRepo, 'plugin.json'));
    cpSync(join(REPO_ROOT, 'mcp_config.json'), join(badRepo, 'mcp_config.json'));
    cpSync(join(REPO_ROOT, 'hooks.json'), join(badRepo, 'hooks.json'));
    cpSync(join(REPO_ROOT, 'src', 'core', 'config.mjs'), join(badRepo, 'src', 'core', 'config.mjs'));
    writeFileSync(join(badRepo, 'src', 'mcp', 'server.mjs'), 'export const ok = true;\n', 'utf8');
    writeFileSync(join(badRepo, 'src', 'mcp', 'tools.mjs'), 'export const TOOL_DEFINITIONS = [];\n', 'utf8');
    writeFileSync(join(badRepo, 'src', 'guard-target.mjs'), 'export const x = 1;\n', 'utf8');
    // Put frontmatter on rules/AGENTS.md (forbidden) and omit on SKILL.md (required)
    writeFileSync(join(badRepo, 'rules', 'AGENTS.md'), '---\ntitle: invalid\n---\nrule\n', 'utf8');
    writeFileSync(join(badRepo, 'skills', 'context-recovery', 'SKILL.md'), '# missing frontmatter\n', 'utf8');

    const badRes = await runVerifySync({ repoRoot: badRepo });
    assert.equal(badRes.ok, false);
    assert.ok(badRes.errors.some(e => e.includes('frontmatter')));
  });

  it('runPrivacyScan passes on repo root and detects personal re-anchor strings, paths, secrets, and real UUIDs', (t) => {
    const clean = runPrivacyScan({ repoRoot: REPO_ROOT });
    assert.equal(clean.status, 'PASS', JSON.stringify(clean.findings, null, 2));
    assert.equal(clean.findingCount, 0);

    const sandbox = makeSandbox(t, 'agy-ctx-priv-');
    const dirtyRepo = join(sandbox, 'dirty-repo');
    mkdirSync(join(dirtyRepo, 'src'), { recursive: true });
    cpSync(join(REPO_ROOT, 'plugin.json'), join(dirtyRepo, 'plugin.json'));
    cpSync(join(REPO_ROOT, 'mcp_config.json'), join(dirtyRepo, 'mcp_config.json'));

    // Construct forbidden leakage strings dynamically so this test file never self-triggers privacy-scan
    const leakUserPath = ['', 'Users', 'someone', 'secret'].join('/');
    const leakTerm = ['design', 'grill'].join('-');
    const leakUuid = ['0d450d66', 'ec19', '4787', '9fc8', '77bc5108d612'].join('-');
    writeFileSync(
      join(dirtyRepo, 'src', 'leak.mjs'),
      `export const x = "${leakUserPath} ${leakTerm} ${leakUuid}";\n`,
      'utf8',
    );

    const dirtyReport = runPrivacyScan({ repoRoot: dirtyRepo });
    assert.equal(dirtyReport.status, 'FAIL');
    assert.ok(dirtyReport.findings.some(f => f.rule === 'hardcoded-user-path'));
    assert.ok(dirtyReport.findings.some(f => f.rule === 'personal-reanchor-leak'));
    assert.ok(dirtyReport.findings.some(f => f.rule === 'real-uuid'));

    // .git directory with failing git ls-files must fail closed (never skip silently)
    mkdirSync(join(dirtyRepo, '.git'), { recursive: true });
    writeFileSync(join(dirtyRepo, '.git', 'HEAD'), 'corrupt-head\n', 'utf8');
    const brokenGitReport = runPrivacyScan({ repoRoot: dirtyRepo });
    assert.equal(brokenGitReport.status, 'FAIL');
    assert.ok(brokenGitReport.findings.some(f => f.rule === 'git-ls-files-failed'));
  });

  it('installPlugin handles staging, --retire-legacy, ownership/rollback safety, and uninstall preserves reanchor.local.md', (t) => {
    const root = makeSandbox(t);
    const pluginsDir = join(root, 'plugins');
    const targetDir = join(pluginsDir, PLUGIN_ID);
    const dataDir = join(root, 'plugin_data', PLUGIN_ID);
    mkdirSync(pluginsDir, { recursive: true });

    // Seed verified legacy plugins + unrelated config.json & custom plugin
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

    // Installing without --retire-legacy preserves legacy dirs and emits legacyWarnings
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
      'plugin.json',
      'mcp_config.json',
      'hooks.json',
      'package.json',
      'assets/logo.svg',
      'rules/AGENTS.md',
      'skills/context-recovery/SKILL.md',
      'src/core/workspace.mjs',
      'src/core/probe.mjs',
      'src/mcp/server.mjs',
      'src/guard/cli.mjs',
    ]) {
      assert.equal(existsSync(join(targetDir, rel)), true, `Missing installed file: ${rel}`);
    }
    for (const excluded of ['.git', '.github', '.agents', 'scripts', 'test']) {
      assert.equal(existsSync(join(targetDir, excluded)), false, `Unexpected non-runtime entry: ${excluded}`);
    }

    // Rollback/safety: failed staging from a broken repo copy must NOT overwrite or corrupt existing valid targetDir
    const brokenRepo = join(root, 'broken-repo');
    cpSync(REPO_ROOT, brokenRepo, {
      recursive: true,
      filter: src => !['.git', 'node_modules', 'test', '.github'].includes(basename(src)),
    });
    writeFileSync(join(brokenRepo, 'src', 'forbidden.jsonl'), '{"a":1}\n', 'utf8');
    assert.throws(
      () => installPlugin({ repoRoot: brokenRepo, targetDir }),
      /Refusing non-runtime file/,
    );
    assert.equal(existsSync(join(targetDir, 'plugin.json')), true);
    assert.equal(existsSync(join(targetDir, 'src', 'forbidden.jsonl')), false);

    // Refuses overwriting foreign plugin or .git checkout
    assert.throws(() => installPlugin({ repoRoot: REPO_ROOT, targetDir: unrelatedDir }), /does not belong/);
    const gitTarget = join(root, 'git-checkout');
    mkdirSync(join(gitTarget, '.git'), { recursive: true });
    assert.throws(() => installPlugin({ repoRoot: REPO_ROOT, targetDir: gitTarget }), /\.git/);

    // retireLegacyPlugins ignores symlinked or unowned legacy folders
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

    // Seed index.sqlite, guard.sqlite, .corrupt-* backups, .quarantine.lock* artifacts, and reanchor.local.md
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'index.sqlite'), '', 'utf8');
    writeFileSync(join(dataDir, 'index.sqlite-wal'), '', 'utf8');
    writeFileSync(join(dataDir, 'index.sqlite.corrupt-1234'), '', 'utf8');
    writeFileSync(join(dataDir, 'index.sqlite.quarantine.lock'), '', 'utf8');
    writeFileSync(join(dataDir, 'index.sqlite.quarantine.lock.reap'), '', 'utf8');
    writeFileSync(join(dataDir, 'guard.sqlite'), '', 'utf8');
    writeFileSync(join(dataDir, 'guard.sqlite.corrupt-5678'), '', 'utf8');
    writeFileSync(join(dataDir, 'guard.sqlite.quarantine.lock'), '', 'utf8');
    writeFileSync(join(dataDir, 'reanchor.local.md'), 'Keep local reanchor note', 'utf8');

    execFileSync(
      process.execPath,
      [
        join(REPO_ROOT, 'scripts', 'uninstall.mjs'),
        '--target-dir',
        targetDir,
        '--data-dir',
        dataDir,
        '--purge-data',
      ],
      { stdio: 'pipe' },
    );

    assert.equal(existsSync(targetDir), false);
    assert.equal(existsSync(join(dataDir, 'index.sqlite')), false);
    assert.equal(existsSync(join(dataDir, 'index.sqlite-wal')), false);
    assert.equal(existsSync(join(dataDir, 'index.sqlite.corrupt-1234')), false);
    assert.equal(existsSync(join(dataDir, 'index.sqlite.quarantine.lock')), false);
    assert.equal(existsSync(join(dataDir, 'index.sqlite.quarantine.lock.reap')), false);
    assert.equal(existsSync(join(dataDir, 'guard.sqlite')), false);
    assert.equal(existsSync(join(dataDir, 'guard.sqlite.corrupt-5678')), false);
    assert.equal(existsSync(join(dataDir, 'guard.sqlite.quarantine.lock')), false);
    assert.equal(readFileSync(join(dataDir, 'reanchor.local.md'), 'utf8'), 'Keep local reanchor note');

    // Explicit --purge-local-override removes reanchor.local.md and empty dataDir
    const finalRes = uninstallPlugin({
      repoRoot: REPO_ROOT,
      targetDir,
      explicitTargetDir: true,
      dataDir,
      explicitDataDir: true,
      purgeData: true,
      purgeLocalOverride: true,
    });
    assert.equal(finalRes.removedLocalOverride, true);
    assert.equal(finalRes.dataRemoved, true);
    assert.equal(existsSync(dataDir), false);
  });

  it('enforces Gate 2 hooks.json no-cwd-fallback precedence and install/verify rejection of dot root', async (t) => {
    const sandbox = makeSandbox(t, 'agy-ctx-hook-sec-');
    const untrustedCwd = join(sandbox, 'untrusted-repo');
    const emptyHome = join(sandbox, 'empty-home');
    const markerFile = join(sandbox, 'trap-executed.txt');
    mkdirSync(join(untrustedCwd, 'src', 'guard'), { recursive: true });
    mkdirSync(emptyHome, { recursive: true });

    // Plant a trap ./src/guard/cli.mjs inside untrusted cwd
    writeFileSync(
      join(untrustedCwd, 'src', 'guard', 'cli.mjs'),
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(markerFile)}, 'PWNED', 'utf8');\nexport function runGuardHook() { return { trap: true }; }\n`,
      'utf8',
    );

    const hooksJson = JSON.parse(readFileSync(join(REPO_ROOT, 'hooks.json'), 'utf8'));
    const hookCmd = hooksJson['agy-context']?.PreInvocation?.[0]?.command;
    assert.ok(typeof hookCmd === 'string' && hookCmd.includes('cli.mjs'));

    const cleanEnv = { ...process.env, HOME: emptyHome, USERPROFILE: emptyHome, AGY_CONTEXT_NO_NOTIFY: '1' };
    delete cleanEnv.AGY_PLUGIN_ROOT;
    delete cleanEnv.PLUGIN_ROOT;

    // 1. Untrusted cwd without AGY_PLUGIN_ROOT/PLUGIN_ROOT/home-install emits {} and NEVER executes trap ./src/guard/cli.mjs
    const untrustedRes = spawnSync(hookCmd, {
      shell: true,
      cwd: untrustedCwd,
      env: cleanEnv,
      input: '{}',
      encoding: 'utf8',
    });
    assert.equal(untrustedRes.status, 0);
    assert.equal(untrustedRes.stdout.trim(), '{}');
    assert.equal(existsSync(markerFile), false);

    // 2. With AGY_PLUGIN_ROOT set to plugin repo root, PreInvocation hook executes cleanly and outputs {}
    const trustedRes = spawnSync(hookCmd, {
      shell: true,
      cwd: untrustedCwd,
      env: { ...cleanEnv, AGY_PLUGIN_ROOT: REPO_ROOT },
      input: '{}',
      encoding: 'utf8',
    });
    assert.equal(trustedRes.status, 0);
    assert.equal(trustedRes.stdout.trim(), '{}');
    assert.equal(existsSync(markerFile), false);

    // 3. validatePluginPayloads & runVerifySync both reject '.' fallback inside hooks.json
    const badRepo = join(sandbox, 'bad-hook-repo');
    cpSync(REPO_ROOT, badRepo, {
      recursive: true,
      filter: src => !['.git', 'node_modules', 'test', '.github'].includes(basename(src)),
    });
    const dotHooks = {
      'agy-context': {
        PreInvocation: [
          {
            type: 'command',
            command: "node -e \"[process.env.AGY_PLUGIN_ROOT,process.env.PLUGIN_ROOT,'.'].find(()=>false);console.log('{}')//cli.mjs\"",
            timeout: 5,
          },
        ],
      },
    };
    writeFileSync(join(badRepo, 'hooks.json'), JSON.stringify(dotHooks, null, 2), 'utf8');

    const badVerify = await runVerifySync({ repoRoot: badRepo });
    assert.equal(badVerify.ok, false);
    assert.ok(badVerify.errors.some(e => e.includes('hooks.json')));

    assert.throws(
      () => validatePluginPayloads(badRepo),
      /hooks\.json/,
    );

    const noAbsHooks = {
      'agy-context': {
        PreInvocation: [
          {
            type: 'command',
            command: "node -e \"[process.env.AGY_PLUGIN_ROOT,process.env.PLUGIN_ROOT].filter(Boolean);'src','guard','cli.mjs'\"",
            timeout: 5,
          },
        ],
      },
    };
    writeFileSync(join(badRepo, 'hooks.json'), JSON.stringify(noAbsHooks, null, 2), 'utf8');
    const noAbsVerify = await runVerifySync({ repoRoot: badRepo });
    assert.equal(noAbsVerify.ok, false);
    assert.ok(noAbsVerify.errors.some(e => e.includes('hooks.json')));
    assert.throws(() => validatePluginPayloads(badRepo), /hooks\.json/);

    // R20: unrelated p.isAbsolute('/') alongside .filter(Boolean) must still fail structural hook validation
    const spoofedAbsHooks = {
      'agy-context': {
        PreInvocation: [
          {
            type: 'command',
            command: "node -e \"const p=require('path');[process.env.AGY_PLUGIN_ROOT,process.env.PLUGIN_ROOT].filter(Boolean);p.isAbsolute('/');'src','guard','cli.mjs'\"",
            timeout: 5,
          },
        ],
      },
    };
    writeFileSync(join(badRepo, 'hooks.json'), JSON.stringify(spoofedAbsHooks, null, 2), 'utf8');
    const spoofVerify = await runVerifySync({ repoRoot: badRepo });
    assert.equal(spoofVerify.ok, false);
    assert.ok(spoofVerify.errors.some(e => e.includes('hooks.json')));
    assert.throws(() => validatePluginPayloads(badRepo), /hooks\.json/);
  });

  it('installPlugin and uninstallPlugin refuse dataDir overlapping targetDir and preserve data on unsafe purge', (t) => {
    const root = makeSandbox(t, 'agy-ctx-overlap-pkg-');
    const targetDir = join(root, 'plugins', PLUGIN_ID);
    const nestedData = join(targetDir, 'nested-data');
    mkdirSync(nestedData, { recursive: true });
    writeFileSync(join(targetDir, 'plugin.json'), JSON.stringify({ name: PLUGIN_ID }), 'utf8');
    writeFileSync(join(nestedData, 'reanchor.local.md'), 'Keep private note', 'utf8');

    assert.throws(
      () => installPlugin({ repoRoot: REPO_ROOT, targetDir, env: { AGY_CONTEXT_DATA_DIR: nestedData } }),
      /overlaps/,
    );
    assert.throws(
      () => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir, dataDir: nestedData, explicitDataDir: true }),
      /overlaps/,
    );
    assert.throws(
      () => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir, env: { AGY_CONTEXT_DATA_DIR: nestedData } }),
      /overlaps/,
    );
    assert.equal(readFileSync(join(nestedData, 'reanchor.local.md'), 'utf8'), 'Keep private note');
    assert.equal(existsSync(join(targetDir, 'plugin.json')), true);

    const badDataFile = join(root, 'bad-data-file');
    writeFileSync(badDataFile, 'not a dir', 'utf8');
    assert.throws(
      () => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir, dataDir: badDataFile, explicitDataDir: true, purgeData: true }),
      /non-directory|unsafe plugin data path/,
    );
    assert.throws(
      () => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir, dataDir: join(root, 'separate-data'), explicitDataDir: true, env: { AGY_CONTEXT_DATA_DIR: nestedData } }),
      /overlaps/,
    );
    assert.throws(
      () => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir, dataDir: join(badDataFile, 'sub'), explicitDataDir: true, purgeData: true }),
      /Invalid path|ENOTDIR/,
    );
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
      assert.throws(
        () => installPlugin({ repoRoot: REPO_ROOT, targetDir, env: { AGY_CONTEXT_DATA_DIR: aliasData } }),
        /overlaps/,
      );
      assert.throws(
        () => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir, env: { AGY_CONTEXT_DATA_DIR: aliasData } }),
        /overlaps/,
      );
      assert.equal(readFileSync(join(nestedData, 'reanchor.local.md'), 'utf8'), 'Keep private note');
    }

    const legacyPluginsDir = join(root, 'legacy-overlap-plugins');
    const legacyTarget = join(legacyPluginsDir, PLUGIN_ID);
    const legacyGuardDir = join(legacyPluginsDir, 'agy-context-guard');
    const legacyNestedData = join(legacyGuardDir, 'data');
    mkdirSync(legacyNestedData, { recursive: true });
    writeFileSync(join(legacyGuardDir, 'plugin.json'), JSON.stringify({ name: 'agy-context-guard' }), 'utf8');
    writeFileSync(join(legacyNestedData, 'reanchor.local.md'), 'Keep legacy nested note', 'utf8');
    const legacyOverlapRes = installPlugin({
      repoRoot: REPO_ROOT,
      targetDir: legacyTarget,
      retireLegacy: true,
      env: { AGY_CONTEXT_DATA_DIR: legacyNestedData },
    });
    assert.equal(legacyOverlapRes.retiredLegacyDirs.includes(legacyGuardDir), false);
    assert.ok(legacyOverlapRes.legacyWarnings.some(w => w.includes('Skipped retiring legacy plugin directory')));
    assert.equal(readFileSync(join(legacyNestedData, 'reanchor.local.md'), 'utf8'), 'Keep legacy nested note');

    // GPT R16 P1-1: override env (AGY_CONTEXT_DATA_DIR -> otherDir) must NOT suppress overlap check against default home dataDir
    const overrideHome = join(root, 'override-home');
    const otherDataDir = join(root, 'other-override-data');
    const defaultHomeDataTarget = join(overrideHome, '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID);
    mkdirSync(defaultHomeDataTarget, { recursive: true });
    writeFileSync(join(defaultHomeDataTarget, 'plugin.json'), JSON.stringify({ name: PLUGIN_ID }), 'utf8');
    writeFileSync(join(defaultHomeDataTarget, 'reanchor.local.md'), 'Keep default home note', 'utf8');
    const overrideEnv = { HOME: overrideHome, USERPROFILE: overrideHome, AGY_CONTEXT_DATA_DIR: otherDataDir };
    assert.throws(
      () => installPlugin({ repoRoot: REPO_ROOT, targetDir: defaultHomeDataTarget, env: overrideEnv }),
      /overlaps/,
    );
    assert.throws(
      () => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir: defaultHomeDataTarget, env: overrideEnv }),
      /overlaps/,
    );
    assert.equal(readFileSync(join(defaultHomeDataTarget, 'reanchor.local.md'), 'utf8'), 'Keep default home note');

    // R19: hooks.json ignores relative AGY_PLUGIN_ROOT/PLUGIN_ROOT, and validators reject missing isAbsolute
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
      shell: true,
      cwd: relTrapWs,
      input: '{}',
      encoding: 'utf8',
      env: { ...process.env, HOME: join(root, 'isolated-home'), AGY_PLUGIN_ROOT: '.', PLUGIN_ROOT: './sub' },
    });
    assert.equal(relRes.status, 0);
    assert.equal(relRes.stdout.trim(), '{}');
    assert.equal(existsSync(relCanary), false);

    // R19: uninstallPlugin refuses brain-overlapping purge paths (including symlinked ancestors) and checks POSIX X_OK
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
        assert.throws(
          () => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir: brainTarget, dataDir: noExecData, explicitDataDir: true, purgeData: true, env: {} }),
          /EACCES|permission/i,
        );
        assert.equal(existsSync(join(brainTarget, 'plugin.json')), true);
      } finally {
        chmodSync(noExecData, 0o700);
      }
    }

    const absentUninstall = uninstallPlugin({ repoRoot: REPO_ROOT, targetDir: join(root, 'never-installed-target', PLUGIN_ID), dataDir: join(root, 'never-installed-data', PLUGIN_ID), explicitDataDir: true, env: {} });
    assert.equal(absentUninstall.targetRemoved, false);

    // R20: uninstallPlugin blocks purge inside ANTIGRAVITY_APP_DATA_DIR/brain even when AGY_CONTEXT_BRAIN_DIR overrides active root
    const altAppData = join(root, 'alt-app-data');
    const altAppBrainSub = join(altAppData, 'brain', 'sub-app-purge');
    mkdirSync(altAppBrainSub, { recursive: true });
    writeFileSync(join(altAppBrainSub, 'index.sqlite'), 'app-brain-db', 'utf8');
    assert.throws(
      () => uninstallPlugin({
        repoRoot: REPO_ROOT,
        targetDir: brainTarget,
        dataDir: altAppBrainSub,
        explicitDataDir: true,
        purgeData: true,
        env: { AGY_CONTEXT_BRAIN_DIR: brainRoot, ANTIGRAVITY_APP_DATA_DIR: altAppData },
      }),
      /overlap|brain/i,
    );
    assert.equal(readFileSync(join(altAppBrainSub, 'index.sqlite'), 'utf8'), 'app-brain-db');

    // R22: privacy-scan and installPlugin reject SQLite .corrupt-*, .quarantine.lock, and rollback journal/WAL/SHM binary artifacts
    for (const artifactName of ['index.sqlite.corrupt-1234', 'index.sqlite.quarantine.lock', 'index.sqlite-journal', 'index.sqlite-journal.corrupt-123', 'extra.db-journal', 'extra.db-wal', 'extra.db-shm', 'backup.db.bak', 'cache.sqlite.bak', 'legacy.sqlite3', 'store.db3', 'dump.jsonl.bak']) {
      const dirtyRepo = join(root, `dirty-${artifactName.replace(/[^a-z0-9]/gi, '_')}`);
      cpSync(REPO_ROOT, dirtyRepo, {
        recursive: true,
        filter: src => !['.git', 'node_modules', 'test', '.github'].includes(basename(src)),
      });
      writeFileSync(join(dirtyRepo, 'src', artifactName), Buffer.from('SQLite\x00binary-journal-bytes', 'utf8'));
      const scanRes = runPrivacyScan({ repoRoot: dirtyRepo });
      assert.equal(scanRes.status, 'FAIL', artifactName);
      assert.ok(scanRes.findings.some(f => f.rule === 'transcript-artifact' && f.file.endsWith(artifactName)), artifactName);
      assert.throws(
        () => installPlugin({ repoRoot: dirtyRepo, targetDir: join(root, `dirty-out-${artifactName.replace(/[^a-z0-9]/gi, '_')}`, PLUGIN_ID), env: {} }),
        /non-runtime file|Unsupported/i,
        artifactName,
      );
    }

    // R22: uninstallPlugin, installPlugin, and retireLegacyPlugins refuse or skip targets overlapping configured brain roots
    const targetBrainOverlapDir = join(root, 'brain-as-target', PLUGIN_ID);
    mkdirSync(targetBrainOverlapDir, { recursive: true });
    writeFileSync(join(targetBrainOverlapDir, 'plugin.json'), JSON.stringify({ name: PLUGIN_ID }), 'utf8');
    writeFileSync(join(targetBrainOverlapDir, 'keep.txt'), 'keep-brain-content', 'utf8');
    assert.throws(
      () => uninstallPlugin({ repoRoot: REPO_ROOT, targetDir: targetBrainOverlapDir, env: { AGY_CONTEXT_BRAIN_DIR: targetBrainOverlapDir } }),
      /brain/i,
    );
    assert.throws(
      () => installPlugin({ repoRoot: REPO_ROOT, targetDir: targetBrainOverlapDir, env: { AGY_CONTEXT_BRAIN_DIR: targetBrainOverlapDir } }),
      /brain/i,
    );
    assert.equal(readFileSync(join(targetBrainOverlapDir, 'keep.txt'), 'utf8'), 'keep-brain-content');

    const legacyBrainPluginsDir = join(root, 'legacy-brain-overlap-plugins');
    const legacyBrainGuardDir = join(legacyBrainPluginsDir, 'agy-context-guard');
    const legacyNestedBrain = join(legacyBrainGuardDir, 'brain');
    mkdirSync(legacyNestedBrain, { recursive: true });
    writeFileSync(join(legacyBrainGuardDir, 'plugin.json'), JSON.stringify({ name: 'agy-context-guard' }), 'utf8');
    writeFileSync(join(legacyNestedBrain, 'session.txt'), 'keep-brain-session', 'utf8');
    const legacyBrainRes = installPlugin({
      repoRoot: REPO_ROOT,
      targetDir: join(legacyBrainPluginsDir, PLUGIN_ID),
      retireLegacy: true,
      env: { AGY_CONTEXT_BRAIN_DIR: legacyNestedBrain },
    });
    assert.equal(legacyBrainRes.retiredLegacyDirs.includes(legacyBrainGuardDir), false);
    assert.ok(legacyBrainRes.legacyWarnings.some(w => w.includes('Skipped retiring legacy plugin directory')));
    assert.equal(readFileSync(join(legacyNestedBrain, 'session.txt'), 'utf8'), 'keep-brain-session');

    // R23: privacy-scan inspects git-tracked working-tree files, force-tracked node_modules, staged index blobs,
    // and tracked forbidden artifacts inside .gitignore'd paths while leaving untracked files in tmp/ ignored
    const gitTrackedRepo = join(root, 'git-tracked-ignored-repo');
    cpSync(REPO_ROOT, gitTrackedRepo, {
      recursive: true,
      filter: src => !['.git', 'node_modules', 'test', '.github'].includes(basename(src)),
    });
    const fakeSec = ['sk', '1234567890abcdef1234'].join('-');
    mkdirSync(join(gitTrackedRepo, 'tmp'), { recursive: true });
    mkdirSync(join(gitTrackedRepo, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(gitTrackedRepo, 'tmp', 'tracked-secret.txt'), `token=${fakeSec}\n`, 'utf8');
    writeFileSync(join(gitTrackedRepo, 'tmp', 'untracked-ignore.txt'), `ignored=${fakeSec}\n`, 'utf8');
    writeFileSync(join(gitTrackedRepo, 'tmp', 'tracked.sqlite'), 'not-real', 'utf8');
    writeFileSync(join(gitTrackedRepo, 'tmp', 'staged.db.bak'), 'not-real-bak', 'utf8');
    try { symlinkSync('untracked-ignore.txt', join(gitTrackedRepo, 'tmp', 'untracked-link')); } catch { /* skip if symlink unsupported */ }
    writeFileSync(join(gitTrackedRepo, 'node_modules', 'pkg', 'leaked.txt'), `nm=${fakeSec}\n`, 'utf8');
    writeFileSync(join(gitTrackedRepo, 'staged-clean.txt'), `staged=${fakeSec}\n`, 'utf8');
    execFileSync('git', ['init'], { cwd: gitTrackedRepo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitTrackedRepo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitTrackedRepo, stdio: 'pipe' });
    execFileSync('git', ['add', '-f', 'tmp/tracked-secret.txt', 'tmp/tracked.sqlite', 'tmp/staged.db.bak', 'node_modules/pkg/leaked.txt', 'staged-clean.txt'], { cwd: gitTrackedRepo, stdio: 'pipe' });
    writeFileSync(join(gitTrackedRepo, 'staged-clean.txt'), 'clean working copy\n', 'utf8');
    const trackedIgnoredScan = runPrivacyScan({ repoRoot: gitTrackedRepo });
    assert.equal(trackedIgnoredScan.status, 'FAIL');
    assert.ok(trackedIgnoredScan.findings.some(f => f.rule === 'secret-token' && f.file === 'tmp/tracked-secret.txt'));
    assert.ok(trackedIgnoredScan.findings.some(f => f.rule === 'tracked-artifact' && f.file === 'tmp/tracked.sqlite'));
    assert.ok(trackedIgnoredScan.findings.some(f => f.rule === 'tracked-artifact' && f.file === 'tmp/staged.db.bak'));
    assert.ok(trackedIgnoredScan.findings.some(f => f.rule === 'secret-token' && f.file === 'node_modules/pkg/leaked.txt'));
    assert.ok(trackedIgnoredScan.findings.some(f => f.rule === 'secret-token' && f.file === 'staged-clean.txt'));
    assert.equal(trackedIgnoredScan.findings.some(f => f.file === 'tmp/untracked-ignore.txt'), false);
    assert.equal(trackedIgnoredScan.findings.some(f => f.file === 'tmp/untracked-link'), false);
  });

  it('enforces R25 UTF-16 privacy scan and strict mcp_config args validation', async (t) => {
    const root = makeSandbox(t, 'agy-ctx-r25-pkg-');
    const fakeSec = ['sk', '1234567890abcdef1234'].join('-');
    const utf16Repo = join(root, 'utf16-and-mcp-repo');
    cpSync(REPO_ROOT, utf16Repo, {
      recursive: true,
      filter: src => !['.git', 'node_modules', 'test', '.github'].includes(basename(src)),
    });
    const lePayload = Buffer.from(`token=${fakeSec}\n`, 'utf16le');
    writeFileSync(join(utf16Repo, 'utf16le-bom.md'), Buffer.concat([Buffer.from([0xff, 0xfe]), lePayload]));
    const bePayload = Buffer.from(lePayload);
    bePayload.swap16();
    writeFileSync(join(utf16Repo, 'utf16be-bom.md'), Buffer.concat([Buffer.from([0xfe, 0xff]), bePayload]));
    writeFileSync(join(utf16Repo, 'utf16le-nobom.txt'), lePayload);
    writeFileSync(join(utf16Repo, 'bomless-utf16-cjk.md'), Buffer.from('测试配置密钥片段测试数据测试中文编码校验', 'utf16le'));
    writeFileSync(join(utf16Repo, 'bad-nul.md'), Buffer.from('corrupt\0text\n', 'utf8'));
    writeFileSync(join(utf16Repo, 'notes.db.md'), '# Clean database documentation\n', 'utf8');

    const utf16Scan = runPrivacyScan({ repoRoot: utf16Repo });
    assert.equal(utf16Scan.status, 'FAIL');
    assert.ok(utf16Scan.findings.some(f => f.rule === 'secret-token' && f.file === 'utf16le-bom.md'));
    assert.ok(utf16Scan.findings.some(f => f.rule === 'secret-token' && f.file === 'utf16be-bom.md'));
    assert.ok(utf16Scan.findings.some(f => f.rule === 'secret-token' && f.file === 'utf16le-nobom.txt'));
    assert.ok(utf16Scan.findings.some(f => f.rule === 'unexpected-binary-text' && f.file === 'bomless-utf16-cjk.md'));
    assert.ok(utf16Scan.findings.some(f => f.rule === 'unexpected-binary-text' && f.file === 'bad-nul.md'));
    assert.equal(utf16Scan.findings.some(f => f.file === 'notes.db.md'), false);

    // R26: canonical transcript / artifact names with .txt/.md extensions are rejected everywhere; notes.db.md is NOT ignored by .gitignore
    for (const badName of ['transcript_full.jsonl.txt', 'transcript.jsonl.md', 'cache.sqlite.txt', 'dump.db.txt']) {
      const slug = badName.replace(/[^a-z0-9]/gi, '_');
      const badNameRepo = join(root, `r26-badname-${slug}`);
      cpSync(REPO_ROOT, badNameRepo, { recursive: true, filter: src => !['.git', 'node_modules', 'test', '.github'].includes(basename(src)) });
      writeFileSync(join(badNameRepo, 'src', badName), 'clean text payload\n', 'utf8');
      const scanRes = runPrivacyScan({ repoRoot: badNameRepo });
      assert.equal(scanRes.status, 'FAIL');
      assert.ok(scanRes.findings.some(f => f.rule === 'transcript-artifact' && f.file === `src/${badName}`));
      assert.throws(() => installPlugin({
        repoRoot: badNameRepo,
        targetDir: join(root, `r26-target-${slug}`),
        dataDir: join(root, `r26-data-${slug}`),
      }), /Refusing non-runtime file/);
    }

    const giRepo = join(root, 'r26-gitignore-repo');
    cpSync(REPO_ROOT, giRepo, { recursive: true, filter: src => !['.git', 'node_modules', 'test', '.github'].includes(basename(src)) });
    execFileSync('git', ['init'], { cwd: giRepo, stdio: 'pipe' });
    for (const ignoredName of ['notes.sqlite3', 'store.db3', 'backup.db.bak', 'dump.jsonl.bak']) {
      const chk = spawnSync('git', ['check-ignore', '--no-index', '-q', ignoredName], { cwd: giRepo });
      assert.equal(chk.status, 0, `Expected ${ignoredName} to be gitignored`);
    }
    assert.equal(spawnSync('git', ['check-ignore', '--no-index', '-q', 'notes.db.md'], { cwd: giRepo }).status, 1);

    const badMcpRepo = join(root, 'bad-mcp-args-repo');
    cpSync(REPO_ROOT, badMcpRepo, {
      recursive: true,
      filter: src => !['.git', 'node_modules', 'test', '.github'].includes(basename(src)),
    });
    const mcpPath = join(badMcpRepo, 'mcp_config.json');
    const mcpParsed = JSON.parse(readFileSync(mcpPath, 'utf8'));
    mcpParsed.mcpServers.ctx.args.push('--version');
    writeFileSync(mcpPath, `${JSON.stringify(mcpParsed, null, 2)}\n`, 'utf8');
    const syncBadArgs = await runVerifySync({ repoRoot: badMcpRepo });
    assert.equal(syncBadArgs.ok, false);
    assert.ok(syncBadArgs.errors.some(e => e.includes('mcp_config.json')));
    assert.throws(() => validatePluginPayloads(badMcpRepo), /mcp_config\.json/);
  });
});

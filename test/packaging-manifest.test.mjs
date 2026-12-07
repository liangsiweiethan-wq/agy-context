import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, it } from 'node:test';

import { checkNodeEnvironment, validatePluginPayloads } from '../scripts/install.mjs';
import { runCheck, runVerifySync } from '../scripts/check.mjs';
import { REPO_ROOT } from './helpers/mcp-client.mjs';
import { makeTempDir } from './helpers/sandbox.mjs';

describe('packaging manifest, check.mjs & hook-precedence contracts', () => {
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

  it('runCheck passes on repo root and catches version/frontmatter/line-limit mismatches across src, scripts, and test', async (t) => {
    assert.equal(runVerifySync, runCheck);
    const res = await runCheck({ repoRoot: REPO_ROOT });
    assert.equal(res.ok, true, JSON.stringify(res.errors, null, 2));
    assert.ok(res.srcFileCount >= 20);

    const sandbox = makeTempDir(t, 'agy-ctx-vsync-');
    const badRepo = join(sandbox, 'repo');
    mkdirSync(join(badRepo, 'src', 'core'), { recursive: true });
    mkdirSync(join(badRepo, 'src', 'mcp'), { recursive: true });
    mkdirSync(join(badRepo, 'scripts'), { recursive: true });
    mkdirSync(join(badRepo, 'test'), { recursive: true });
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
    writeFileSync(join(badRepo, 'scripts', 'big-script.mjs'), `${'export const s = 1;\n'.repeat(401)}`, 'utf8');
    writeFileSync(join(badRepo, 'test', 'big.test.mjs'), `${'export const t = 1;\n'.repeat(401)}`, 'utf8');
    writeFileSync(join(badRepo, 'rules', 'AGENTS.md'), '---\ntitle: invalid\n---\nrule\n', 'utf8');
    writeFileSync(join(badRepo, 'skills', 'context-recovery', 'SKILL.md'), '# missing frontmatter\n', 'utf8');

    const badVerify = await runCheck({ repoRoot: badRepo });
    assert.equal(badVerify.ok, false);
    assert.ok(badVerify.errors.some(e => e.includes('frontmatter')));
    assert.ok(badVerify.errors.some(e => e.includes('scripts/big-script.mjs')));
    assert.ok(badVerify.errors.some(e => e.includes('test/big.test.mjs')));

    // Isolated clean repo copy proves eager mismatch fails independently of TOOL_DEFINITIONS.
    const badEagerRepo = join(sandbox, 'bad-eager-repo');
    cpSync(REPO_ROOT, badEagerRepo, {
      recursive: true,
      filter: src => !['.git', 'node_modules', 'test', '.github', '.agents'].includes(basename(src)),
    });
    const eagerMcpPath = join(badEagerRepo, 'mcp_config.json');
    const badMcpCfg = JSON.parse(readFileSync(eagerMcpPath, 'utf8'));
    badMcpCfg.mcpServers.ctx.tools.ctx_search.eager = false;
    writeFileSync(eagerMcpPath, `${JSON.stringify(badMcpCfg, null, 2)}\n`, 'utf8');
    const badEagerRes = await runCheck({ repoRoot: badEagerRepo });
    assert.equal(badEagerRes.ok, false);
    assert.ok(badEagerRes.errors.some(e => e.includes('mcp_config.json')));
    assert.throws(() => validatePluginPayloads(badEagerRepo), /mcp_config\.json/);
    badMcpCfg.mcpServers.ctx.tools.ctx_search.eager = true;
    badMcpCfg.mcpServers.ctx.tools.ctx_sessions.eager = true;
    writeFileSync(eagerMcpPath, `${JSON.stringify(badMcpCfg, null, 2)}\n`, 'utf8');
    assert.equal((await runCheck({ repoRoot: badEagerRepo })).ok, false);
    assert.throws(() => validatePluginPayloads(badEagerRepo), /mcp_config\.json/);
  });

  it('enforces Gate 2 hooks.json no-cwd-fallback precedence and install/verify rejection of dot root', async (t) => {
    const sandbox = makeTempDir(t, 'agy-ctx-hook-sec-');
    const untrustedCwd = join(sandbox, 'untrusted-repo');
    const emptyHome = join(sandbox, 'empty-home');
    const markerFile = join(sandbox, 'trap-executed.txt');
    mkdirSync(join(untrustedCwd, 'src', 'guard'), { recursive: true });
    mkdirSync(emptyHome, { recursive: true });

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

    const badVerify = await runCheck({ repoRoot: badRepo });
    assert.equal(badVerify.ok, false);
    assert.ok(badVerify.errors.some(e => e.includes('hooks.json')));
    assert.throws(() => validatePluginPayloads(badRepo), /hooks\.json/);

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
    const noAbsVerify = await runCheck({ repoRoot: badRepo });
    assert.equal(noAbsVerify.ok, false);
    assert.ok(noAbsVerify.errors.some(e => e.includes('hooks.json')));
    assert.throws(() => validatePluginPayloads(badRepo), /hooks\.json/);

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
    const spoofVerify = await runCheck({ repoRoot: badRepo });
    assert.equal(spoofVerify.ok, false);
    assert.ok(spoofVerify.errors.some(e => e.includes('hooks.json')));
    assert.throws(() => validatePluginPayloads(badRepo), /hooks\.json/);

    const badMcpRepo = join(sandbox, 'bad-mcp-args-repo');
    cpSync(REPO_ROOT, badMcpRepo, {
      recursive: true,
      filter: src => !['.git', 'node_modules', 'test', '.github'].includes(basename(src)),
    });
    const mcpPath = join(badMcpRepo, 'mcp_config.json');
    const mcpParsed = JSON.parse(readFileSync(mcpPath, 'utf8'));
    mcpParsed.mcpServers.ctx.args.push('--version');
    writeFileSync(mcpPath, `${JSON.stringify(mcpParsed, null, 2)}\n`, 'utf8');
    const syncBadArgs = await runCheck({ repoRoot: badMcpRepo });
    assert.equal(syncBadArgs.ok, false);
    assert.ok(syncBadArgs.errors.some(e => e.includes('mcp_config.json')));
    assert.throws(() => validatePluginPayloads(badMcpRepo), /mcp_config\.json/);
  });
});

#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MAX_MJS_LINES = 400;
const ALLOWED_PLUGIN_FIELDS = new Set([
  'name',
  'displayName',
  'version',
  'description',
  'logo',
  'author',
  'homepage',
  'repository',
  'suggestedPrompts',
  'disabled',
]);

function collectMjsFiles(dirPath, out = []) {
  if (!existsSync(dirPath)) return out;
  for (const entry of readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dirPath, entry.name);
    if (entry.isDirectory()) collectMjsFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.mjs')) out.push(full);
  }
  return out;
}

function countLines(filePath) {
  const text = readFileSync(filePath, 'utf8');
  if (text.length === 0) return 0;
  return text.replace(/\r?\n$/, '').split(/\r?\n/).length;
}

function extractCommandTarget(command) {
  const trimmed = String(command || '').trim();
  const match = trimmed.match(/^(?:(?:[^\s]*\/)?node\s+)?(?:"([^"]+)"|'([^']+)'|([^\s]+))/);
  const argToken = match?.[1] || match?.[2] || match?.[3] || '';
  if (argToken === '-e' || argToken === '--eval') {
    if (/['"]\.['"]|\bprocess\.cwd\s*\(/.test(trimmed)) return '__UNSAFE_DOT_FALLBACK__';
    const hasRoots = /\[\s*process\.env\.AGY_PLUGIN_ROOT\s*,\s*process\.env\.PLUGIN_ROOT\b[^\]]*\]\s*\.filter\s*\([^)]*\bisAbsolute\s*\(/.test(trimmed);
    const hasCli = /(?:'src'\s*,\s*'guard'\s*,\s*'cli\.mjs'|src[\\/]+guard[\\/]+cli\.mjs)/.test(trimmed);
    return hasRoots && hasCli ? join('src', 'guard', 'cli.mjs') : '';
  }
  return argToken;
}

export async function runCheck({
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
} = {}) {
  const root = resolve(repoRoot);
  const errors = [];
  let checkedFiles = 0;

  const srcFiles = collectMjsFiles(join(root, 'src'));
  const mjsFiles = [
    ...srcFiles,
    ...collectMjsFiles(join(root, 'scripts')),
    ...collectMjsFiles(join(root, 'test')),
  ];
  if (mjsFiles.length === 0) {
    errors.push('No .mjs files found under src/, scripts/, or test/.');
  }
  for (const filePath of mjsFiles) {
    const rel = relative(root, filePath).split('\\').join('/');
    try {
      execFileSync(process.execPath, ['--check', filePath], { stdio: 'pipe' });
      checkedFiles += 1;
    } catch (err) {
      errors.push(`Syntax check failed for ${rel}: ${err?.stderr?.toString() || err?.message}`);
    }
    const lineCount = countLines(filePath);
    if (lineCount > MAX_MJS_LINES) {
      errors.push(`Module exceeds ${MAX_MJS_LINES}-line hard cap (${lineCount} lines): ${rel}`);
    }
  }

  let pkg = null;
  let plugin = null;
  try {
    pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    if (pkg.name !== 'agy-context') errors.push(`package.json name must be "agy-context" (got ${JSON.stringify(pkg.name)})`);
    if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) errors.push('package.json must have zero dependencies');
    if (pkg.devDependencies && Object.keys(pkg.devDependencies).length > 0) errors.push('package.json must have zero devDependencies');
  } catch (err) {
    errors.push(`Failed to read package.json: ${err?.message || err}`);
  }

  try {
    plugin = JSON.parse(readFileSync(join(root, 'plugin.json'), 'utf8'));
    if (plugin.name !== 'agy-context') errors.push(`plugin.json name must be "agy-context" (got ${JSON.stringify(plugin.name)})`);
    for (const key of Object.keys(plugin)) {
      if (!ALLOWED_PLUGIN_FIELDS.has(key)) errors.push(`plugin.json contains unsupported field "${key}"`);
    }
    if (pkg && plugin.version !== pkg.version) {
      errors.push(`Version mismatch: package.json (${pkg.version}) != plugin.json (${plugin.version})`);
    }
  } catch (err) {
    errors.push(`Failed to read plugin.json: ${err?.message || err}`);
  }

  try {
    const cfgUrl = pathToFileURL(join(root, 'src', 'core', 'config.mjs')).href;
    const cfg = await import(cfgUrl);
    if (pkg && cfg.PACKAGE_VERSION !== pkg.version) {
      errors.push(`Version mismatch: src/core/config.mjs PACKAGE_VERSION (${cfg.PACKAGE_VERSION}) != package.json (${pkg.version})`);
    }
  } catch (err) {
    errors.push(`Failed to load src/core/config.mjs: ${err?.message || err}`);
  }

  try {
    const mcpCfg = JSON.parse(readFileSync(join(root, 'mcp_config.json'), 'utf8'));
    const ctxServer = mcpCfg?.mcpServers?.ctx;
    if (!ctxServer || ctxServer.command !== 'node' || !Array.isArray(ctxServer.args) || ctxServer.args.length !== 1 || ctxServer.args[0] !== '${PLUGIN_ROOT}/src/mcp/server.mjs') {
      errors.push('mcp_config.json must configure mcpServers.ctx with command "node" and "${PLUGIN_ROOT}/src/mcp/server.mjs"');
    }
    const toolsMod = await import(pathToFileURL(join(root, 'src', 'mcp', 'tools.mjs')).href);
    const defNames = Array.isArray(toolsMod.TOOL_DEFINITIONS) ? toolsMod.TOOL_DEFINITIONS.map(t => t.name) : [];
    const cfgTools = ctxServer?.tools && typeof ctxServer.tools === 'object' ? ctxServer.tools : {};
    const cfgNames = Object.keys(cfgTools);
    const eagerExpected = new Set(['ctx_search', 'ctx_read']);
    if (
      defNames.length !== 4 ||
      new Set(defNames).size !== 4 ||
      cfgNames.length !== 4 ||
      defNames.some(n => !cfgTools[n] || cfgTools[n].eager !== eagerExpected.has(n))
    ) {
      errors.push(`mcp_config.json tools (${cfgNames.join(',')}) must match TOOL_DEFINITIONS (${defNames.join(',')}) with ctx_search/ctx_read eager=true and ctx_sessions/ctx_timeline eager=false`);
    }
  } catch (err) {
    errors.push(`Failed to verify mcp_config.json / src/mcp/tools.mjs sync: ${err?.message || err}`);
  }

  try {
    const hooks = JSON.parse(readFileSync(join(root, 'hooks.json'), 'utf8'));
    const preInv = hooks?.['agy-context']?.PreInvocation;
    if (!Array.isArray(preInv) || preInv.length === 0) {
      errors.push('hooks.json must define agy-context.PreInvocation array');
    } else {
      for (const entry of preInv) {
        const target = extractCommandTarget(entry?.command);
        if (target === '__UNSAFE_DOT_FALLBACK__') {
          errors.push('hooks.json command must not contain workspace "." or process.cwd() fallback');
          continue;
        }
        const absTarget = resolve(root, target);
        if (!target || !existsSync(absTarget) || lstatSync(absTarget).isSymbolicLink() || !lstatSync(absTarget).isFile()) {
          errors.push(`hooks.json command target missing or invalid regular file: ${target}`);
        }
      }
    }
  } catch (err) {
    errors.push(`Failed to read hooks.json: ${err?.message || err}`);
  }

  const rulesPath = join(root, 'rules', 'AGENTS.md');
  if (!existsSync(rulesPath) || lstatSync(rulesPath).isSymbolicLink() || !lstatSync(rulesPath).isFile()) {
    errors.push('Missing regular file rules/AGENTS.md');
  } else {
    const rulesText = readFileSync(rulesPath, 'utf8');
    if (!rulesText.trim()) errors.push('rules/AGENTS.md must not be empty');
    if (/^\s*---(?:\r?\n|$)/.test(rulesText)) errors.push('rules/AGENTS.md must NOT contain YAML frontmatter');
  }

  const skillPath = join(root, 'skills', 'context-recovery', 'SKILL.md');
  if (!existsSync(skillPath) || lstatSync(skillPath).isSymbolicLink() || !lstatSync(skillPath).isFile()) {
    errors.push('Missing regular file skills/context-recovery/SKILL.md');
  } else {
    const skillText = readFileSync(skillPath, 'utf8');
    const fm = skillText.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (!fm || !/^name:\s*context-recovery\s*$/m.test(fm[1]) || !/^description:\s*\S/m.test(fm[1])) {
      errors.push('skills/context-recovery/SKILL.md must begin with YAML frontmatter defining name: context-recovery and description');
    }
  }

  return {
    ok: errors.length === 0,
    checkedFiles,
    srcFileCount: srcFiles.length,
    version: pkg?.version || null,
    errors,
  };
}

export const runVerifySync = runCheck;

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const report = await runCheck();
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}

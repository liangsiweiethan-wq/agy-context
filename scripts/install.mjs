#!/usr/bin/env node
import {
  closeSync, constants as fsConstants, fstatSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, writeSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectCandidateBrainRoots, collectCandidateDataDirs, pathsOverlap, resolveDataDir } from '../src/core/paths.mjs';
import { hasForbiddenArtifactName } from './privacy-scan.mjs';
const PLUGIN_ID = 'agy-context';

const require = createRequire(import.meta.url);
const MAX_MANIFEST_BYTES = 32 * 1024;
const LEGACY_PLUGINS = ['agy-transcript-search', 'agy-context-guard'];
const REQUIRED_RUNTIME_ENTRIES = ['plugin.json', 'mcp_config.json', 'hooks.json', 'package.json', 'src', 'assets', 'rules', 'skills'];
const OPTIONAL_RUNTIME_ENTRIES = ['LICENSE', 'README.md', 'README.en.md', 'SECURITY.md'];
const SKIPPED_NESTED_FILES = new Set(['.DS_Store']);
const FORBIDDEN_NESTED_DIRS = new Set(['.git', '.github', '.agents', 'node_modules', 'test', 'scripts', 'tmp', 'dist-bundle']);
const ALLOWED_MANIFEST_FIELDS = new Set(['name', 'displayName', 'version', 'description', 'logo', 'author', 'homepage', 'repository', 'suggestedPrompts', 'disabled']);
const REQUIRED_SRC_MODULES = [
  'core/config.mjs', 'core/paths.mjs', 'core/clean.mjs', 'core/workspace.mjs', 'core/jsonl.mjs', 'core/probe.mjs', 'core/budget.mjs', 'core/sqlite.mjs',
  'index/db.mjs', 'index/catalog.mjs', 'index/sync.mjs',
  'search/synonyms.mjs', 'search/tokenizer.mjs', 'search/regex-guard.mjs', 'search/regex-worker.mjs', 'search/rank.mjs', 'search/fts.mjs', 'search/read.mjs',
  'semantic/provider.mjs', 'semantic/query-cache.mjs', 'semantic/vector.mjs', 'semantic/hybrid.mjs', 'semantic/warmup.mjs',
  'guard/state.mjs', 'guard/notify.mjs', 'guard/rehydrate.mjs', 'guard/cli.mjs',
  'mcp/tools.mjs', 'mcp/server.mjs',
];

const normPath = p => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
const lstatOrNull = (p, opts) => { try { return lstatSync(p, opts); } catch (e) { if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return null; throw e; } };
const hasForbiddenSuffix = (name) => hasForbiddenArtifactName(name, { includeLogs: true });
const matchesIdentity = (p, id) => { const s = id && lstatOrNull(p, { bigint: true }); return Boolean(s && !s.isSymbolicLink() && s.isDirectory() && s.dev === id.dev && s.ino === id.ino); };

export function getDefaultTargetDir(home = homedir()) {
  return join(home, '.gemini', 'config', 'plugins', PLUGIN_ID);
}

export function checkNodeEnvironment(opts = {}) {
  const versions = Object.hasOwn(opts, 'versions') ? opts.versions : process.versions;
  const errors = [];
  const rawVersion = String(versions?.node || '');
  const [major, minor] = rawVersion.split('.').map(Number);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || major < 22 || (major === 22 && minor < 17)) {
    errors.push(`Node.js >= 22.17.0 is required (detected: ${rawVersion || 'unknown'}).`);
  }
  let fts5Supported = false;
  let autoVacuumIncrementalSupported = false;
  let sqliteMod = Object.hasOwn(opts, 'sqlite') ? opts.sqlite : null;
  if (!sqliteMod) {
    try { sqliteMod = require('node:sqlite'); } catch (err) { errors.push(`Built-in node:sqlite required (${err?.message || err}).`); }
  }
  if (sqliteMod?.DatabaseSync) {
    let db = null;
    try {
      db = new sqliteMod.DatabaseSync(':memory:');
      db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
      const av = db.prepare('PRAGMA auto_vacuum').get();
      autoVacuumIncrementalSupported = Number(av?.auto_vacuum) === 2;
      if (!autoVacuumIncrementalSupported) errors.push('SQLite PRAGMA auto_vacuum = INCREMENTAL is required.');
      db.exec("CREATE VIRTUAL TABLE __probe USING fts5(c, tokenize='unicode61', content='', contentless_delete=1);");
      db.exec("INSERT INTO __probe(rowid, c) VALUES (1, 'ok'); DELETE FROM __probe WHERE rowid = 1;");
      fts5Supported = true;
    } catch (err) {
      errors.push(`SQLite FTS5 contentless_delete=1 probe failed: ${err?.message || err}`);
    } finally {
      if (db && db.isOpen !== false && typeof db.close === 'function') db.close();
    }
  } else if (sqliteMod) {
    errors.push('node:sqlite must export DatabaseSync.');
  }
  return { ok: errors.length === 0, nodeVersion: rawVersion, fts5Supported, autoVacuumIncrementalSupported, errors };
}

function readStrictRegularJson(filePath, label) {
  const st = lstatOrNull(filePath);
  if (!st || st.isSymbolicLink() || !st.isFile()) throw new Error(`${label} must be a regular non-symlink file: "${filePath}"`);
  if (st.size >= MAX_MANIFEST_BYTES) throw new Error(`${label} exceeds ${MAX_MANIFEST_BYTES} bytes.`);
  const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${label} must be a JSON object.`);
  return { parsed, size: st.size };
}

export function validatePluginPayloads(rootDir) {
  const { parsed: manifest, size } = readStrictRegularJson(join(rootDir, 'plugin.json'), 'plugin.json');
  if (manifest.name !== PLUGIN_ID) throw new Error(`plugin.json name must be "${PLUGIN_ID}".`);
  for (const key of Object.keys(manifest)) {
    if (!ALLOWED_MANIFEST_FIELDS.has(key)) throw new Error(`plugin.json contains unsupported field "${key}".`);
  }
  const { parsed: mcpCfg } = readStrictRegularJson(join(rootDir, 'mcp_config.json'), 'mcp_config.json');
  const ctx = mcpCfg?.mcpServers?.ctx;
  if (!ctx || ctx.command !== 'node' || !Array.isArray(ctx.args) || ctx.args.length !== 1 || ctx.args[0] !== '${PLUGIN_ROOT}/src/mcp/server.mjs') {
    throw new Error('mcp_config.json must define mcpServers.ctx with "${PLUGIN_ROOT}/src/mcp/server.mjs".');
  }
  const toolKeys = ctx.tools && typeof ctx.tools === 'object' && !Array.isArray(ctx.tools) ? Object.keys(ctx.tools) : [];
  if (toolKeys.length !== 4) {
    throw new Error(`mcp_config.json tools (${toolKeys.join(',')}) must declare exactly the 4 ctx_* tools.`);
  }
  for (const [tool, expectedEager] of [['ctx_sessions', false], ['ctx_search', true], ['ctx_read', true], ['ctx_timeline', false]]) {
    if (ctx.tools?.[tool]?.eager !== expectedEager) {
      throw new Error(`mcp_config.json tool "${tool}" must set "eager": ${expectedEager}.`);
    }
  }
  const { parsed: hooks } = readStrictRegularJson(join(rootDir, 'hooks.json'), 'hooks.json');
  const preInv = hooks?.[PLUGIN_ID]?.PreInvocation;
  if (!Array.isArray(preInv) || preInv.length === 0) throw new Error('hooks.json must define agy-context.PreInvocation.');
  for (const h of preInv) {
    const rawCmd = String(h?.command || '').trim();
    let cmdFile = rawCmd.replace(/^node\s+/, '').split(/\s+/)[0];
    if (cmdFile === '-e' || cmdFile === '--eval') {
      if (/['"]\.['"]|\bprocess\.cwd\s*\(/.test(rawCmd)) {
        throw new Error('hooks.json command must not contain workspace "." or process.cwd() fallback.');
      }
      const hasRoots = /\[\s*process\.env\.AGY_PLUGIN_ROOT\s*,\s*process\.env\.PLUGIN_ROOT\b[^\]]*\]\s*\.filter\s*\([^)]*\bisAbsolute\s*\(/.test(rawCmd);
      const hasCli = /(?:'src'\s*,\s*'guard'\s*,\s*'cli\.mjs'|src[\\/]+guard[\\/]+cli\.mjs)/.test(rawCmd);
      cmdFile = hasRoots && hasCli ? join('src', 'guard', 'cli.mjs') : '';
    }
    const hStat = cmdFile ? lstatOrNull(resolve(rootDir, cmdFile)) : null;
    if (!cmdFile || !hStat || hStat.isSymbolicLink() || !hStat.isFile()) {
      throw new Error(`hooks.json command target missing: "${cmdFile || rawCmd}"`);
    }
  }
  const rulesPath = join(rootDir, 'rules', 'AGENTS.md');
  const rulesStat = lstatOrNull(rulesPath);
  if (!rulesStat || rulesStat.isSymbolicLink() || !rulesStat.isFile()) throw new Error('Missing regular rules/AGENTS.md.');
  if (/^\s*---(?:\r?\n|$)/.test(readFileSync(rulesPath, 'utf8'))) throw new Error('rules/AGENTS.md must not have YAML frontmatter.');

  const skillPath = join(rootDir, 'skills', 'context-recovery', 'SKILL.md');
  const skillStat = lstatOrNull(skillPath);
  if (!skillStat || skillStat.isSymbolicLink() || !skillStat.isFile()) throw new Error('Missing regular skills/context-recovery/SKILL.md.');
  const fm = readFileSync(skillPath, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fm || !/^name:\s*context-recovery\s*$/m.test(fm[1]) || !/^description:\s*\S/m.test(fm[1])) {
    throw new Error('skills/context-recovery/SKILL.md must have YAML frontmatter with name and description.');
  }
  return { manifest, size };
}

function assertTargetOwnership(dirPath, expected) {
  const st = lstatOrNull(dirPath, { bigint: true });
  if (!st) {
    if (expected) throw new Error(`Target directory disappeared: "${dirPath}"`);
    return null;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`Unsafe target directory: "${dirPath}"`);
  if (expected && (st.dev !== expected.dev || st.ino !== expected.ino)) throw new Error(`Directory identity mismatch at "${dirPath}"`);
  if (lstatOrNull(join(dirPath, '.git'))) throw new Error(`Refusing to overwrite .git directory: "${dirPath}"`);
  if (readdirSync(dirPath).length > 0) {
    const { parsed } = readStrictRegularJson(join(dirPath, 'plugin.json'), 'existing plugin.json');
    if (parsed.name !== PLUGIN_ID) throw new Error(`Existing directory does not belong to ${PLUGIN_ID}.`);
  }
  return { dev: st.dev, ino: st.ino };
}

function assertSafeTargetDir(targetDir, repoRoot) {
  if (typeof targetDir !== 'string' || !targetDir.trim()) throw new Error('Target directory must be non-empty.');
  const resolved = resolve(targetDir);
  const normTarget = normPath(resolved);
  const resolvedRepo = resolve(repoRoot);
  const resolvedHome = resolve(homedir());
  const root = parse(resolved).root;
  if (normTarget === normPath(root) || normPath(dirname(resolved)) === normPath(root)) throw new Error(`Refusing root/top-level path: "${resolved}"`);
  if (normTarget === normPath(resolvedHome) || normTarget === normPath(tmpdir())) throw new Error(`Refusing home/tmp root: "${resolved}"`);
  const protectedDirs = ['.gemini', '.gemini/config', '.gemini/config/plugins', '.gemini/antigravity', '.gemini/antigravity/plugin_data', '.gemini/antigravity/brain']
    .map(rel => normPath(join(resolvedHome, rel)));
  if (protectedDirs.includes(normTarget)) throw new Error(`Refusing shared Antigravity directory: "${resolved}"`);
  if (pathsOverlap(resolved, resolvedRepo)) {
    throw new Error(`Refusing repository path or ancestor/descendant: "${resolved}"`);
  }
  assertTargetOwnership(resolved);
  return resolved;
}

function copyTreeStrict(srcPath, destPath, label) {
  const st = lstatSync(srcPath, { bigint: true });
  if (st.isSymbolicLink()) throw new Error(`Refusing symlink in payload: "${label}"`);
  if (st.isDirectory()) {
    mkdirSync(destPath, { recursive: true });
    for (const name of readdirSync(srcPath)) {
      if (SKIPPED_NESTED_FILES.has(name)) continue;
      if (FORBIDDEN_NESTED_DIRS.has(name)) throw new Error(`Refusing non-runtime directory: "${label}/${name}"`);
      if (hasForbiddenSuffix(name)) throw new Error(`Refusing non-runtime file: "${label}/${name}"`);
      copyTreeStrict(join(srcPath, name), join(destPath, name), `${label}/${name}`);
    }
    return;
  }
  if (!st.isFile() || hasForbiddenSuffix(label)) throw new Error(`Unsupported file in payload: "${label}"`);
  const rFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
  const srcFd = openSync(srcPath, rFlags);
  try {
    const fdStat = fstatSync(srcFd, { bigint: true });
    if (!fdStat.isFile() || fdStat.dev !== st.dev || fdStat.ino !== st.ino) throw new Error(`Changed file during copy: "${label}"`);
    mkdirSync(dirname(destPath), { recursive: true });
    const wFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0);
    const destFd = openSync(destPath, wFlags, Number(st.mode & 0o777n) || 0o644);
    try {
      const buf = Buffer.allocUnsafe(65536);
      let off = 0;
      while (true) {
        const n = readSync(srcFd, buf, 0, buf.length, off);
        if (n === 0) break;
        for (let w = 0; w < n; ) w += writeSync(destFd, buf, w, n - w);
        off += n;
      }
    } finally { closeSync(destFd); }
  } finally { closeSync(srcFd); }
}

function verifyInstalledPayload(targetRoot) {
  const verified = validatePluginPayloads(targetRoot);
  for (const rel of ['package.json', 'assets/logo.svg', ...REQUIRED_SRC_MODULES.map(m => join('src', m))]) {
    const st = lstatOrNull(join(targetRoot, rel));
    if (!st || st.isSymbolicLink() || !st.isFile()) throw new Error(`Missing installed runtime file: "${rel}"`);
  }
  return verified;
}

export function findLegacyPluginDirs(pluginsParentDir, repoRoot) {
  const found = [];
  for (const legacyId of LEGACY_PLUGINS) {
    const dir = resolve(pluginsParentDir, legacyId);
    const st = lstatOrNull(dir);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) continue;
    if (lstatOrNull(join(dir, '.git')) || pathsOverlap(dir, repoRoot)) continue;
    const mPath = join(dir, 'plugin.json');
    const mSt = lstatOrNull(mPath);
    if (!mSt || mSt.isSymbolicLink() || !mSt.isFile()) continue;
    try {
      const parsed = JSON.parse(readFileSync(mPath, 'utf8'));
      if (parsed?.name === legacyId) found.push(dir);
    } catch (err) {
      if (err?.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
    }
  }
  return found;
}

export function retireLegacyPlugins(pluginsParentDir, repoRoot, opts = {}) {
  const retired = [];
  const dataCands = collectCandidateDataDirs(opts?.dataDir === undefined ? resolveDataDir({ env: opts?.env }) : opts.dataDir, opts?.env);
  const brainCands = collectCandidateBrainRoots({ env: opts?.env }).map((b) => b.dir);
  for (const dir of findLegacyPluginDirs(pluginsParentDir, repoRoot)) {
    const overlapCand = [...dataCands, ...brainCands].find(cand => pathsOverlap(dir, cand));
    if (overlapCand) {
      if (Array.isArray(opts?.skippedOut)) opts.skippedOut.push({ dir, dataDir: overlapCand });
      continue;
    }
    try {
      rmSync(dir, { recursive: true, force: true });
      retired.push(dir);
    } catch (err) {
      if (Array.isArray(opts?.failedOut)) opts.failedOut.push({ dir, error: err?.message || String(err) });
      else throw err;
    }
  }
  return retired;
}

export function installPlugin({
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  targetDir = getDefaultTargetDir(),
  retireLegacy = false,
  dataDir,
  env = process.env,
  envCheckOpts = {},
} = {}) {
  const envCheck = checkNodeEnvironment(envCheckOpts);
  if (!envCheck.ok) throw new Error(`Environment check failed:\n- ${envCheck.errors.join('\n- ')}`);

  const resolvedRepo = resolve(repoRoot);
  const resolvedTarget = assertSafeTargetDir(targetDir, resolvedRepo);
  const effectiveDataDir = dataDir === undefined ? resolveDataDir({ env }) : dataDir;
  for (const cand of collectCandidateDataDirs(effectiveDataDir, env)) {
    if (pathsOverlap(resolvedTarget, cand)) {
      throw new Error(`Refusing to install/upgrade plugin directory "${resolvedTarget}" because plugin data directory "${cand}" overlaps it.`);
    }
  }
  for (const br of collectCandidateBrainRoots({ env })) {
    if (pathsOverlap(resolvedTarget, br.dir)) {
      throw new Error(`Refusing to install/upgrade plugin directory "${resolvedTarget}" because brain directory "${br.dir}" overlaps it.`);
    }
  }
  validatePluginPayloads(resolvedRepo);

  const entries = [...REQUIRED_RUNTIME_ENTRIES, ...OPTIONAL_RUNTIME_ENTRIES].filter(e => {
    const exists = Boolean(lstatOrNull(join(resolvedRepo, e)));
    if (!exists && REQUIRED_RUNTIME_ENTRIES.includes(e)) throw new Error(`Missing required runtime entry: "${e}"`);
    return exists;
  });

  const parentDir = dirname(resolvedTarget);
  mkdirSync(parentDir, { recursive: true });
  const stagingDir = mkdtempSync(join(parentDir, `.tmp-install-${process.pid}-`));
  const stStat = lstatSync(stagingDir, { bigint: true });
  const stagingId = { dev: stStat.dev, ino: stStat.ino };
  let backupDir = null;

  try {
    for (const entry of entries) copyTreeStrict(join(resolvedRepo, entry), join(stagingDir, entry), entry);
    verifyInstalledPayload(stagingDir);
    if (!matchesIdentity(stagingDir, stagingId)) throw new Error('Staging directory identity changed.');

    const existingId = assertTargetOwnership(resolvedTarget);
    if (existingId) {
      backupDir = join(parentDir, `.tmp-backup-${process.pid}-${Date.now()}`);
      renameSync(resolvedTarget, backupDir);
    }

    let verified;
    let swapped = false;
    try {
      if (backupDir) assertTargetOwnership(backupDir, existingId);
      renameSync(stagingDir, resolvedTarget);
      swapped = true;
      if (!matchesIdentity(resolvedTarget, stagingId)) throw new Error('Post-swap directory identity mismatch.');
      verified = verifyInstalledPayload(resolvedTarget);
    } catch (err) {
      if (swapped && matchesIdentity(resolvedTarget, stagingId)) rmSync(resolvedTarget, { recursive: true, force: true });
      if (backupDir && matchesIdentity(backupDir, existingId) && !lstatOrNull(resolvedTarget)) renameSync(backupDir, resolvedTarget);
      throw err;
    }

    const legacyWarnings = [];
    if (backupDir && matchesIdentity(backupDir, existingId)) {
      try {
        rmSync(backupDir, { recursive: true, force: true });
      } catch (err) {
        legacyWarnings.push(`Installed successfully, but failed to clean up backup directory "${backupDir}": ${err?.message || err}`);
      }
    }
    const skippedLegacyDirs = [];
    const failedLegacyDirs = [];
    const retiredLegacyDirs = retireLegacy
      ? retireLegacyPlugins(parentDir, resolvedRepo, { dataDir: effectiveDataDir, env, skippedOut: skippedLegacyDirs, failedOut: failedLegacyDirs })
      : [];
    for (const item of skippedLegacyDirs) {
      legacyWarnings.push(`Skipped retiring legacy plugin directory "${item.dir}" because protected directory "${item.dataDir}" overlaps it.`);
    }
    for (const item of failedLegacyDirs) {
      legacyWarnings.push(`Installed successfully, but failed to retire legacy plugin directory "${item.dir}": ${item.error}`);
    }
    if (!retireLegacy) {
      for (const dir of findLegacyPluginDirs(parentDir, resolvedRepo)) {
        legacyWarnings.push(`Legacy plugin directory detected at "${dir}" — stale hook/tool definitions may overlap with agy-context. Re-run with --retire-legacy to remove safely.`);
      }
    }
    return { targetDir: resolvedTarget, manifest: verified.manifest, manifestBytes: verified.size, copiedEntries: entries, retiredLegacyDirs, legacyWarnings };
  } finally {
    if (matchesIdentity(stagingDir, stagingId)) rmSync(stagingDir, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  let targetDir = getDefaultTargetDir();
  let retireLegacy = false;
  let doctor = false;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') help = true;
    else if (arg === '--retire-legacy') retireLegacy = true;
    else if (arg === '--doctor') doctor = true;
    else if (arg === '--target-dir' || arg.startsWith('--target-dir=')) {
      const val = arg === '--target-dir' ? argv[++i] : arg.slice('--target-dir='.length);
      if (!val || val.startsWith('-')) throw new Error('Option --target-dir requires a directory path.');
      targetDir = val;
    } else throw new Error(`Unknown option: ${arg}`);
  }
  return { targetDir, retireLegacy, doctor, help };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try { return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (isMainModule()) {
  try {
    const { targetDir, retireLegacy, doctor, help } = parseCliArgs(process.argv.slice(2));
    if (help) {
      console.log(`Usage: node scripts/install.mjs [--target-dir <dir>] [--retire-legacy] [--doctor]`);
      process.exit(0);
    }
    if (doctor) {
      const { runDoctor } = await import('../src/mcp/server.mjs');
      const report = runDoctor();
      console.log(JSON.stringify(report, null, 2));
      process.exit(report.ok ? 0 : 1);
    }
    const result = installPlugin({ targetDir, retireLegacy });
    console.log(`Installed ${result.manifest.name}@${result.manifest.version} -> ${result.targetDir}`);
    if (result.retiredLegacyDirs.length > 0) console.log(`Retired legacy plugins: ${result.retiredLegacyDirs.join(', ')}`);
    for (const warning of result.legacyWarnings) console.warn(`Warning: ${warning}`);
  } catch (err) {
    console.error(`Install failed: ${err?.message || err}`);
    process.exit(1);
  }
}

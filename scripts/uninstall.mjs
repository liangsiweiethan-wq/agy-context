#!/usr/bin/env node
import {
  accessSync,
  constants as fsConstants,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLUGIN_ID } from '../src/core/config.mjs';
import { assertDataOutsideBrainDirs, collectCandidateBrainRoots, collectCandidateDataDirs, pathsOverlap, resolveDataDir } from '../src/core/paths.mjs';
import { findNonDirAncestor } from '../src/core/sqlite.mjs';

function isPurgeableDbArtifact(name) {
  const lower = String(name || '').toLowerCase();
  return (
    lower === 'index.sqlite'
    || lower === 'guard.sqlite'
    || lower.startsWith('index.sqlite-')
    || lower.startsWith('index.sqlite.')
    || lower.startsWith('guard.sqlite-')
    || lower.startsWith('guard.sqlite.')
  );
}

function normalizePathForCompare(targetPath) {
  const resolved = resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function getDefaultTargetDir(home = homedir()) {
  return join(home, '.gemini', 'config', 'plugins', PLUGIN_ID);
}

function lstatOrNull(targetPath) {
  try {
    return lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      if (findNonDirAncestor(targetPath)) {
        throw new Error(`Invalid path (ancestor is not a directory): "${targetPath}"`);
      }
      return null;
    }
    if (err && err.code === 'ENOTDIR') {
      throw new Error(`Invalid path (ancestor is not a directory): "${targetPath}"`);
    }
    throw err;
  }
}

export function assertSafeRemovalPath(
  rawPath,
  { explicit = false, kind = 'target', label = 'target directory', repoRoot } = {},
) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error(`Refusing to remove empty ${label}.`);
  }
  const resolved = resolve(rawPath);
  const normResolved = normalizePathForCompare(resolved);
  const root = parse(resolved).root;
  const resolvedHome = resolve(homedir());
  const resolvedTmp = resolve(tmpdir());
  const resolvedRepo = repoRoot ? resolve(repoRoot) : null;

  if (
    normResolved === normalizePathForCompare(root) ||
    normalizePathForCompare(dirname(resolved)) === normalizePathForCompare(root)
  ) {
    throw new Error(`Refusing to remove root or top-level system path for ${label}: "${resolved}"`);
  }
  if (
    normResolved === normalizePathForCompare(resolvedHome) ||
    normResolved === normalizePathForCompare(resolvedTmp)
  ) {
    throw new Error(`Refusing to remove home or temp root directory for ${label}: "${resolved}"`);
  }
  const protectedDirs = [
    join(resolvedHome, '.gemini'),
    join(resolvedHome, '.gemini', 'config'),
    join(resolvedHome, '.gemini', 'config', 'plugins'),
    join(resolvedHome, '.gemini', 'antigravity'),
    join(resolvedHome, '.gemini', 'antigravity', 'plugin_data'),
    join(resolvedHome, '.gemini', 'antigravity', 'brain'),
  ];
  if (protectedDirs.some(dir => normalizePathForCompare(dir) === normResolved)) {
    throw new Error(`Refusing to remove shared Antigravity directory for ${label}: "${resolved}"`);
  }
  if (resolvedRepo && pathsOverlap(resolved, resolvedRepo)) {
    throw new Error(`Refusing to remove repository, its subdirectory, or its ancestor for ${label}: "${resolved}"`);
  }
  const base = process.platform === 'win32' ? basename(resolved).toLowerCase() : basename(resolved);
  if (!explicit && base !== PLUGIN_ID) {
    throw new Error(`Refusing to remove ${label} "${resolved}": basename must be "${PLUGIN_ID}" unless explicitly specified.`);
  }

  const st = lstatOrNull(resolved);
  if (st) {
    if (st.isSymbolicLink()) throw new Error(`Refusing to remove symlink ${label}: "${resolved}"`);
    if (!st.isDirectory()) throw new Error(`Refusing to remove non-directory ${label}: "${resolved}"`);
    if (kind === 'target') {
      if (lstatOrNull(join(resolved, '.git'))) {
        throw new Error(`Refusing to remove ${label} "${resolved}": directory contains .git repository metadata.`);
      }
      const manifestPath = join(resolved, 'plugin.json');
      const mSt = lstatOrNull(manifestPath);
      let manifestName = '';
      let manifestErr = '';
      if (mSt && mSt.isFile() && !mSt.isSymbolicLink()) {
        try {
          manifestName = String(JSON.parse(readFileSync(manifestPath, 'utf8'))?.name || '');
        } catch (err) {
          manifestErr = ` (${err?.message || err})`;
        }
      }
      if (manifestName !== PLUGIN_ID) {
        throw new Error(`Refusing to remove ${label} "${resolved}": missing matching ${PLUGIN_ID} plugin.json manifest${manifestErr}.`);
      }
    }
  }
  return resolved;
}

function purgeDataDirSafely(resolvedData, { purgeData, purgeLocalOverride }) {
  const st = lstatOrNull(resolvedData);
  if (!st) return { dataRemoved: false, removedLocalOverride: false };
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing to purge unsafe plugin data path: "${resolvedData}"`);
  }

  let removedLocalOverride = false;
  if (purgeData) {
    for (const entry of readdirSync(resolvedData)) {
      if (!isPurgeableDbArtifact(entry)) continue;
      const entryPath = join(resolvedData, entry);
      const entryStat = lstatOrNull(entryPath);
      if (entryStat && !entryStat.isSymbolicLink() && entryStat.isFile()) {
        unlinkSync(entryPath);
      }
    }
  }

  if (purgeLocalOverride) {
    const localPath = join(resolvedData, 'reanchor.local.md');
    const localStat = lstatOrNull(localPath);
    if (localStat && !localStat.isSymbolicLink() && localStat.isFile()) {
      unlinkSync(localPath);
      removedLocalOverride = true;
    }
  }

  if (readdirSync(resolvedData).length === 0) {
    rmdirSync(resolvedData);
    return { dataRemoved: true, removedLocalOverride };
  }
  return { dataRemoved: false, removedLocalOverride };
}

export function uninstallPlugin({
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  targetDir = getDefaultTargetDir(),
  explicitTargetDir = false,
  dataDir,
  explicitDataDir = false,
  purgeData = false,
  purgeLocalOverride = false,
  env = process.env,
} = {}) {
  const effectiveDataDir = dataDir === undefined ? resolveDataDir({ env }) : dataDir;
  const resolvedTarget = assertSafeRemovalPath(targetDir, {
    explicit: explicitTargetDir,
    kind: 'target',
    label: 'plugin directory',
    repoRoot,
  });

  const needsDataCleanup = purgeData || purgeLocalOverride;
  const resolvedData = needsDataCleanup
    ? assertSafeRemovalPath(effectiveDataDir, {
        explicit: explicitDataDir,
        kind: 'data',
        label: 'plugin data directory',
        repoRoot,
      })
    : resolve(effectiveDataDir);
  for (const cand of collectCandidateDataDirs(resolvedData, env)) {
    if (pathsOverlap(resolvedTarget, cand)) {
      throw new Error(`Refusing to uninstall plugin directory "${resolvedTarget}" because plugin data directory "${cand}" overlaps it.`);
    }
  }
  const brainRoots = collectCandidateBrainRoots({ env });
  for (const br of brainRoots) {
    if (pathsOverlap(resolvedTarget, br.dir)) {
      throw new Error(`Refusing to uninstall plugin directory "${resolvedTarget}" because brain directory "${br.dir}" overlaps it.`);
    }
  }
  if (needsDataCleanup) {
    assertDataOutsideBrainDirs(resolvedData, brainRoots);
    const dataSt = lstatOrNull(resolvedData);
    if (dataSt) {
      if (dataSt.isSymbolicLink() || !dataSt.isDirectory()) {
        throw new Error(`Refusing to purge unsafe plugin data path: "${resolvedData}"`);
      }
      accessSync(resolvedData, fsConstants.R_OK | fsConstants.W_OK | (process.platform === 'win32' ? 0 : fsConstants.X_OK));
    }
  }

  let targetRemoved = false;
  if (lstatOrNull(resolvedTarget)) {
    rmSync(resolvedTarget, { recursive: true, force: true });
    targetRemoved = true;
  }

  let purgeRes = { dataRemoved: false, removedLocalOverride: false };
  if (needsDataCleanup) {
    try {
      purgeRes = purgeDataDirSafely(resolvedData, { purgeData, purgeLocalOverride });
    } catch (err) {
      const prefix = targetRemoved ? `Plugin directory "${resolvedTarget}" was removed` : `Plugin directory "${resolvedTarget}" was not present`;
      throw new Error(`${prefix}, but purging data at "${resolvedData}" failed (${err?.message || err}).`);
    }
  }

  return {
    targetDir: resolvedTarget,
    targetRemoved,
    dataDir: resolvedData,
    purgeData,
    purgeLocalOverride,
    dataRemoved: purgeRes.dataRemoved,
    removedLocalOverride: purgeRes.removedLocalOverride,
  };
}

function parseCliArgs(argv) {
  let targetDir = getDefaultTargetDir();
  let explicitTargetDir = false;
  let dataDir = resolveDataDir();
  let explicitDataDir = false;
  let purgeData = false;
  let purgeLocalOverride = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') help = true;
    else if (arg === '--purge-data') purgeData = true;
    else if (arg === '--purge-local-override') purgeLocalOverride = true;
    else if (arg === '--target-dir' || arg.startsWith('--target-dir=')) {
      const val = arg === '--target-dir' ? argv[++i] : arg.slice('--target-dir='.length);
      if (!val || val.startsWith('-')) throw new Error('Option --target-dir requires a directory path.');
      targetDir = val;
      explicitTargetDir = true;
    } else if (arg === '--data-dir' || arg.startsWith('--data-dir=')) {
      const val = arg === '--data-dir' ? argv[++i] : arg.slice('--data-dir='.length);
      if (!val || val.startsWith('-')) throw new Error('Option --data-dir requires a directory path.');
      dataDir = val;
      explicitDataDir = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { targetDir, explicitTargetDir, dataDir, explicitDataDir, purgeData, purgeLocalOverride, help };
}

function printHelp() {
  console.log([
    `Uninstall ${PLUGIN_ID} and optionally purge its SQLite databases.`,
    '',
    'Usage:',
    '  node scripts/uninstall.mjs [--target-dir <dir>] [--data-dir <dir>] [--purge-data] [--purge-local-override]',
    '',
    'Options:',
    `  --target-dir <dir>      Plugin directory to remove (default: ${getDefaultTargetDir()})`,
    `  --data-dir <dir>        Plugin data directory (default: ${resolveDataDir()})`,
    '  --purge-data            Delete index.sqlite* and guard.sqlite* (preserves reanchor.local.md)',
    '  --purge-local-override  Also delete reanchor.local.md when purging data',
    '  -h, --help              Show this help message',
  ].join('\n'));
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      printHelp();
      process.exit(0);
    }
    const res = uninstallPlugin(opts);
    console.log(res.targetRemoved ? `Removed plugin directory: ${res.targetDir}` : `Plugin directory not found: ${res.targetDir}`);
    if (res.purgeData || res.purgeLocalOverride) {
      console.log(res.dataRemoved ? `Removed empty plugin data directory: ${res.dataDir}` : `Cleaned requested data files under: ${res.dataDir}`);
    } else {
      console.log(`Preserved plugin data directory: ${res.dataDir}`);
    }
  } catch (err) {
    console.error(`Uninstall failed: ${err?.message || err}`);
    process.exit(1);
  }
}

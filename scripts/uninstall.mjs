#!/usr/bin/env node
import {
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  unlinkSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PLUGIN_ID, resolveDataDir } from '../src/paths.mjs';

const CACHE_FILE_SUFFIXES = ['.sqlite', '.sqlite-wal', '.sqlite-shm'];

function isCacheDatabaseFile(name) {
  const lower = String(name || '').toLowerCase();
  return CACHE_FILE_SUFFIXES.some(ext => lower.endsWith(ext));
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
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function isSameOrAncestor(candidateDir, childDir) {
  const normCandidate = normalizePathForCompare(candidateDir);
  const normChild = normalizePathForCompare(childDir);
  const rel = relative(normCandidate, normChild);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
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

  if (resolvedRepo && (isSameOrAncestor(resolved, resolvedRepo) || isSameOrAncestor(resolvedRepo, resolved))) {
    throw new Error(
      `Refusing to remove repository, its subdirectory, or its ancestor for ${label}: "${resolved}"`,
    );
  }
  const base = process.platform === 'win32' ? basename(resolved).toLowerCase() : basename(resolved);
  if (!explicit && base !== PLUGIN_ID) {
    throw new Error(
      `Refusing to remove ${label} "${resolved}": basename must be "${PLUGIN_ID}" unless explicitly specified.`,
    );
  }

  const st = lstatOrNull(resolved);
  if (st) {
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to remove symlink ${label}: "${resolved}"`);
    }
    if (!st.isDirectory()) {
      throw new Error(`Refusing to remove non-directory ${label}: "${resolved}"`);
    }
    if (kind === 'target') {
      if (lstatOrNull(join(resolved, '.git'))) {
        throw new Error(`Refusing to remove ${label} "${resolved}": directory contains .git repository metadata.`);
      }
      const manifestPath = join(resolved, 'plugin.json');
      const mSt = lstatOrNull(manifestPath);
      let manifestName = '';
      if (mSt && mSt.isFile() && !mSt.isSymbolicLink()) {
        try {
          manifestName = String(JSON.parse(readFileSync(manifestPath, 'utf8'))?.name || '');
        } catch {}
      }
      if (manifestName !== PLUGIN_ID) {
        throw new Error(
          `Refusing to remove ${label} "${resolved}": missing matching ${PLUGIN_ID} plugin.json ownership manifest.`,
        );
      }
    }
  }
  return resolved;
}

function removeTargetDir(resolvedPath) {
  const st = lstatOrNull(resolvedPath);
  if (!st) return false;
  rmSync(resolvedPath, { recursive: true, force: true });
  return true;
}

function purgeDataDirSafely(resolvedData) {
  const st = lstatOrNull(resolvedData);
  if (!st) return false;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`Refusing to purge unsafe plugin data path: "${resolvedData}"`);
  }

  const cacheDir = join(resolvedData, 'cache');
  const cacheStat = lstatOrNull(cacheDir);
  if (cacheStat) {
    if (cacheStat.isSymbolicLink() || !cacheStat.isDirectory()) {
      throw new Error(`Refusing to purge unsafe cache directory path: "${cacheDir}"`);
    }
    for (const entry of readdirSync(cacheDir)) {
      if (!isCacheDatabaseFile(entry)) continue;
      const entryPath = join(cacheDir, entry);
      const entryStat = lstatOrNull(entryPath);
      if (entryStat && !entryStat.isSymbolicLink() && entryStat.isFile()) {
        unlinkSync(entryPath);
      }
    }
    if (readdirSync(cacheDir).length === 0) {
      rmdirSync(cacheDir);
    }
  }

  if (readdirSync(resolvedData).length === 0) {
    rmdirSync(resolvedData);
    return true;
  }
  return false;
}

export function uninstallPlugin({
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  targetDir = getDefaultTargetDir(),
  explicitTargetDir = false,
  dataDir,
  explicitDataDir = false,
  purgeData = false,
  env = process.env,
} = {}) {
  const effectiveDataDir = dataDir === undefined ? resolveDataDir({ env }) : dataDir;
  const resolvedTarget = assertSafeRemovalPath(targetDir, {
    explicit: explicitTargetDir,
    kind: 'target',
    label: 'plugin directory',
    repoRoot,
  });

  const resolvedData = purgeData
    ? assertSafeRemovalPath(effectiveDataDir, {
        explicit: explicitDataDir,
        kind: 'data',
        label: 'plugin data directory',
        repoRoot,
      })
    : resolve(effectiveDataDir);

  const targetRemoved = removeTargetDir(resolvedTarget);
  const dataRemoved = purgeData ? purgeDataDirSafely(resolvedData) : false;

  return {
    targetDir: resolvedTarget,
    targetRemoved,
    dataDir: resolvedData,
    purgeData,
    dataRemoved,
  };
}

function parseCliArgs(argv) {
  let targetDir = getDefaultTargetDir();
  let explicitTargetDir = false;
  let dataDir = resolveDataDir();
  let explicitDataDir = false;
  let purgeData = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--purge-data') {
      purgeData = true;
    } else if (arg === '--target-dir') {
      const val = argv[i + 1];
      if (!val || val.startsWith('-')) {
        throw new Error('Option --target-dir requires a directory path.');
      }
      targetDir = val;
      explicitTargetDir = true;
      i += 1;
    } else if (arg.startsWith('--target-dir=')) {
      const val = arg.slice('--target-dir='.length);
      if (!val) {
        throw new Error('Option --target-dir requires a directory path.');
      }
      targetDir = val;
      explicitTargetDir = true;
    } else if (arg === '--data-dir') {
      const val = argv[i + 1];
      if (!val || val.startsWith('-')) {
        throw new Error('Option --data-dir requires a directory path.');
      }
      dataDir = val;
      explicitDataDir = true;
      i += 1;
    } else if (arg.startsWith('--data-dir=')) {
      const val = arg.slice('--data-dir='.length);
      if (!val) {
        throw new Error('Option --data-dir requires a directory path.');
      }
      dataDir = val;
      explicitDataDir = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { targetDir, explicitTargetDir, dataDir, explicitDataDir, purgeData, help };
}

function printHelp() {
  console.log([
    `Uninstall ${PLUGIN_ID} and optionally purge its SQLite FTS5 cache.`,
    '',
    'Usage:',
    '  node scripts/uninstall.mjs [--target-dir <dir>] [--data-dir <dir>] [--purge-data]',
    '',
    'Options:',
    `  --target-dir <dir>  Plugin directory to remove (default: ${getDefaultTargetDir()})`,
    `  --data-dir <dir>    Plugin data directory for --purge-data (default: ${resolveDataDir()})`,
    '  --purge-data        Remove cached SQLite FTS5 files under cache/ (and empty cache/data dirs)',
    '  -h, --help          Show this help message',
  ].join('\n'));
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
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
    if (res.targetRemoved) {
      console.log(`Removed plugin directory: ${res.targetDir}`);
    } else {
      console.log(`Plugin directory not found (already removed): ${res.targetDir}`);
    }

    if (res.purgeData) {
      if (res.dataRemoved) {
        console.log(`Removed plugin data directory: ${res.dataDir}`);
      } else {
        console.log(`Cleared SQLite cache entries under: ${res.dataDir}`);
      }
    } else {
      console.log(`Preserved plugin data directory: ${res.dataDir} (pass --purge-data to remove).`);
    }
  } catch (err) {
    console.error(`Uninstall failed: ${err?.message || err}`);
    process.exit(1);
  }
}

#!/usr/bin/env node
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PLUGIN_ID } from '../src/paths.mjs';

const require = createRequire(import.meta.url);

export const PLUGIN_NAME_RE = /^agy-[a-z0-9][a-z0-9-]{0,63}$/;
export const MAX_MANIFEST_BYTES = 32 * 1024;
export const REQUIRED_RUNTIME_ENTRIES = Object.freeze([
  'plugin.json',
  'mcp_config.json',
  'package.json',
  'src',
  'assets',
]);
export const OPTIONAL_RUNTIME_ENTRIES = Object.freeze([
  'LICENSE',
  'README.md',
  'README_EN.md',
  'SECURITY.md',
]);
export const RUNTIME_ENTRIES = Object.freeze([
  ...REQUIRED_RUNTIME_ENTRIES,
  ...OPTIONAL_RUNTIME_ENTRIES,
]);

const SKIPPED_NESTED_FILES = new Set(['.DS_Store']);
const FORBIDDEN_NESTED_DIRS = new Set(['.git', '.github', 'node_modules', 'test', 'scripts', 'tmp', 'dist-bundle']);
const FORBIDDEN_FILE_SUFFIXES = ['.log', '.jsonl', '.sqlite', '.sqlite-wal', '.sqlite-shm', '.db'];

function hasForbiddenSuffix(name) {
  const lower = String(name || '').toLowerCase();
  return FORBIDDEN_FILE_SUFFIXES.some(ext => lower.endsWith(ext));
}

function isSkippedOrExcludedFile(name) {
  return SKIPPED_NESTED_FILES.has(name) || hasForbiddenSuffix(name);
}

function normalizePathForCompare(targetPath) {
  const resolved = resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function getDefaultTargetDir(home = homedir()) {
  return join(home, '.gemini', 'config', 'plugins', PLUGIN_ID);
}

export function checkNodeEnvironment(opts = {}) {
  const versions = Object.hasOwn(opts, 'versions') ? opts.versions : process.versions;
  const errors = [];
  const rawVersion = String(versions?.node || '');
  const parts = rawVersion.split('.').map(Number);
  const major = parts[0];
  const minor = parts[1];

  if (!Number.isInteger(major) || !Number.isInteger(minor) || major < 22 || (major === 22 && minor < 16)) {
    errors.push(
      `Node.js >= 22.16.0 is required for unflagged built-in node:sqlite with FTS5 (detected: ${rawVersion || 'unknown'}).`,
    );
  }

  let fts5Supported = false;
  let sqliteMod = Object.hasOwn(opts, 'sqlite') ? opts.sqlite : null;
  if (!sqliteMod) {
    try {
      sqliteMod = require('node:sqlite');
    } catch (err) {
      errors.push(
        `Built-in node:sqlite module is required (${err?.message || err}). Node.js >= 22.16.0 is required for unflagged built-in node:sqlite with FTS5.`,
      );
    }
  }

  if (sqliteMod) {
    const DatabaseSync = sqliteMod.DatabaseSync;
    if (typeof DatabaseSync !== 'function') {
      errors.push('Built-in node:sqlite module must export DatabaseSync.');
    } else {
      let db = null;
      try {
        db = new DatabaseSync(':memory:');
        db.exec("CREATE VIRTUAL TABLE __fts5_probe USING fts5(content, tokenize='unicode61', content='', contentless_delete=1);");
        db.exec("INSERT INTO __fts5_probe(rowid, content) VALUES (1, 'fts5 ok');");
        db.exec('DELETE FROM __fts5_probe WHERE rowid = 1;');
        fts5Supported = true;
      } catch (err) {
        errors.push(`SQLite FTS5 support is required in node:sqlite (${err?.message || err}).`);
      } finally {
        if (db) {
          try {
            db.close();
          } catch {}
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    nodeVersion: rawVersion,
    fts5Supported,
    errors,
  };
}

export function validatePluginManifest(manifestPath) {
  let st;
  try {
    st = lstatSync(manifestPath);
  } catch (err) {
    throw new Error(`Missing plugin manifest at "${manifestPath}": ${err?.message || err}`);
  }
  if (st.isSymbolicLink()) {
    throw new Error(`plugin.json must not be a symlink: "${manifestPath}"`);
  }
  if (!st.isFile()) {
    throw new Error(`plugin.json must be a regular file: "${manifestPath}"`);
  }
  if (st.size >= MAX_MANIFEST_BYTES) {
    throw new Error(`plugin.json must be smaller than ${MAX_MANIFEST_BYTES} bytes (got ${st.size} bytes).`);
  }

  let parsed;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new Error(`plugin.json contains invalid JSON: ${err?.message || err}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('plugin.json root must be a JSON object.');
  }
  if (typeof parsed.name !== 'string' || !PLUGIN_NAME_RE.test(parsed.name) || parsed.name !== PLUGIN_ID) {
    throw new Error(
      `plugin.json "name" must equal "${PLUGIN_ID}" (got ${JSON.stringify(parsed.name)}).`,
    );
  }
  return { manifest: parsed, size: st.size };
}

function lstatOrNull(targetPath, opts = undefined) {
  try {
    return lstatSync(targetPath, opts);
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

function getRealIdentity(targetPath) {
  try {
    const real = realpathSync(targetPath);
    const st = statSync(real);
    return `${String(st.dev)}:${String(st.ino)}`;
  } catch {
    return null;
  }
}

function collectAncestorIdentities(targetPath) {
  const identities = new Set();
  let probe = resolve(targetPath);
  while (true) {
    const id = getRealIdentity(probe);
    if (id) identities.add(id);
    const parent = dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }
  return identities;
}

function assertTargetOwnership(dirPath, { expectedDev, expectedIno } = {}) {
  const existing = lstatOrNull(dirPath, { bigint: true });
  if (!existing) {
    if (expectedDev !== undefined || expectedIno !== undefined) {
      throw new Error(`Target directory disappeared before ownership verification: "${dirPath}"`);
    }
    return null;
  }
  if (existing.isSymbolicLink()) {
    throw new Error(`Refusing symlink target directory: "${dirPath}"`);
  }
  if (!existing.isDirectory()) {
    throw new Error(`Target path exists and is not a directory: "${dirPath}"`);
  }
  if (
    (expectedDev !== undefined && existing.dev !== expectedDev) ||
    (expectedIno !== undefined && existing.ino !== expectedIno)
  ) {
    throw new Error(`Directory identity mismatch at "${dirPath}" (possible concurrent swap).`);
  }
  if (lstatOrNull(join(dirPath, '.git'))) {
    throw new Error(`Refusing to overwrite directory containing ".git": "${dirPath}"`);
  }
  const existingEntries = readdirSync(dirPath);
  if (existingEntries.length > 0) {
    const destManifest = join(dirPath, 'plugin.json');
    try {
      const verified = validatePluginManifest(destManifest);
      if (verified.manifest.name !== PLUGIN_ID) {
        throw new Error(`unexpected plugin name ${verified.manifest.name}`);
      }
    } catch (err) {
      throw new Error(
        `Refusing to overwrite existing non-empty directory without matching ${PLUGIN_ID} plugin.json ("${dirPath}"): ${err?.message || err}`,
      );
    }
  }
  return { dev: existing.dev, ino: existing.ino };
}

function assertSafeTargetDir(targetDir, repoRoot) {
  if (typeof targetDir !== 'string' || !targetDir.trim()) {
    throw new Error('Target directory must be a non-empty path.');
  }
  const resolvedTarget = resolve(targetDir);
  const normTarget = normalizePathForCompare(resolvedTarget);
  const resolvedRepo = resolve(repoRoot);
  const resolvedHome = resolve(homedir());
  const resolvedTmp = resolve(tmpdir());
  const root = parse(resolvedTarget).root;

  if (
    normTarget === normalizePathForCompare(root) ||
    normalizePathForCompare(dirname(resolvedTarget)) === normalizePathForCompare(root)
  ) {
    throw new Error(`Refusing to install into root or top-level path: "${resolvedTarget}"`);
  }
  if (
    normTarget === normalizePathForCompare(resolvedHome) ||
    normTarget === normalizePathForCompare(resolvedTmp)
  ) {
    throw new Error(`Refusing to install directly into home or temp root directory: "${resolvedTarget}"`);
  }
  const protectedDirs = [
    join(resolvedHome, '.gemini'),
    join(resolvedHome, '.gemini', 'config'),
    join(resolvedHome, '.gemini', 'config', 'plugins'),
    join(resolvedHome, '.gemini', 'antigravity'),
    join(resolvedHome, '.gemini', 'antigravity', 'plugin_data'),
    join(resolvedHome, '.gemini', 'antigravity', 'brain'),
  ];
  if (protectedDirs.some(dir => normalizePathForCompare(dir) === normTarget)) {
    throw new Error(`Refusing to install directly into shared Antigravity directory: "${resolvedTarget}"`);
  }
  if (isSameOrAncestor(resolvedTarget, resolvedRepo) || isSameOrAncestor(resolvedRepo, resolvedTarget)) {
    throw new Error(
      `Refusing to install into repository, its subdirectory, or its ancestor: "${resolvedTarget}"`,
    );
  }

  const repoId = getRealIdentity(resolvedRepo);
  if (repoId && collectAncestorIdentities(resolvedTarget).has(repoId)) {
    throw new Error(`Refusing to install inside source repository tree: "${resolvedTarget}"`);
  }
  const targetId = getRealIdentity(resolvedTarget);
  if (targetId && collectAncestorIdentities(resolvedRepo).has(targetId)) {
    throw new Error(`Refusing to install into repository or its ancestor: "${resolvedTarget}"`);
  }

  assertTargetOwnership(resolvedTarget);
  return resolvedTarget;
}

function validateSourceTree(srcPath, relLabel) {
  const st = lstatSync(srcPath);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink in source payload: "${relLabel}"`);
  }
  if (st.isDirectory()) {
    for (const name of readdirSync(srcPath)) {
      const childPath = join(srcPath, name);
      const childLabel = `${relLabel}/${name}`;
      const childStat = lstatSync(childPath);
      if (childStat.isSymbolicLink()) {
        throw new Error(`Refusing symlink in source payload: "${childLabel}"`);
      }
      if (hasForbiddenSuffix(name)) {
        throw new Error(`Refusing non-runtime artifact inside source payload: "${childLabel}"`);
      }
      if (SKIPPED_NESTED_FILES.has(name)) {
        continue;
      }
      if (FORBIDDEN_NESTED_DIRS.has(name)) {
        throw new Error(`Refusing non-runtime entry inside source payload: "${childLabel}"`);
      }
      validateSourceTree(childPath, childLabel);
    }
    return;
  }
  if (!st.isFile()) {
    throw new Error(`Refusing unsupported file type in source payload: "${relLabel}"`);
  }
  if (hasForbiddenSuffix(relLabel)) {
    throw new Error(`Refusing non-runtime artifact inside source payload: "${relLabel}"`);
  }
}

function copyFileFromFdStrict(srcPath, destPath, srcStat, relLabel) {
  const readFlags =
    fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
  let srcFd;
  try {
    srcFd = openSync(srcPath, readFlags);
  } catch (err) {
    if (err && err.code === 'ELOOP') {
      throw new Error(`Refusing symlink during copy: "${relLabel}"`);
    }
    throw err;
  }

  try {
    const fdStat = fstatSync(srcFd, { bigint: true });
    if (!fdStat.isFile()) {
      throw new Error(`Refusing non-regular file during copy: "${relLabel}"`);
    }
    if (fdStat.dev !== srcStat.dev || fdStat.ino !== srcStat.ino) {
      throw new Error(`Source file identity changed during copy: "${relLabel}"`);
    }

    mkdirSync(dirname(destPath), { recursive: true });
    const writeFlags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (fsConstants.O_NOFOLLOW || 0);
    const mode = Number(srcStat.mode & 0o777n) || 0o644;
    const destFd = openSync(destPath, writeFlags, mode);
    try {
      const destFdStat = fstatSync(destFd, { bigint: true });
      if (!destFdStat.isFile()) {
        throw new Error(`Refusing non-regular destination during copy: "${destPath}"`);
      }
      const chunkBuf = Buffer.allocUnsafe(65536);
      let readOffset = 0;
      while (true) {
        const bytesRead = readSync(srcFd, chunkBuf, 0, chunkBuf.length, readOffset);
        if (bytesRead === 0) break;
        let writtenTotal = 0;
        while (writtenTotal < bytesRead) {
          const written = writeSync(destFd, chunkBuf, writtenTotal, bytesRead - writtenTotal);
          if (written <= 0) {
            throw new Error(`Short write while copying "${relLabel}"`);
          }
          writtenTotal += written;
        }
        readOffset += bytesRead;
      }
    } finally {
      closeSync(destFd);
    }
  } finally {
    closeSync(srcFd);
  }
}

function copyEntryStrict(srcPath, destPath, relLabel) {
  const srcStat = lstatSync(srcPath, { bigint: true });
  if (srcStat.isSymbolicLink()) {
    throw new Error(`Refusing symlink during copy: "${relLabel}"`);
  }
  const destStat = lstatOrNull(destPath);
  if (destStat && destStat.isSymbolicLink()) {
    throw new Error(`Refusing to overwrite symlink at destination: "${destPath}"`);
  }

  if (srcStat.isDirectory()) {
    mkdirSync(destPath, { recursive: true });
    for (const name of readdirSync(srcPath)) {
      const childSrc = join(srcPath, name);
      const childStat = lstatSync(childSrc);
      if (childStat.isSymbolicLink()) {
        throw new Error(`Refusing symlink during copy: "${relLabel}/${name}"`);
      }
      if (hasForbiddenSuffix(name)) {
        throw new Error(`Refusing non-runtime artifact during copy: "${relLabel}/${name}"`);
      }
      if (isSkippedOrExcludedFile(name)) continue;
      copyEntryStrict(childSrc, join(destPath, name), `${relLabel}/${name}`);
    }
    return;
  }

  if (!srcStat.isFile()) {
    throw new Error(`Refusing non-regular file during copy: "${relLabel}"`);
  }
  copyFileFromFdStrict(srcPath, destPath, srcStat, relLabel);
}

const EXPECTED_MCP_TOOLS = Object.freeze([
  'transcript_search',
  'transcript_read_steps',
  'transcript_timeline',
  'transcript_list_sessions',
]);

const EXPECTED_MCP_SERVER_ENTRY = '${PLUGIN_ROOT}/src/mcp-server.mjs';
const REQUIRED_SRC_MODULES = Object.freeze([
  'paths.mjs',
  'tokenizer.mjs',
  'extractor.mjs',
  'synonyms.mjs',
  'sessions.mjs',
  'cache-gc.mjs',
  'store.mjs',
  'tools.mjs',
  'mcp-server.mjs',
  'regex-worker.mjs',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function validateMcpConfig(mcpCfgPath) {
  const mcpCfgStat = lstatOrNull(mcpCfgPath);
  if (!mcpCfgStat || mcpCfgStat.isSymbolicLink() || !mcpCfgStat.isFile()) {
    throw new Error(`Missing or invalid regular file mcp_config.json at "${mcpCfgPath}"`);
  }
  const mcpCfg = JSON.parse(readFileSync(mcpCfgPath, 'utf8'));
  if (!isPlainObject(mcpCfg) || !isPlainObject(mcpCfg.mcpServers)) {
    throw new Error('mcp_config.json must be a JSON object with "mcpServers".');
  }
  const ftsServer = mcpCfg.mcpServers.fts;
  if (
    !isPlainObject(ftsServer) ||
    ftsServer.command !== 'node' ||
    !Array.isArray(ftsServer.args) ||
    !ftsServer.args.includes(EXPECTED_MCP_SERVER_ENTRY)
  ) {
    throw new Error(
      `mcp_config.json must define "mcpServers.fts" with command "node" and args including "${EXPECTED_MCP_SERVER_ENTRY}".`,
    );
  }
  if (!isPlainObject(ftsServer.tools)) {
    throw new Error('mcp_config.json "mcpServers.fts.tools" must be a JSON object.');
  }
  for (const toolName of EXPECTED_MCP_TOOLS) {
    const toolEntry = ftsServer.tools[toolName];
    if (!isPlainObject(toolEntry)) {
      throw new Error(`mcp_config.json "mcpServers.fts.tools" is missing "${toolName}".`);
    }
    if (toolEntry.eager !== true) {
      throw new Error(`mcp_config.json tool "${toolName}" must explicitly set "eager": true.`);
    }
  }
  return mcpCfg;
}

function verifyInstalledPayload(targetRoot) {
  const verified = validatePluginManifest(join(targetRoot, 'plugin.json'));
  validateMcpConfig(join(targetRoot, 'mcp_config.json'));
  const requiredOutputs = [
    join(targetRoot, 'mcp_config.json'),
    join(targetRoot, 'package.json'),
    ...REQUIRED_SRC_MODULES.map(mod => join(targetRoot, 'src', mod)),
    join(targetRoot, 'assets', 'logo.svg'),
  ];
  for (const requiredOut of requiredOutputs) {
    const st = lstatOrNull(requiredOut);
    if (!st || st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Post-install verification failed: missing regular file "${requiredOut}"`);
    }
  }
  return verified;
}

function matchesDirIdentity(dirPath, identity) {
  if (!identity) return false;
  const cur = lstatOrNull(dirPath, { bigint: true });
  return Boolean(
    cur &&
    !cur.isSymbolicLink() &&
    cur.isDirectory() &&
    cur.dev === identity.dev &&
    cur.ino === identity.ino,
  );
}

export function installPlugin({
  repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..'),
  targetDir = getDefaultTargetDir(),
  envCheckOpts = {},
} = {}) {
  const envCheck = checkNodeEnvironment(envCheckOpts);
  if (!envCheck.ok) {
    throw new Error(`Environment check failed:\n- ${envCheck.errors.join('\n- ')}`);
  }

  const resolvedRepo = resolve(repoRoot);
  const resolvedTarget = assertSafeTargetDir(targetDir, resolvedRepo);

  validatePluginManifest(join(resolvedRepo, 'plugin.json'));
  validateMcpConfig(join(resolvedRepo, 'mcp_config.json'));

  const entriesToCopy = [];
  for (const entry of REQUIRED_RUNTIME_ENTRIES) {
    const src = join(resolvedRepo, entry);
    const st = lstatOrNull(src);
    if (!st) {
      throw new Error(`Missing required runtime entry in repository: "${entry}"`);
    }
    validateSourceTree(src, entry);
    entriesToCopy.push({ entry, src, isDir: st.isDirectory() });
  }
  for (const entry of OPTIONAL_RUNTIME_ENTRIES) {
    const src = join(resolvedRepo, entry);
    const st = lstatOrNull(src);
    if (!st) continue;
    validateSourceTree(src, entry);
    entriesToCopy.push({ entry, src, isDir: st.isDirectory() });
  }

  const parentDir = dirname(resolvedTarget);
  mkdirSync(parentDir, { recursive: true });
  const stagingDir = mkdtempSync(join(parentDir, `.tmp-install-${process.pid}-`));
  const stagingStat = lstatSync(stagingDir, { bigint: true });
  const stagingIdentity = { dev: stagingStat.dev, ino: stagingStat.ino };
  let backupDir = null;

  try {
    for (const { entry, src } of entriesToCopy) {
      copyEntryStrict(src, join(stagingDir, entry), entry);
    }

    // Verify staged payload completely before replacing any existing install.
    verifyInstalledPayload(stagingDir);
    if (!matchesDirIdentity(stagingDir, stagingIdentity)) {
      throw new Error(`Staging directory identity changed before swap: "${stagingDir}"`);
    }

    // Re-check target ownership right before swap and bind backup dev/ino immediately after rename.
    const existingTargetId = assertTargetOwnership(resolvedTarget);
    if (existingTargetId) {
      backupDir = join(
        parentDir,
        `.tmp-backup-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      );
      renameSync(resolvedTarget, backupDir);
      try {
        assertTargetOwnership(backupDir, {
          expectedDev: existingTargetId.dev,
          expectedIno: existingTargetId.ino,
        });
      } catch (ownershipErr) {
        const canRestoreSameDir =
          matchesDirIdentity(backupDir, existingTargetId) && !lstatOrNull(resolvedTarget);
        if (canRestoreSameDir) {
          try {
            renameSync(backupDir, resolvedTarget);
          } catch (rollbackErr) {
            throw new Error(
              `Backup failed ownership check (${ownershipErr?.message || ownershipErr}); rollback from "${backupDir}" to "${resolvedTarget}" also failed (${rollbackErr?.message || rollbackErr}). Preserved backup at "${backupDir}".`,
            );
          }
          throw new Error(
            `Aborted install after backup failed ownership check; restored "${resolvedTarget}": ${ownershipErr?.message || ownershipErr}`,
          );
        }
        throw new Error(
          `Aborted install after backup failed ownership check; preserved backup at "${backupDir}" without deleting: ${ownershipErr?.message || ownershipErr}`,
        );
      }
    }

    let verified;
    let swapped = false;
    try {
      renameSync(stagingDir, resolvedTarget);
      swapped = true;
      if (!matchesDirIdentity(resolvedTarget, stagingIdentity)) {
        throw new Error(
          `Post-swap directory identity mismatch at "${resolvedTarget}" (possible concurrent swap).`,
        );
      }
      // Verify the live installed target BEFORE deleting backupDir so rollback stays intact on failure.
      verified = verifyInstalledPayload(resolvedTarget);
      if (!matchesDirIdentity(resolvedTarget, stagingIdentity)) {
        throw new Error(
          `Post-verify directory identity mismatch at "${resolvedTarget}" (possible concurrent swap).`,
        );
      }
    } catch (swapOrVerifyErr) {
      const targetIsOurs = swapped && matchesDirIdentity(resolvedTarget, stagingIdentity);
      if (backupDir && lstatOrNull(backupDir)) {
        let rollbackErrorMsg = null;
        try {
          if (swapped) {
            if (targetIsOurs) {
              if (!lstatOrNull(stagingDir)) {
                renameSync(resolvedTarget, stagingDir);
              } else {
                rmSync(resolvedTarget, { recursive: true, force: true });
              }
            } else if (lstatOrNull(resolvedTarget)) {
              rollbackErrorMsg = `target path "${resolvedTarget}" changed unexpectedly during swap`;
            }
          }
          if (!rollbackErrorMsg) {
            if (!lstatOrNull(resolvedTarget)) {
              if (matchesDirIdentity(backupDir, existingTargetId)) {
                renameSync(backupDir, resolvedTarget);
              } else {
                rollbackErrorMsg = `backup directory "${backupDir}" identity changed unexpectedly`;
              }
            } else {
              rollbackErrorMsg = `target path "${resolvedTarget}" still exists`;
            }
          }
        } catch (rollbackErr) {
          rollbackErrorMsg = rollbackErr?.message || String(rollbackErr);
        }
        if (rollbackErrorMsg) {
          throw new Error(
            `${swapOrVerifyErr?.message || swapOrVerifyErr}; rollback from "${backupDir}" to "${resolvedTarget}" failed (${rollbackErrorMsg}). Preserved backup at "${backupDir}".`,
          );
        }
      } else if (targetIsOurs) {
        try {
          rmSync(resolvedTarget, { recursive: true, force: true });
        } catch (cleanupErr) {
          throw new Error(
            `${swapOrVerifyErr?.message || swapOrVerifyErr}; cleanup of partial install at "${resolvedTarget}" also failed (${cleanupErr?.message || cleanupErr}).`,
          );
        }
      }
      throw swapOrVerifyErr;
    }

    if (backupDir && matchesDirIdentity(backupDir, existingTargetId)) {
      rmSync(backupDir, { recursive: true, force: true });
    }

    return {
      targetDir: resolvedTarget,
      manifest: verified.manifest,
      manifestBytes: verified.size,
      copiedEntries: entriesToCopy.map(item => item.entry),
    };
  } finally {
    if (matchesDirIdentity(stagingDir, stagingIdentity)) {
      rmSync(stagingDir, { recursive: true, force: true });
    }
  }
}

function parseCliArgs(argv) {
  let targetDir = getDefaultTargetDir();
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--target-dir') {
      const val = argv[i + 1];
      if (!val || val.startsWith('-')) {
        throw new Error('Option --target-dir requires a directory path.');
      }
      targetDir = val;
      i += 1;
    } else if (arg.startsWith('--target-dir=')) {
      const val = arg.slice('--target-dir='.length);
      if (!val) {
        throw new Error('Option --target-dir requires a directory path.');
      }
      targetDir = val;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { targetDir, help };
}

function printHelp() {
  console.log([
    `Install ${PLUGIN_ID} into an Antigravity plugins directory.`,
    '',
    'Usage:',
    '  node scripts/install.mjs [--target-dir <dir>]',
    '',
    'Options:',
    `  --target-dir <dir>  Custom installation directory (default: ${getDefaultTargetDir()})`,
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
    const { targetDir, help } = parseCliArgs(process.argv.slice(2));
    if (help) {
      printHelp();
      process.exit(0);
    }
    const result = installPlugin({ targetDir });
    console.log(`Installed ${result.manifest.name}@${result.manifest.version}`);
    console.log(`Target path: ${result.targetDir}`);
    console.log(`Copied runtime entries: ${result.copiedEntries.join(', ')}`);
    console.log(`Verified plugin.json (${result.manifestBytes} bytes).`);
    console.log('');
    console.log('Next steps:');
    console.log('1. Restart Antigravity so the MCP plugin is loaded.');
    console.log('2. Use transcript_list_sessions, transcript_search, transcript_read_steps, or transcript_timeline.');
  } catch (err) {
    console.error(`Install failed: ${err?.message || err}`);
    process.exit(1);
  }
}

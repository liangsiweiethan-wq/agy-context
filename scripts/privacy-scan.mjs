#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ID = 'agy-context';
export const PLUGIN_NAME_RE = /^agy-context$/;
export const MAX_MANIFEST_BYTES = 32 * 1024;

const ALLOWED_MANIFEST_FIELDS = new Set([
  'name', 'displayName', 'version', 'description', 'logo',
  'author', 'homepage', 'repository', 'suggestedPrompts', 'disabled',
]);
const ALWAYS_SKIP_DIRS = new Set(['.git', 'node_modules']);

// Dynamically construct patterns so this scanner never triggers its own rules.
const LINE_RULES = [
  { rule: 'hardcoded-user-path', re: new RegExp('(?<![A-Za-z0-9_.-])' + ['', 'Users', ''].join('\\/')), detail: 'Hardcoded macOS user path detected' },
  { rule: 'hardcoded-user-path', re: new RegExp('[A-Za-z]:\\\\+' + 'Users' + '\\\\+', 'i'), detail: 'Hardcoded Windows user path detected' },
  { rule: 'hardcoded-user-path', re: new RegExp('(?<![A-Za-z0-9_.-])' + ['', 'home', '[a-z]'].join('\\/')), detail: 'Hardcoded Linux home path detected' },
  { rule: 'secret-token', re: new RegExp('\\b' + 'sk' + '-(?:proj-|ant-)?[A-Za-z0-9]{16,}'), detail: 'Potential API secret key detected' },
  { rule: 'secret-token', re: new RegExp('\\b' + 'gh' + 'o_[A-Za-z0-9_]{12,}'), detail: 'Potential GitHub OAuth token detected' },
  { rule: 'secret-token', re: new RegExp('\\b' + 'gh' + 'p_[A-Za-z0-9_]{12,}'), detail: 'Potential GitHub personal access token detected' },
  { rule: 'secret-token', re: new RegExp('\\b' + 'github_' + 'pat_[A-Za-z0-9_]{20,}'), detail: 'Potential GitHub fine-grained PAT detected' },
  { rule: 'secret-token', re: new RegExp('\\b' + 'AI' + 'za[A-Za-z0-9_-]{20,}'), detail: 'Potential Google API key detected' },
  { rule: 'secret-token', re: new RegExp('\\b' + 'Bea' + 'rer\\s+[A-Za-z0-9._-]{20,}'), detail: 'Potential Bearer authorization token detected' },
  { rule: 'secret-token', re: new RegExp('-----BEGIN (?:[A-Z0-9 ]+ )?' + 'PRIVATE KEY-----'), detail: 'Potential private key block detected' },
  { rule: 'personal-reanchor-leak', re: new RegExp('\\u4eba\\u8bbe' + '\\u53e3\\u5f84'), detail: 'Personal re-anchor persona term detected' },
  { rule: 'personal-reanchor-leak', re: new RegExp('\\u524d\\u7f6e' + '\\u6388\\u6743'), detail: 'Personal re-anchor authorization term detected' },
  { rule: 'personal-reanchor-leak', re: new RegExp('\\u5b89\\u5168' + '\\u8154'), detail: 'Personal re-anchor style term detected' },
  { rule: 'personal-reanchor-leak', re: new RegExp('\\u62d2' + '\\u7b54'), detail: 'Personal re-anchor refusal term detected' },
  { rule: 'personal-reanchor-leak', re: new RegExp('design' + '-' + 'grill', 'i'), detail: 'Personal re-anchor workflow reference detected' },
  { rule: 'personal-reanchor-leak', re: new RegExp('auto' + '-' + 'swarm', 'i'), detail: 'Personal re-anchor workflow reference detected' },
  { rule: 'personal-reanchor-leak', re: new RegExp('AGENTS' + '\\.' + 'local\\.md'), detail: 'Personal local rules filename detected' },
];

const UNSAFE_CODE_RULES = [
  { rule: 'unsafe-eval', re: new RegExp('\\b' + 'ev' + 'al\\s*\\('), detail: 'Forbidden dynamic eval call in runtime/script code' },
  { rule: 'unsafe-eval', re: new RegExp('\\bnew\\s+' + 'Func' + 'tion\\s*\\('), detail: 'Forbidden dynamic Function constructor in runtime/script code' },
  { rule: 'unsafe-dom-sink', re: new RegExp('\\b' + 'inner' + 'HTML\\b'), detail: 'Forbidden DOM HTML sink in runtime/script code' },
  { rule: 'unsafe-dom-sink', re: new RegExp('\\b' + 'outer' + 'HTML\\b'), detail: 'Forbidden DOM HTML sink in runtime/script code' },
  { rule: 'unsafe-dom-sink', re: new RegExp('\\b' + 'insertAdjacent' + 'HTML\\b'), detail: 'Forbidden DOM HTML sink in runtime/script code' },
];

const UUID_RE = new RegExp('\\b[0-9a-f]{8}-[0-9a-f]{4}-' + '[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\\b', 'gi');
const SYNTHETIC_UUID_PREFIXES = ['00000000-', '11111111-', '12345678-', 'aaaaaaaa-', 'deadbeef-', 'ffffffff-'];
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)\b/g;
const PLACEHOLDER_EMAIL_DOMAINS = new Set([
  'example.com', 'example.org', 'example.net', 'example.edu',
  'localhost', 'localhost.localdomain', 'invalid', 'test', 'users.noreply.github.com',
]);

function isPlaceholderEmailDomain(domain) {
  const lower = String(domain || '').toLowerCase();
  if (PLACEHOLDER_EMAIL_DOMAINS.has(lower)) return true;
  return lower.endsWith('.example.com') || lower.endsWith('.example') || lower.endsWith('.invalid') || lower.endsWith('.localhost');
}

export function hasForbiddenArtifactName(name, { includeLogs = false } = {}) {
  const base = String(name || '').split(/[\\/]/).pop().toLowerCase();
  if (!base) return false;
  if (/(?:^|[._-])transcript(?:_full)?\.jsonl(?:$|[-.])|\.jsonl(?:$|[-.])|\.sqlite\d*(?:$|[-.])|\.quarantine\.lock(?:[^/\\]*)?$/.test(base)) return true;
  if (includeLogs && /\.log(?:$|[-.])/.test(base)) return true;
  if (/\.(?:mjs|js|cjs|ts|json|md|yml|yaml|svg)$/.test(base)) return false;
  return /\.db\d*(?:$|[-.])/.test(base);
}

function loadGitignoreMatchers(repoRoot) {
  const gitignorePath = join(repoRoot, '.gitignore');
  const dirNames = new Set();
  const exactNames = new Set();
  const suffixes = [];
  if (!existsSync(gitignorePath)) return { dirNames, exactNames, suffixes };
  for (const raw of readFileSync(gitignorePath, 'utf8').split(/\r?\n/)) {
    const t = raw.trim();
    if (!t || t.startsWith('#') || t.startsWith('!')) continue;
    if (t.endsWith('/')) {
      const cleaned = t.replace(/^\/+/, '').replace(/\/+$/, '');
      if (cleaned && !cleaned.includes('*')) dirNames.add(cleaned);
    } else if (t.startsWith('*.') && !t.slice(2).includes('*')) suffixes.push(t.slice(1));
    else if (!t.includes('/') && !t.includes('*')) exactNames.add(t);
  }
  return { dirNames, exactNames, suffixes };
}

function isIgnoredEntry(name, isDir, matchers) {
  if (ALWAYS_SKIP_DIRS.has(name)) return true;
  if (isDir && matchers.dirNames.has(name)) return true;
  if (matchers.exactNames.has(name)) return true;
  return !isDir && matchers.suffixes.some(ext => name.endsWith(ext));
}

function validateJsonFile(repoRoot, fileName, findings, onParsed) {
  const fullPath = join(repoRoot, fileName);
  let st;
  try { st = lstatSync(fullPath); } catch { findings.push({ rule: 'manifest-invalid', file: fileName, line: 0, detail: `Missing ${fileName}` }); return; }
  if (st.isSymbolicLink() || !st.isFile()) { findings.push({ rule: 'manifest-invalid', file: fileName, line: 0, detail: `${fileName} must be a regular non-symlink file` }); return; }
  if (st.size >= MAX_MANIFEST_BYTES) { findings.push({ rule: 'manifest-invalid', file: fileName, line: 0, detail: `${fileName} size ${st.size} >= ${MAX_MANIFEST_BYTES}` }); return; }
  let parsed;
  try { parsed = JSON.parse(readFileSync(fullPath, 'utf8')); } catch (err) { findings.push({ rule: 'manifest-invalid', file: fileName, line: 0, detail: `Invalid JSON: ${err?.message || err}` }); return; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { findings.push({ rule: 'manifest-invalid', file: fileName, line: 0, detail: `${fileName} root must be an object` }); return; }
  onParsed(parsed);
}

function validateManifests(repoRoot, findings) {
  validateJsonFile(repoRoot, 'plugin.json', findings, parsed => {
    for (const key of Object.keys(parsed)) {
      if (!ALLOWED_MANIFEST_FIELDS.has(key)) findings.push({ rule: 'manifest-invalid', file: 'plugin.json', line: 0, detail: `Unknown plugin.json field "${key}"` });
    }
    if (typeof parsed.name !== 'string' || !PLUGIN_NAME_RE.test(parsed.name)) findings.push({ rule: 'manifest-invalid', file: 'plugin.json', line: 0, detail: `plugin.json "name" must equal "${PLUGIN_ID}"` });
    if (typeof parsed.version !== 'string' || !/^\d+\.\d+\.\d+/.test(parsed.version)) findings.push({ rule: 'manifest-invalid', file: 'plugin.json', line: 0, detail: 'plugin.json "version" must be semver' });
    if (typeof parsed.displayName !== 'string' || !parsed.displayName.trim()) findings.push({ rule: 'manifest-invalid', file: 'plugin.json', line: 0, detail: 'plugin.json "displayName" must be non-empty' });
    if (typeof parsed.description !== 'string' || !parsed.description.trim()) findings.push({ rule: 'manifest-invalid', file: 'plugin.json', line: 0, detail: 'plugin.json "description" must be non-empty' });
  });
  if (existsSync(join(repoRoot, 'mcp_config.json'))) {
    validateJsonFile(repoRoot, 'mcp_config.json', findings, p => {
      if (!p.mcpServers?.ctx) findings.push({ rule: 'manifest-invalid', file: 'mcp_config.json', line: 0, detail: 'mcp_config.json must define "mcpServers.ctx"' });
    });
  }
  if (existsSync(join(repoRoot, 'hooks.json'))) {
    validateJsonFile(repoRoot, 'hooks.json', findings, p => {
      if (!p[PLUGIN_ID] || typeof p[PLUGIN_ID] !== 'object') findings.push({ rule: 'manifest-invalid', file: 'hooks.json', line: 0, detail: `hooks.json must define "${PLUGIN_ID}"` });
    });
  }
}

const TEXT_EXT_RE = /\.(?:md|txt|json|mjs|js|cjs|ts|yml|yaml|svg|sh|ps1|cmd|bat|ini|cfg|env|toml)$/i;
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });

function decodeTextBuffer(buf, relPosix, findings) {
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    if ((buf.length - 2) % 2 === 0) return buf.subarray(2).toString('utf16le');
  } else if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    if ((buf.length - 2) % 2 === 0) return Buffer.from(buf.subarray(2)).swap16().toString('utf16le');
  } else if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    const rest = buf.subarray(3);
    if (!rest.includes(0)) try { return UTF8_FATAL.decode(rest); } catch { /* fall through */ }
  } else if (buf.length >= 4 && buf.length % 2 === 0 && buf.includes(0)) {
    const pairs = Math.min(256, buf.length >> 1);
    const isAsciiOrWs = (b) => b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b <= 0x7e);
    let leHits = 0, beHits = 0;
    for (let i = 0; i < pairs * 2; i += 2) {
      if (isAsciiOrWs(buf[i]) && buf[i + 1] === 0) leHits += 1;
      if (buf[i] === 0 && isAsciiOrWs(buf[i + 1])) beHits += 1;
    }
    if (leHits / pairs >= 0.6 && leHits >= beHits) return buf.toString('utf16le');
    if (beHits / pairs >= 0.6) return Buffer.from(buf).swap16().toString('utf16le');
  } else if (!buf.includes(0)) {
    try { return UTF8_FATAL.decode(buf); } catch { /* invalid UTF-8 bytes */ }
  }
  if (TEXT_EXT_RE.test(relPosix)) {
    findings.push({ rule: 'unexpected-binary-text', file: relPosix, line: 0, detail: 'Text-extension file contains NUL bytes or unsupported encoding' });
  }
  return null;
}

function scanTextBuffer(buf, relPosix, findings) {
  const decoded = decodeTextBuffer(buf, relPosix, findings);
  if (decoded === null) return false;
  const isCheckedCode = relPosix.startsWith('src/') || relPosix.startsWith('scripts/');
  const lines = decoded.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNum = i + 1;
    for (const { rule, re, detail } of LINE_RULES) {
      if (re.test(line)) findings.push({ rule, file: relPosix, line: lineNum, detail });
    }
    EMAIL_RE.lastIndex = 0;
    for (let m; (m = EMAIL_RE.exec(line)) !== null; ) {
      if (!isPlaceholderEmailDomain(m[1])) findings.push({ rule: 'personal-email', file: relPosix, line: lineNum, detail: `Non-placeholder email domain "@${m[1]}" detected` });
    }
    UUID_RE.lastIndex = 0;
    for (let m; (m = UUID_RE.exec(line)) !== null; ) {
      const lower = m[0].toLowerCase();
      if (!SYNTHETIC_UUID_PREFIXES.some(prefix => lower.startsWith(prefix))) findings.push({ rule: 'real-uuid', file: relPosix, line: lineNum, detail: 'Potential real conversation/user UUID detected' });
    }
    if (isCheckedCode) {
      for (const { rule, re, detail } of UNSAFE_CODE_RULES) {
        if (re.test(line)) findings.push({ rule, file: relPosix, line: lineNum, detail });
      }
    }
  }
  return true;
}

function readGitStagedBlobs(repoRoot, oids, findings) {
  const byOid = new Map();
  if (oids.length === 0) return byOid;
  let batchBuf;
  try {
    batchBuf = execFileSync('git', ['cat-file', '--batch'], {
      cwd: repoRoot,
      input: `${oids.join('\n')}\n`,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    findings.push({ rule: 'git-ls-files-failed', file: '.git', line: 0, detail: `Failed to inspect staged git objects via git cat-file: ${err?.message || err}` });
    return byOid;
  }
  let pos = 0;
  while (pos < batchBuf.length) {
    const nl = batchBuf.indexOf(0x0a, pos);
    if (nl === -1) {
      findings.push({ rule: 'git-ls-files-failed', file: '.git', line: 0, detail: 'Malformed git cat-file header while inspecting staged blobs' });
      break;
    }
    const header = batchBuf.subarray(pos, nl).toString('utf8');
    pos = nl + 1;
    const sp1 = header.indexOf(' ');
    const sp2 = header.indexOf(' ', sp1 + 1);
    if (sp1 === -1 || header.endsWith(' missing') || sp2 === -1) {
      findings.push({ rule: 'git-ls-files-failed', file: '.git', line: 0, detail: `Unexpected git cat-file object status: ${header}` });
      if (header.endsWith(' missing')) continue;
      break;
    }
    const oid = header.slice(0, sp1);
    const type = header.slice(sp1 + 1, sp2);
    const size = Number(header.slice(sp2 + 1));
    if (!Number.isFinite(size) || size < 0 || pos + size > batchBuf.length) {
      findings.push({ rule: 'git-ls-files-failed', file: '.git', line: 0, detail: `Malformed git cat-file object size for ${oid}` });
      break;
    }
    const blob = batchBuf.subarray(pos, pos + size);
    pos += size;
    if (batchBuf[pos] === 0x0a) pos += 1;
    if (type === 'blob') byOid.set(oid, blob);
    else findings.push({ rule: 'git-ls-files-failed', file: '.git', line: 0, detail: `Unexpected git object type ${type} for ${oid}` });
  }
  return byOid;
}

function checkTrackedGitArtifacts(repoRoot, findings) {
  const trackedFiles = new Set();
  const trackedDirs = new Set();
  if (!existsSync(join(repoRoot, '.git'))) return { trackedFiles, trackedDirs };
  let output;
  try {
    output = execFileSync('git', ['ls-files', '--stage', '-z'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    findings.push({
      rule: 'git-ls-files-failed',
      file: '.git',
      line: 0,
      detail: `Failed to inspect git-tracked files via git ls-files: ${err?.message || err}`,
    });
    return { trackedFiles, trackedDirs };
  }
  const stagedEntries = [];
  for (const record of output.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab === -1) continue;
    const [mode, oid] = record.slice(0, tab).split(/\s+/);
    const relPosix = record.slice(tab + 1);
    if (!relPosix) continue;
    trackedFiles.add(relPosix);
    for (let idx = relPosix.indexOf('/'); idx !== -1; idx = relPosix.indexOf('/', idx + 1)) {
      trackedDirs.add(relPosix.slice(0, idx));
    }
    if (mode === '120000') {
      findings.push({ rule: 'symlink', file: relPosix, line: 0, detail: 'Git-staged symlink is forbidden in repository' });
      continue;
    }
    if (hasForbiddenArtifactName(relPosix, { includeLogs: true })) {
      findings.push({ rule: 'tracked-artifact', file: relPosix, line: 0, detail: 'Forbidden transcript, SQLite, or log artifact tracked in git' });
      continue;
    }
    if ((mode === '100644' || mode === '100755') && oid) stagedEntries.push({ relPosix, oid });
  }
  const uniqueOids = [...new Set(stagedEntries.map(e => e.oid))];
  const blobsByOid = readGitStagedBlobs(repoRoot, uniqueOids, findings);
  for (const { relPosix, oid } of stagedEntries) {
    const blob = blobsByOid.get(oid);
    if (!blob) {
      findings.push({ rule: 'git-ls-files-failed', file: relPosix, line: 0, detail: `Missing staged blob ${oid} during git cat-file scan` });
      continue;
    }
    const fullPath = join(repoRoot, ...relPosix.split('/'));
    let matchesWt = false;
    try {
      const st = lstatSync(fullPath);
      if (!st.isSymbolicLink() && st.isFile()) matchesWt = Buffer.compare(readFileSync(fullPath), blob) === 0;
    } catch { /* missing or unreadable in working tree: scan staged blob */ }
    if (!matchesWt) scanTextBuffer(blob, relPosix, findings);
  }
  return { trackedFiles, trackedDirs };
}

function scanTextFile(filePath, relPosix, findings) {
  return scanTextBuffer(readFileSync(filePath), relPosix, findings);
}

export function runPrivacyScan({ repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..') } = {}) {
  const resolvedRoot = resolve(repoRoot);
  const matchers = loadGitignoreMatchers(resolvedRoot);
  const findings = [];
  let scannedFiles = 0;
  let skippedBinaryFiles = 0;

  validateManifests(resolvedRoot, findings);
  const { trackedFiles, trackedDirs } = checkTrackedGitArtifacts(resolvedRoot, findings);

  function walk(dirPath, inIgnoredAncestor = false) {
    for (const name of readdirSync(dirPath).sort()) {
      const fullPath = join(dirPath, name);
      const relPosix = relative(resolvedRoot, fullPath).split('\\').join('/');
      const inRuntimeDir = /^(src|assets|rules|skills)(\/|$)/.test(relPosix);
      if (inIgnoredAncestor && !inRuntimeDir && !trackedFiles.has(relPosix) && !trackedDirs.has(relPosix)) continue;
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink()) {
        if (!ALWAYS_SKIP_DIRS.has(name)) findings.push({ rule: 'symlink', file: relPosix, line: 0, detail: 'Symlinks are forbidden in repository' });
        continue;
      }
      if (st.isDirectory()) {
        if (name === '.git') continue;
        const ignoredDir = !inRuntimeDir && (inIgnoredAncestor || name === 'node_modules' || isIgnoredEntry(name, true, matchers));
        if (ignoredDir && !trackedDirs.has(relPosix)) continue;
        walk(fullPath, ignoredDir);
        continue;
      }
      if (st.isFile()) {
        const isTracked = trackedFiles.has(relPosix);
        if (hasForbiddenArtifactName(name) && (!inIgnoredAncestor || isTracked)) {
          findings.push({ rule: 'transcript-artifact', file: relPosix, line: 0, detail: 'Raw transcript or SQLite artifact file is forbidden in repository' });
          continue;
        }
        if (!inRuntimeDir && !isTracked && (inIgnoredAncestor || isIgnoredEntry(name, false, matchers))) continue;
        if (scanTextFile(fullPath, relPosix, findings)) scannedFiles += 1;
        else skippedBinaryFiles += 1;
      }
    }
  }

  walk(resolvedRoot);
  return { status: findings.length === 0 ? 'PASS' : 'FAIL', scannedFiles, skippedBinaryFiles, findingCount: findings.length, findings };
}

function parseCliArgs(argv) {
  let repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') help = true;
    else if (arg === '--root' || arg.startsWith('--root=')) {
      const val = arg === '--root' ? argv[++i] : arg.slice('--root='.length);
      if (!val || val.startsWith('-')) throw new Error('Option --root requires a directory path.');
      repoRoot = val;
    } else throw new Error(`Unknown option: ${arg}`);
  }
  return { repoRoot, help };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try { return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (isMainModule()) {
  try {
    const { repoRoot, help } = parseCliArgs(process.argv.slice(2));
    if (help) { console.log('Usage: node scripts/privacy-scan.mjs [--root <dir>]'); process.exit(0); }
    const report = runPrivacyScan({ repoRoot });
    console.log(JSON.stringify(report, null, 2));
    process.exit(report.status === 'PASS' ? 0 : 1);
  } catch (err) {
    console.error(JSON.stringify({ status: 'FAIL', error: String(err?.message || err) }, null, 2));
    process.exit(1);
  }
}

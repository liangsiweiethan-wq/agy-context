import { isPlainObject } from './config.mjs';
import {
  SINGLE_PATH_KEYS,
  cleanUserPromptText,
  clipSingleLine,
  extractRegexMatches,
  scanToolCalls,
  stripXmlBlocks,
} from './clean.mjs';

const HTTP_URL_RE = /https?:\/\/[^\s"'<>()[\]]+/gi;
const QUOTED_PATH_RE = /(["'])((?:~\/|\/|[A-Za-z]:[\\/]|\\\\[^\\/\s"']+[\\/])[^"'\r\n\0]+)\1/g;
const UNQUOTED_FS_PATH_RE = /(?:^|[\s(=,:])((?:~\/|\/|[A-Za-z]:[\\/]|\\\\[^\\/\s(=,:]+[\\/])[A-Za-z0-9._@\\/-]+)/g;
const PROSE_PATH_RE = /(?:^|[\s"'`(\[<,;=])((?:~\/|[A-Za-z]:[\\/]|\\\\[^\\/\s"'`(\[<,;=]+[\\/])[A-Za-z0-9._@\\/-]+|\/(?:[A-Za-z0-9._@-]+\/)+[A-Za-z0-9._@-]+\.[A-Za-z][A-Za-z0-9]{0,9})(?=$|[\s"'`)\]>.,:;!?#])/g;
const META_STRIP_TAGS = ['USER_SETTINGS_CHANGE', 'USER_SETTINGS', 'CONTEXT_SUMMARY', 'SYSTEM_MESSAGE'];
const EXPLICIT_DIR_KEYS = ['workspace', 'workspaceRoot', 'workspace_root', 'activeWorkspace', 'active_workspace', 'projectDir', 'project_dir', 'projectRoot', 'project_root', 'workingDirectory', 'working_directory', 'WorkingDirectory', 'cwd', 'Cwd', 'CWD', 'SearchDirectory', 'searchDirectory', 'DirectoryPath', 'directoryPath', 'root', 'Root'];
const EXPLICIT_DIR_ARRAY_KEYS = ['workspaces', 'Workspaces', 'workspaceRoots', 'workspace_roots'];

const BARE_HOME_RE = /^(?:\/(?:users|home)\/[^/]+|[A-Za-z]:\/users\/[^/]+)$/i;
const KNOWN_EXT_RE = /\.(?:mjs|cjs|js|ts|tsx|jsx|json|jsonl|md|markdown|yml|yaml|sqlite|db|py|go|rs|sh|zsh|bash|svg|css|scss|html|htm|toml|ini|cfg|conf|txt|log|xml|env|lock|c|cc|cpp|h|hpp|java|rb|php|swift|kt|sql|csv)$/i;
const KNOWN_FILENAMES = new Set(['makefile', 'dockerfile', 'license', 'readme', 'gemfile', 'rakefile', 'procfile', '.gitignore', '.npmrc']);
const INTRA_PROJECT_DIRS = new Set(['src', 'lib', 'test', 'tests', '__tests__', 'spec', 'scripts', 'docs', 'doc', 'dist', 'build', 'out', 'target', '.git', '.github', '.vscode', '.idea', '.agents', '.venv', 'venv', '__pycache__', 'node_modules', 'vendor', 'fixtures']);
const SYSTEM_ROOT_DIRS = new Set(['', 'users', 'home', 'tmp', 'var', 'etc', 'usr', 'bin', 'sbin', 'opt', 'private', 'system', 'library', 'applications', 'dev', 'proc', 'sys', 'run', 'mnt', 'media', 'windows', 'program files', 'program files (x86)', 'programdata']);
const ACTIVE_WS_RE = /^active\s+workspaces?\s*:\s*(.*)$/i;
const SINGLE_WS_RE = /^(?:command\s+working\s+directory|working\s+directory|workspace\s+root|project\s+directory|workspace(?:\s+path)?|cwd)\s*:\s*(.+)$/i;

function isInternalAntigravityPath(lowerSegs, { isExplicit = false, rootType = null } = {}) {
  if (lowerSegs.includes('.system_generated')) return true;
  const isHome = ((rootType === 'posix' && (lowerSegs[0] === 'users' || lowerSegs[0] === 'home')) || (rootType === 'windows' && lowerSegs[0] === 'users')) && lowerSegs.length >= 2;
  for (let i = 0; i < lowerSegs.length; i += 1) {
    if (lowerSegs[i] === '.agents' && lowerSegs[i + 1] === 'skills' && (i === 0 || (isHome && i === 2))) return true;
    if (lowerSegs[i] !== '.gemini') continue;
    if (lowerSegs[i + 1] === 'cache') return true;
    if ((lowerSegs[i + 1] === 'antigravity' || lowerSegs[i + 1] === 'antigravity-cli') && ['brain', 'builtin', 'plugin_data', 'scratch'].includes(lowerSegs[i + 2])) return true;
    if (lowerSegs[i + 1] === 'config') {
      if (lowerSegs[i + 2] === 'skills' || (lowerSegs[i + 2] === 'plugins' && lowerSegs[i + 4] === 'skills')) return true;
      if (!isExplicit && (lowerSegs[i + 2] === 'plugins' || lowerSegs[i + 2] === 'rules')) return true;
    }
  }
  return false;
}

/** Normalize and sanitize a workspace path candidate, filtering internal Antigravity directories. */
export function normalizeWorkspaceCandidate(raw, { isExplicit = false, treatAsFile = false, trimIntraProject = true } = {}) {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  if (cleaned.length >= 2 && `"'${'`'}`.includes(cleaned[0]) && cleaned[0] === cleaned[cleaned.length - 1]) cleaned = cleaned.slice(1, -1).trim();
  if (!cleaned || cleaned.length > 512 || /[\0\r\n<>]/.test(cleaned) || /^https?:\/\//i.test(cleaned)) return null;
  if (/^file:\/\//i.test(cleaned)) {
    let restUri = cleaned.slice(7);
    if (/^\/[A-Za-z]:[\\/]/.test(restUri)) restUri = restUri.slice(1);
    try { cleaned = decodeURIComponent(restUri); } catch { cleaned = restUri; }
  }

  let rootType = null, rootPrefix = '', rest = '';
  const unc = /^(?:\\\\|\/\/)([^\\/\r\n\0]+)[\\/]([^\\/\r\n\0]+)(?:[\\/](.*))?$/.exec(cleaned);
  const win = /^([A-Za-z]:)[\\/](.*)$/.exec(cleaned);
  if (unc) { rootType = 'unc'; rootPrefix = `//${unc[1]}/${unc[2]}/`; rest = (unc[3] || '').replace(/\\/g, '/'); }
  else if (win) { rootType = 'windows'; rootPrefix = `${win[1]}/`; rest = win[2].replace(/\\/g, '/'); }
  else if (cleaned.startsWith('~/')) { rootType = 'home'; rootPrefix = '~/'; rest = cleaned.slice(2); }
  else if (cleaned.startsWith('/') && !cleaned.startsWith('//')) { rootType = 'posix'; rootPrefix = '/'; rest = cleaned.slice(1); }
  else if (isExplicit && cleaned.length <= 160 && !/[:*?"|]/.test(cleaned)) {
    const rel = cleaned.split(/[\\/]+/).filter((s) => s && s !== '.');
    return isInternalAntigravityPath(rel.map((s) => s.toLowerCase()), { isExplicit }) ? null : clipSingleLine(cleaned, 160);
  } else return null;

  const segs = rest.split(/\/+/).filter((s) => s && s !== '.');
  if (segs.includes('..') || (rootType !== 'unc' && segs.length === 0)) return null;
  if (isInternalAntigravityPath(segs.map((s) => s.toLowerCase()), { isExplicit, rootType })) return null;
  const last = segs[segs.length - 1];
  if (segs.length > 0 && (treatAsFile || (!isExplicit && (KNOWN_EXT_RE.test(last) || KNOWN_FILENAMES.has(last.toLowerCase()))))) segs.pop();
  if (rootType !== 'unc' && segs.length === 0) return null;

  if (trimIntraProject && segs.length > 0) {
    const f = segs[0].toLowerCase();
    let minIdx = rootType === 'unc' ? 0 : 1;
    if (rootType === 'posix') minIdx = (f === 'users' || f === 'home') ? 3 : (['tmp', 'var', 'private', 'opt'].includes(f) ? 2 : 1);
    else if (rootType === 'windows' && f === 'users') minIdx = 3;
    for (let i = minIdx; i < segs.length; i += 1) if (INTRA_PROJECT_DIRS.has(segs[i].toLowerCase())) { segs.length = i; break; }
  }
  if (rootType === 'unc') return clipSingleLine(segs.length > 0 ? `${rootPrefix}${segs.join('/')}` : rootPrefix.slice(0, -1), 160);
  if (segs.length === 0) return null;
  const h = segs[0].toLowerCase();
  if (segs.length === 1 && SYSTEM_ROOT_DIRS.has(h)) return null;
  if (!isExplicit && rootType === 'posix' && ((segs.length === 2 && ['users', 'home', 'var', 'private'].includes(h)) || (segs.length >= 2 && segs.length <= 4 && h === 'var' && segs[1].toLowerCase() === 'folders'))) return null;
  if (!isExplicit && rootType === 'windows' && segs.length === 2 && h === 'users') return null;
  return clipSingleLine(`${rootPrefix}${segs.join('/')}`, 160);
}

/** Return true when `p` represents a bare user home directory. */
export function isBareHomeDir(p, home) {
  if (typeof p !== 'string' || !p) return false;
  const normP = p.replace(/\\/g, '/').replace(/\/+$/, '');
  if (BARE_HOME_RE.test(normP) || normP === '~') return true;
  if (typeof home === 'string' && home.trim()) {
    const normHome = home.trim().replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? normP.toLowerCase() === normHome.toLowerCase() : normP === normHome;
  }
  return false;
}

/** Filter out bare home directories when at least one non-bare workspace is present, capped at `max`. */
export function deprioritizeBareHome(arr, max = 5, home = undefined) {
  if (!Array.isArray(arr) || arr.length === 0) return [];
  const deduped = [...new Set(arr.filter((x) => typeof x === 'string' && x))];
  const hasNonBare = deduped.some((w) => !isBareHomeDir(w, home));
  return (hasNonBare ? deduped.filter((w) => !isBareHomeDir(w, home)) : deduped).slice(0, Math.max(0, max));
}

const addWs = (set, raw, opts) => { if (set.size < 10) { const c = normalizeWorkspaceCandidate(raw, opts); if (c) set.add(c); } };

function scanMetadataHeaders(rawText, set) {
  if (typeof rawText !== 'string' || !rawText) return;
  const cleaned = stripXmlBlocks(rawText, { tags: META_STRIP_TAGS, unwrapTag: null, stripHarness: false });
  const isPathLike = (v) => /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/]|~\/|\/|file:\/\/)/.test(v);
  let inList = false;
  for (const line of cleaned.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('<')) { inList = false; continue; }
    const active = ACTIVE_WS_RE.exec(trimmed);
    if (active) {
      inList = true;
      const inline = active[1].trim();
      if (inline && !/^(?:none|\(none\))$/i.test(inline)) for (const p of inline.split(',')) if (isPathLike(p.trim())) addWs(set, p.trim(), { isExplicit: true, trimIntraProject: false });
      continue;
    }
    if (inList && (trimmed.startsWith('- ') || trimmed.startsWith('* '))) {
      const v = trimmed.slice(2).trim();
      if (isPathLike(v)) addWs(set, v, { isExplicit: true, trimIntraProject: false });
      continue;
    }
    inList = false;
    const single = SINGLE_WS_RE.exec(trimmed);
    if (single && isPathLike(single[1].trim())) addWs(set, single[1].trim(), { isExplicit: true, trimIntraProject: false });
  }
}

/** Extract explicit workspace roots from metadata headers in prompt text. */
export function extractWorkspacesFromMetadata(text) {
  const explicit = new Set();
  scanMetadataHeaders(text, explicit);
  return deprioritizeBareHome([...explicit], 5);
}

/** Extract and rank workspace paths from an array of transcript records. */
export function extractWorkspacesFromRecords(records, opts = {}) {
  if (!Array.isArray(records) || records.length === 0) return [];
  const explicit = new Set(), inferred = new Set();
  const addObjExplicit = (o) => {
    if (!isPlainObject(o)) return;
    for (const k of EXPLICIT_DIR_KEYS) if (typeof o[k] === 'string') addWs(explicit, o[k], { isExplicit: true, trimIntraProject: false });
    for (const k of EXPLICIT_DIR_ARRAY_KEYS) if (Array.isArray(o[k])) for (const e of o[k]) if (typeof e === 'string') addWs(explicit, e, { isExplicit: true, trimIntraProject: false });
  };
  for (const obj of records) {
    if (!isPlainObject(obj)) continue;
    addObjExplicit(obj);
    if (isPlainObject(obj.metadata)) addObjExplicit(obj.metadata);
    scanToolCalls(obj.tool_calls, {
      explicitKeys: EXPLICIT_DIR_KEYS,
      onRawString: (s) => extractRegexMatches(s, [PROSE_PATH_RE], (raw) => addWs(inferred, raw, { isExplicit: false, treatAsFile: false, trimIntraProject: true })),
      onExplicitDir: (d) => addWs(explicit, d, { isExplicit: true, trimIntraProject: true }),
      onArgPath: (p, key, isEdit) => addWs(inferred, p, { isExplicit: false, treatAsFile: isEdit || (SINGLE_PATH_KEYS.includes(key) && key !== 'Path' && key !== 'path'), trimIntraProject: true }),
      onCmd: (c) => extractRegexMatches(c.replace(HTTP_URL_RE, ' '), [QUOTED_PATH_RE, UNQUOTED_FS_PATH_RE], (raw) => { if (!/[*?[\]{}|^$]/.test(raw)) addWs(inferred, raw, { isExplicit: false, treatAsFile: false, trimIntraProject: true }); }),
    });
    if (Array.isArray(obj.files)) for (const f of obj.files) if (typeof f === 'string') addWs(inferred, f, { isExplicit: false, treatAsFile: true, trimIntraProject: true });
    const type = typeof obj.type === 'string' ? obj.type.trim() : '';
    const rawText = (typeof obj.content === 'string' && obj.content) || (typeof obj.response === 'string' && obj.response) || (typeof obj.text === 'string' && obj.text) || (typeof obj.message === 'string' && obj.message) || '';
    if (type === 'USER_INPUT' && rawText) {
      scanMetadataHeaders(rawText, explicit);
      extractRegexMatches(cleanUserPromptText(rawText), [PROSE_PATH_RE], (raw) => addWs(inferred, raw, { isExplicit: false, treatAsFile: false, trimIntraProject: true }));
    } else if (type === 'PLANNER_RESPONSE' && rawText) {
      extractRegexMatches(rawText, [PROSE_PATH_RE], (raw) => addWs(inferred, raw, { isExplicit: false, treatAsFile: false, trimIntraProject: true }));
    }
  }
  return deprioritizeBareHome([...explicit, ...inferred], opts?.max ?? 5, opts?.home);
}

import { closeSync, lstatSync, opendirSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { cleanUserPromptText } from './extractor.mjs';
import {
  openTranscriptReadOnly,
  resolveBrainDir,
  resolveTranscriptSource,
  validateConversationId,
} from './paths.mjs';

export const MAX_DISCOVERY_CANDIDATES = 500;
export const MAX_SESSIONS_SCAN = 120;
export const SESSION_LIST_DEADLINE_MS = 500;

const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 30;
const HEAD_READ_BYTES = 65536;
const TAIL_READ_BYTES = 16384;
const MAX_MIDDLE_USER_SCAN_BYTES = 2 * 1024 * 1024;
const MIDDLE_SCAN_CHUNK_BYTES = 65536;
const MIDDLE_USER_MARKER = Buffer.from('"USER_INPUT"');
const MAX_FIRST_PROMPT_CHARS = 240;
const MAX_WORKSPACE_CHARS = 160;
const MAX_WORKSPACES = 3;

const WINDOWS_ROOTED_RE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/\r\n\0]+\\[^\\/\r\n\0]+)/;
const HTTP_URL_RE = /https?:\/\/[^\s"'<>()[\]]+/gi;
const QUOTED_PATH_RE = /(["'])((?:~\/|\/|[A-Za-z]:[\\/]|\\\\[^\\/\s"']+[\\/])[^"'\r\n\0]+)\1/g;
const UNQUOTED_FS_PATH_RE = /(?:^|[\s(=,:])((?:~\/|\/|[A-Za-z]:[\\/]|\\\\[^\\/\s(=,:]+[\\/])[A-Za-z0-9._@\\/-]+)/g;
const PROSE_FILE_OR_HOME_PATH_RE = /(?:^|[\s"'`(\[<,;=])((?:~\/|[A-Za-z]:[\\/]|\\\\[^\\/\s"'`(\[<,;=]+[\\/])[A-Za-z0-9._@\\/-]+|\/(?:[A-Za-z0-9._@-]+\/)+[A-Za-z0-9._@-]+\.[A-Za-z][A-Za-z0-9]{0,9})(?=$|[\s"'`)\]>.,:;!?#])/g;

const BENIGN_DISCOVERY_ERROR_CODES = new Set([
  'ENOENT',
  'ENOTDIR',
  'INVALID_CONVERSATION_ID',
  'SYMLINK_NOT_ALLOWED',
  'INVALID_TRANSCRIPT_DIR',
  'INVALID_TRANSCRIPT_FILE',
  'PATH_TRAVERSAL_REJECTED',
  'TRANSCRIPT_NOT_FOUND',
]);

const KNOWN_FILE_EXT_RE = /\.(?:mjs|cjs|js|ts|tsx|jsx|json|jsonl|md|markdown|yml|yaml|sqlite|db|py|go|rs|sh|zsh|bash|svg|css|scss|html|htm|toml|ini|cfg|conf|txt|log|xml|env|lock|c|cc|cpp|h|hpp|java|rb|php|swift|kt|sql|csv)$/i;
const KNOWN_FILENAMES = new Set([
  'makefile',
  'dockerfile',
  'license',
  'readme',
  'gemfile',
  'rakefile',
  'procfile',
  '.gitignore',
  '.npmrc',
]);

const INTRA_PROJECT_DIRS = new Set([
  'src',
  'lib',
  'test',
  'tests',
  '__tests__',
  'spec',
  'scripts',
  'docs',
  'doc',
  'dist',
  'build',
  'out',
  'target',
  '.git',
  '.github',
  '.vscode',
  '.idea',
  '.agents',
  '.venv',
  'venv',
  '__pycache__',
  'node_modules',
  'vendor',
  'fixtures',
]);

const SYSTEM_ROOT_DIRS = new Set([
  '',
  'users',
  'home',
  'tmp',
  'var',
  'etc',
  'usr',
  'bin',
  'sbin',
  'opt',
  'private',
  'system',
  'library',
  'applications',
  'dev',
  'proc',
  'sys',
  'run',
  'mnt',
  'media',
  'windows',
  'program files',
  'program files (x86)',
  'programdata',
]);

const EXPLICIT_DIR_KEYS = [
  'workspace',
  'workspaceRoot',
  'workspace_root',
  'activeWorkspace',
  'active_workspace',
  'projectDir',
  'project_dir',
  'projectRoot',
  'project_root',
  'workingDirectory',
  'working_directory',
  'WorkingDirectory',
  'cwd',
  'Cwd',
  'CWD',
  'SearchDirectory',
  'searchDirectory',
  'DirectoryPath',
  'directoryPath',
  'root',
  'Root',
];

const EXPLICIT_DIR_ARRAY_KEYS = ['workspaces', 'Workspaces', 'workspaceRoots', 'workspace_roots'];

const TOOL_FILE_PATH_KEYS = [
  'TargetFile',
  'targetFile',
  'target_file',
  'file',
  'File',
  'filePath',
  'file_path',
  'ScriptPath',
  'scriptPath',
];

const TOOL_AMBIGUOUS_PATH_KEYS = ['Path', 'path'];
const TOOL_ARRAY_PATH_KEYS = ['paths', 'Paths', 'ImagePaths', 'files', 'Files'];
const TOOL_EDIT_ARRAY_KEYS = ['edits', 'Edits'];
const TOOL_COMMAND_KEYS = ['CommandLine', 'commandLine', 'command'];

const ACTIVE_WORKSPACES_HEADER_RE = /^active\s+workspaces?\s*:\s*(.*)$/i;
const SINGLE_WORKSPACE_HEADER_RE = /^(?:command\s+working\s+directory|working\s+directory|workspace\s+root|project\s+directory|workspace(?:\s+path)?|cwd)\s*:\s*(.+)$/i;

function makeCodedError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function safeEndBoundary(str, index) {
  let end = Math.max(0, Math.min(str.length, index));
  if (end > 0 && end < str.length && isLowSurrogate(str.charCodeAt(end)) && isHighSurrogate(str.charCodeAt(end - 1))) {
    end -= 1;
  }
  return end;
}

function clipSingleLine(rawText, maxLen) {
  if (typeof rawText !== 'string' || !rawText || maxLen <= 0) return '';
  const collapsed = rawText.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  if (collapsed.length <= maxLen) return collapsed;
  if (maxLen <= 3) return collapsed.slice(0, safeEndBoundary(collapsed, maxLen));
  const sliced = collapsed.slice(0, safeEndBoundary(collapsed, maxLen - 3)).trimEnd();
  return `${sliced}...`;
}

function sanitizeMetaString(value, maxChars = 64) {
  if (typeof value !== 'string' || !value) return '';
  const cleaned = value.replace(/[\r\n\0]+/g, ' ').trim();
  if (!cleaned) return '';
  return cleaned.length <= maxChars ? cleaned : cleaned.slice(0, safeEndBoundary(cleaned, maxChars));
}

function mtimeNsToIso(mtimeNs) {
  if (typeof mtimeNs !== 'bigint') return '';
  const ms = Math.trunc(Number(mtimeNs / 1000000n));
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

function normalizeWindowsFilterSlashes(str) {
  return WINDOWS_ROOTED_RE.test(str) ? str.replace(/\\/g, '/') : str;
}

function parseOptions(options) {
  if (options !== undefined && options !== null && (typeof options !== 'object' || Array.isArray(options))) {
    throw new TypeError('options must be a plain object');
  }
  const opts = options ?? {};

  const rawLimit = opts.limit ?? DEFAULT_LIMIT;
  if (!Number.isInteger(rawLimit) || rawLimit < 1) {
    throw new Error('limit must be a positive integer');
  }
  const limit = Math.min(MAX_LIMIT, rawLimit);

  let queryFilter = null;
  if (opts.query !== undefined && opts.query !== null) {
    if (typeof opts.query !== 'string') {
      throw new TypeError('query must be a string');
    }
    if (opts.query.includes('\0')) {
      throw new Error('query must not contain NUL bytes');
    }
    const trimmed = opts.query.trim();
    if (trimmed.length > 0) {
      queryFilter = normalizeWindowsFilterSlashes(trimmed).toLowerCase();
    }
  }

  let workspaceFilter = null;
  if (opts.workspace !== undefined && opts.workspace !== null) {
    if (typeof opts.workspace !== 'string') {
      throw new TypeError('workspace must be a string');
    }
    if (opts.workspace.includes('\0')) {
      throw new Error('workspace must not contain NUL bytes');
    }
    const trimmed = opts.workspace.trim();
    if (trimmed.length > 0) {
      workspaceFilter = normalizeWindowsFilterSlashes(trimmed).toLowerCase();
    }
  }

  let includeEmpty = false;
  if (opts.include_empty !== undefined && opts.include_empty !== null) {
    if (typeof opts.include_empty !== 'boolean') {
      throw new TypeError('include_empty must be a boolean');
    }
    includeEmpty = opts.include_empty;
  }

  let includeSubagents = false;
  if (opts.include_subagents !== undefined && opts.include_subagents !== null) {
    if (typeof opts.include_subagents !== 'boolean') {
      throw new TypeError('include_subagents must be a boolean');
    }
    includeSubagents = opts.include_subagents;
  }

  return { limit, queryFilter, workspaceFilter, includeEmpty, includeSubagents };
}

function readFdRange(fd, offset, length) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let totalRead = 0;
  while (totalRead < length) {
    const n = readSync(fd, buf, totalRead, length - totalRead, offset + totalRead);
    if (n === 0) break;
    totalRead += n;
  }
  return totalRead === length ? buf : buf.subarray(0, totalRead);
}

function parseJsonlBufferLines(buf, stripBom = false) {
  if (!buf || buf.length === 0) return [];
  const records = [];
  let cursor = 0;
  let isFirst = stripBom;

  while (cursor < buf.length) {
    const nlIdx = buf.indexOf(0x0a, cursor);
    const lineEndRaw = nlIdx === -1 ? buf.length : nlIdx;
    let lineEnd = lineEndRaw;
    if (lineEnd > cursor && buf[lineEnd - 1] === 0x0d) {
      lineEnd -= 1;
    }

    if (lineEnd > cursor) {
      let lineStr = buf.subarray(cursor, lineEnd).toString('utf8');
      if (isFirst && lineStr.charCodeAt(0) === 0xfeff) {
        lineStr = lineStr.slice(1);
      }
      const trimmed = lineStr.trim();
      if (trimmed) {
        try {
          const parsed = JSON.parse(trimmed);
          if (isPlainObject(parsed)) {
            records.push(parsed);
          }
        } catch {
          // Skip malformed or incomplete JSONL record
        }
      }
    }

    isFirst = false;
    if (nlIdx === -1) break;
    cursor = nlIdx + 1;
  }

  return records;
}

function parseHeadAndTailRecords(fd, sizeBytes) {
  if (sizeBytes <= 0) {
    return {
      headRecords: [],
      tailRecords: [],
      headBuf: Buffer.alloc(0),
      middleScanStart: 0,
      middleScanEnd: 0,
      skipPartialMiddleStart: false,
    };
  }

  if (sizeBytes <= HEAD_READ_BYTES) {
    const fullBuf = readFdRange(fd, 0, sizeBytes);
    const records = parseJsonlBufferLines(fullBuf, true);
    return {
      headRecords: records,
      tailRecords: records,
      headBuf: fullBuf,
      middleScanStart: sizeBytes,
      middleScanEnd: sizeBytes,
      skipPartialMiddleStart: false,
    };
  }

  const headBuf = readFdRange(fd, 0, HEAD_READ_BYTES);
  const lastHeadNl = headBuf.lastIndexOf(0x0a);
  const completeHeadBuf = lastHeadNl === -1 ? Buffer.alloc(0) : headBuf.subarray(0, lastHeadNl);
  const headRecords = parseJsonlBufferLines(completeHeadBuf, true);

  const tailStart = Math.max(0, sizeBytes - TAIL_READ_BYTES);
  const tailLen = sizeBytes - tailStart;
  const tailBuf = readFdRange(fd, tailStart, tailLen);
  let completeTailBuf = tailBuf;
  let middleScanEnd = sizeBytes;
  if (tailStart > 0) {
    const firstTailNl = tailBuf.indexOf(0x0a);
    completeTailBuf = firstTailNl === -1 ? Buffer.alloc(0) : tailBuf.subarray(firstTailNl + 1);
    middleScanEnd = firstTailNl === -1 ? sizeBytes : tailStart + firstTailNl + 1;
  } else {
    middleScanEnd = 0;
  }
  const tailRecords = parseJsonlBufferLines(completeTailBuf, tailStart === 0);

  const middleScanStart = lastHeadNl === -1 ? HEAD_READ_BYTES : lastHeadNl + 1;
  const skipPartialMiddleStart = lastHeadNl === -1;

  return {
    headRecords,
    tailRecords,
    headBuf,
    middleScanStart,
    middleScanEnd,
    skipPartialMiddleStart,
  };
}

function hasNonEmptyJsonHead(headBuf) {
  if (!headBuf || headBuf.length === 0) return false;
  const sample = headBuf
    .subarray(0, Math.min(headBuf.length, 4096))
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart();
  if (!sample) return false;
  return sample.startsWith('{') || sample.includes('"step_index"');
}

function sliceValidUtf8Prefix(buf) {
  if (!buf || buf.length === 0) return '';
  let end = buf.length;
  let contCount = 0;
  while (end > 0 && contCount < 3 && (buf[end - 1] & 0xc0) === 0x80) {
    end -= 1;
    contCount += 1;
  }
  if (end > 0 && (buf[end - 1] & 0x80) !== 0) {
    const leadPos = end - 1;
    const lead = buf[leadPos];
    let expectedLen = 1;
    if ((lead & 0xe0) === 0xc0) expectedLen = 2;
    else if ((lead & 0xf0) === 0xe0) expectedLen = 3;
    else if ((lead & 0xf8) === 0xf0) expectedLen = 4;
    if (leadPos + expectedLen > buf.length) {
      end = leadPos;
    }
  }
  return buf.subarray(0, end).toString('utf8').replace(/^\uFEFF/, '');
}

function scanJsonStringEnd(str, quoteStart) {
  for (let i = quoteStart + 1; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '"') {
      return i;
    }
  }
  return -1;
}

function scanJsonCompoundEnd(str, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '"') {
      const endQuote = scanJsonStringEnd(str, i);
      if (endQuote === -1) return -1;
      i = endQuote;
      continue;
    }
    if (ch === '{' || ch === '[') {
      depth += 1;
    } else if (ch === '}' || ch === ']') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function trimIncompleteTrailingJsonEscape(rawBody) {
  let end = rawBody.length;
  for (let back = 1; back <= 5 && end - back >= 0; back += 1) {
    if (rawBody[end - back] === '\\' && rawBody[end - back + 1] === 'u') {
      let slashes = 0;
      for (let k = end - back; k >= 0 && rawBody[k] === '\\'; k -= 1) {
        slashes += 1;
      }
      if (slashes % 2 === 1) {
        const hexCount = back - 2;
        if (hexCount < 4 && /^[0-9a-fA-F]*$/.test(rawBody.slice(end - back + 2, end))) {
          end -= back;
        }
      }
      break;
    }
  }
  let trailingSlashes = 0;
  for (let k = end - 1; k >= 0 && rawBody[k] === '\\'; k -= 1) {
    trailingSlashes += 1;
  }
  if (trailingSlashes % 2 === 1) {
    end -= 1;
  }
  return rawBody.slice(0, end);
}

function safeParseJsonStringLiteral(literal) {
  try {
    const val = JSON.parse(literal);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

function safeParseTruncatedJsonStringBody(rawBody) {
  const safeBody = trimIncompleteTrailingJsonEscape(rawBody);
  const parsed = safeParseJsonStringLiteral(`"${safeBody}"`);
  if (parsed !== null) {
    // Strip a trailing lone high surrogate left by JSON \uD800..\uDBFF cutoff
    if (parsed.length > 0 && isHighSurrogate(parsed.charCodeAt(parsed.length - 1))) {
      return parsed.slice(0, -1);
    }
    return parsed;
  }
  return safeBody
    .replace(/\\n/g, '\n')
    .replace(/\\r/g, '\r')
    .replace(/\\t/g, '\t')
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\');
}

function skipJsonWhitespace(str, idx) {
  let pos = idx;
  while (pos < str.length) {
    const ch = str[pos];
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') break;
    pos += 1;
  }
  return pos;
}

function parseTruncatedToolCallsArray(rawSlice) {
  const items = [];
  let pos = skipJsonWhitespace(rawSlice, 1);
  while (pos < rawSlice.length) {
    pos = skipJsonWhitespace(rawSlice, pos);
    if (pos >= rawSlice.length || rawSlice[pos] === ']') break;
    if (rawSlice[pos] === ',') {
      pos += 1;
      continue;
    }
    if (rawSlice[pos] !== '{') break;
    const endObj = scanJsonCompoundEnd(rawSlice, pos);
    if (endObj === -1) break;
    try {
      const parsed = JSON.parse(rawSlice.slice(pos, endObj + 1));
      if (isPlainObject(parsed)) items.push(parsed);
    } catch {
      // Ignore malformed tool call entry
    }
    pos = endObj + 1;
  }
  return items;
}

function parseTopLevelJsonPrefix(prefixStr) {
  const fields = Object.create(null);
  let pos = skipJsonWhitespace(prefixStr, 0);
  if (pos >= prefixStr.length || prefixStr[pos] !== '{') {
    return fields;
  }
  pos += 1;

  const COMPOUND_KEYS = new Set(['metadata', 'tool_calls', 'files', 'workspaces', 'Workspaces', 'workspaceRoots', 'workspace_roots']);

  while (pos < prefixStr.length) {
    pos = skipJsonWhitespace(prefixStr, pos);
    if (pos < prefixStr.length && prefixStr[pos] === ',') {
      pos = skipJsonWhitespace(prefixStr, pos + 1);
    }
    if (pos >= prefixStr.length || prefixStr[pos] === '}') break;
    if (prefixStr[pos] !== '"') break;

    const keyEnd = scanJsonStringEnd(prefixStr, pos);
    if (keyEnd === -1) break;
    const key = safeParseJsonStringLiteral(prefixStr.slice(pos, keyEnd + 1));
    pos = skipJsonWhitespace(prefixStr, keyEnd + 1);
    if (key === null || pos >= prefixStr.length || prefixStr[pos] !== ':') break;

    pos = skipJsonWhitespace(prefixStr, pos + 1);
    if (pos >= prefixStr.length) break;

    const valCh = prefixStr[pos];
    if (valCh === '"') {
      const valEnd = scanJsonStringEnd(prefixStr, pos);
      if (valEnd !== -1) {
        const val = safeParseJsonStringLiteral(prefixStr.slice(pos, valEnd + 1));
        if (val !== null) fields[key] = val;
        pos = valEnd + 1;
      } else {
        fields[key] = safeParseTruncatedJsonStringBody(prefixStr.slice(pos + 1));
        break;
      }
    } else if (valCh === '{' || valCh === '[') {
      const valEnd = scanJsonCompoundEnd(prefixStr, pos);
      if (valEnd !== -1) {
        if (COMPOUND_KEYS.has(key)) {
          try {
            fields[key] = JSON.parse(prefixStr.slice(pos, valEnd + 1));
          } catch {
            // Ignore malformed nested value
          }
        }
        pos = valEnd + 1;
      } else {
        if (key === 'tool_calls' && valCh === '[') {
          const partialCalls = parseTruncatedToolCallsArray(prefixStr.slice(pos));
          if (partialCalls.length > 0) fields.tool_calls = partialCalls;
        }
        break;
      }
    } else {
      let valEnd = pos;
      while (valEnd < prefixStr.length && !/[\s,}]/.test(prefixStr[valEnd])) {
        valEnd += 1;
      }
      if (key === 'step_index' && valEnd > pos && valEnd < prefixStr.length) {
        try {
          fields.step_index = JSON.parse(prefixStr.slice(pos, valEnd));
        } catch {
          // Ignore incomplete primitive
        }
      }
      pos = valEnd;
    }
  }

  return fields;
}

function extractPartialFirstLineMetadata(headBuf, mtimeNs, tailRecords = []) {
  const prefixStr = sliceValidUtf8Prefix(headBuf);
  const fields = parseTopLevelJsonPrefix(prefixStr);

  if (
    !fields.type
    && (fields.source === 'USER'
      || typeof fields.content === 'string' && /<(?:USER_REQUEST|ADDITIONAL_METADATA|USER_SETTINGS|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY)\b/.test(fields.content))
  ) {
    fields.type = 'USER_INPUT';
  }

  const recordList = Object.keys(fields).length > 0 ? [fields] : [];
  const meta = extractHeadMetadata(recordList, mtimeNs, tailRecords);

  const approxSteps = Number.isInteger(fields.step_index) && fields.step_index >= 0
    ? fields.step_index + 1
    : 1;

  return {
    ...meta,
    approxSteps,
  };
}

const BARE_HOME_DIR_RE = /^(?:\/(?:users|home)\/[^/]+|[A-Za-z]:\/users\/[^/]+)$/i;

function isBareHomeDir(normalized) {
  return typeof normalized === 'string' && BARE_HOME_DIR_RE.test(normalized);
}

function isInternalAntigravitySegments(lowerSegs, { isExplicit = false, rootType = null } = {}) {
  if (lowerSegs.includes('.system_generated')) return true;
  const isUserHomeRoot =
    (rootType === 'posix' && lowerSegs.length >= 2 && (lowerSegs[0] === 'users' || lowerSegs[0] === 'home'))
    || (rootType === 'windows' && lowerSegs.length >= 2 && lowerSegs[0] === 'users');

  for (let i = 0; i < lowerSegs.length; i += 1) {
    if (lowerSegs[i] === '.agents' && i + 1 < lowerSegs.length && lowerSegs[i + 1] === 'skills') {
      if (i === 0 || (isUserHomeRoot && i === 2)) {
        return true;
      }
    }
    if (lowerSegs[i] !== '.gemini') continue;
    if (i + 1 < lowerSegs.length && lowerSegs[i + 1] === 'cache') {
      return true;
    }
    if (
      i + 2 < lowerSegs.length
      && lowerSegs[i + 1] === 'antigravity'
      && (lowerSegs[i + 2] === 'brain'
        || lowerSegs[i + 2] === 'builtin'
        || lowerSegs[i + 2] === 'plugin_data'
        || lowerSegs[i + 2] === 'scratch')
    ) {
      return true;
    }
    if (i + 2 < lowerSegs.length && lowerSegs[i + 1] === 'config') {
      if (lowerSegs[i + 2] === 'skills') {
        return true;
      }
      if (lowerSegs[i + 2] === 'plugins' && i + 4 < lowerSegs.length && lowerSegs[i + 4] === 'skills') {
        return true;
      }
      if (!isExplicit && (lowerSegs[i + 2] === 'plugins' || lowerSegs[i + 2] === 'rules')) {
        return true;
      }
    }
  }
  return false;
}

function stripSurroundingQuotes(raw) {
  let s = raw.trim();
  if (
    s.length >= 2
    && ((s.startsWith('"') && s.endsWith('"'))
      || (s.startsWith("'") && s.endsWith("'"))
      || (s.startsWith('`') && s.endsWith('`')))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function decodeFileUri(raw) {
  if (!/^file:\/\//i.test(raw)) return raw;
  let rest = raw.slice('file://'.length);
  if (/^\/[A-Za-z]:[\\/]/.test(rest)) {
    rest = rest.slice(1);
  }
  try {
    return decodeURIComponent(rest);
  } catch {
    return rest;
  }
}

function looksLikeFileName(seg) {
  if (!seg) return false;
  return KNOWN_FILE_EXT_RE.test(seg) || KNOWN_FILENAMES.has(seg.toLowerCase());
}

function normalizeWorkspaceCandidate(rawValue, { isExplicit = false, treatAsFile = false, trimIntraProject = true } = {}) {
  if (typeof rawValue !== 'string') return null;
  let cleaned = stripSurroundingQuotes(rawValue);
  if (!cleaned || cleaned.length > 512) return null;
  if (/[\0\r\n<>]/.test(cleaned)) return null;
  if (/^https?:\/\//i.test(cleaned)) return null;
  cleaned = decodeFileUri(cleaned);

  let rootType = null;
  let rootPrefix = '';
  let rest = '';

  const uncMatch = /^(?:\\\\|\/\/)([^\\/\r\n\0]+)[\\/]([^\\/\r\n\0]+)(?:[\\/](.*))?$/.exec(cleaned);
  const winMatch = /^([A-Za-z]:)[\\/](.*)$/.exec(cleaned);
  if (uncMatch) {
    rootType = 'unc';
    rootPrefix = `//${uncMatch[1]}/${uncMatch[2]}/`;
    rest = (uncMatch[3] || '').replace(/\\/g, '/');
  } else if (winMatch) {
    rootType = 'windows';
    rootPrefix = `${winMatch[1]}/`;
    rest = winMatch[2].replace(/\\/g, '/');
  } else if (/^~\//.test(cleaned)) {
    rootType = 'home';
    rootPrefix = '~/';
    rest = cleaned.slice(2);
  } else if (cleaned.startsWith('/') && !cleaned.startsWith('//')) {
    rootType = 'posix';
    rootPrefix = '/';
    rest = cleaned.slice(1);
  } else if (isExplicit && cleaned.length <= MAX_WORKSPACE_CHARS && !/[:*?"|]/.test(cleaned)) {
    const relSegs = cleaned.split(/[\\/]+/).filter((seg) => seg.length > 0 && seg !== '.');
    if (isInternalAntigravitySegments(relSegs.map((s) => s.toLowerCase()), { isExplicit })) {
      return null;
    }
    return clipSingleLine(cleaned, MAX_WORKSPACE_CHARS);
  } else {
    return null;
  }

  const segments = rest.split(/\/+/).filter((seg) => seg.length > 0 && seg !== '.');
  if (segments.includes('..')) return null;
  if (rootType !== 'unc' && segments.length === 0) return null;

  const lowerSegs = segments.map((s) => s.toLowerCase());
  if (isInternalAntigravitySegments(lowerSegs, { isExplicit, rootType })) return null;

  if (segments.length > 0 && (treatAsFile || (!isExplicit && looksLikeFileName(segments[segments.length - 1])))) {
    segments.pop();
  }
  if (rootType !== 'unc' && segments.length === 0) return null;

  if (trimIntraProject && segments.length > 0) {
    const firstLower = segments[0].toLowerCase();
    let minIdx = 1;
    if (rootType === 'unc') {
      minIdx = 0;
    } else if (rootType === 'posix') {
      if (firstLower === 'users' || firstLower === 'home') minIdx = 3;
      else if (firstLower === 'tmp' || firstLower === 'var' || firstLower === 'private' || firstLower === 'opt') minIdx = 2;
    } else if (rootType === 'windows') {
      if (firstLower === 'users') minIdx = 3;
    }
    for (let i = minIdx; i < segments.length; i += 1) {
      if (INTRA_PROJECT_DIRS.has(segments[i].toLowerCase())) {
        segments.length = i;
        break;
      }
    }
  }

  if (rootType === 'unc') {
    const uncNormalized = segments.length > 0 ? `${rootPrefix}${segments.join('/')}` : rootPrefix.slice(0, -1);
    return clipSingleLine(uncNormalized, MAX_WORKSPACE_CHARS);
  }
  if (segments.length === 0) return null;

  const headLower = segments[0].toLowerCase();
  if (segments.length === 1 && SYSTEM_ROOT_DIRS.has(headLower)) return null;

  if (!isExplicit && rootType === 'posix') {
    if (segments.length === 2 && (headLower === 'users' || headLower === 'home' || headLower === 'var' || headLower === 'private')) {
      return null;
    }
    if (segments.length >= 2 && segments.length <= 4 && headLower === 'var' && segments[1].toLowerCase() === 'folders') {
      return null;
    }
  }
  if (!isExplicit && rootType === 'windows' && segments.length === 2 && headLower === 'users') {
    return null;
  }

  const normalized = `${rootPrefix}${segments.join('/')}`;
  return clipSingleLine(normalized, MAX_WORKSPACE_CHARS);
}

function addWorkspaceHint(targetSet, rawValue, opts) {
  if (targetSet.size >= MAX_WORKSPACES * 2) return;
  const candidate = normalizeWorkspaceCandidate(rawValue, opts);
  if (candidate) {
    targetSet.add(candidate);
  }
}

function parseToolArgs(rawArgs) {
  if (isPlainObject(rawArgs)) return rawArgs;
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      return isPlainObject(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

function extractCommandPaths(cmdText, targetSet) {
  if (typeof cmdText !== 'string' || !cmdText) return;
  const scrubbed = cmdText.replace(HTTP_URL_RE, ' ');

  for (const re of [QUOTED_PATH_RE, UNQUOTED_FS_PATH_RE]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(scrubbed)) !== null) {
      const raw = match[2] ?? match[1];
      if (!/[*?[\]{}|^$]/.test(raw)) {
        addWorkspaceHint(targetSet, raw, { isExplicit: false, treatAsFile: false, trimIntraProject: true });
      }
    }
  }
}

function extractProsePaths(text, targetSet) {
  if (typeof text !== 'string' || !text) return;
  const scrubbed = text.replace(HTTP_URL_RE, ' ');
  PROSE_FILE_OR_HOME_PATH_RE.lastIndex = 0;
  let match;
  while ((match = PROSE_FILE_OR_HOME_PATH_RE.exec(scrubbed)) !== null) {
    addWorkspaceHint(targetSet, match[1], { isExplicit: false, treatAsFile: false, trimIntraProject: true });
  }
}

const IGNORED_HEADER_XML_TAGS = [
  'USER_SETTINGS_CHANGE',
  'USER_SETTINGS',
  'CONTEXT_SUMMARY',
  'SYSTEM_MESSAGE',
];
const HARNESS_PREAMBLE_PREFIX = 'The following is a ';
const HARNESS_PREAMBLE_SUFFIX = ' not actually sent by the user.';

function isHarnessSystemMessageMention(text, openStart, openEnd) {
  if (text.startsWith(HARNESS_PREAMBLE_SUFFIX, openEnd)) {
    return true;
  }
  const prefixStart = openStart - HARNESS_PREAMBLE_PREFIX.length;
  return prefixStart >= 0 && text.slice(prefixStart, openStart) === HARNESS_PREAMBLE_PREFIX;
}

function matchXmlOpenTagAt(text, pos, tagNames) {
  for (const tag of tagNames) {
    const needle = `<${tag}`;
    if (!text.startsWith(needle, pos)) continue;
    const afterName = pos + needle.length;
    if (afterName >= text.length) continue;
    const nextCh = text[afterName];
    let matchedEnd = -1;
    if (nextCh === '>') {
      matchedEnd = afterName + 1;
    } else if (nextCh === ' ' || nextCh === '\t') {
      const limit = Math.min(text.length, afterName + 256);
      for (let i = afterName + 1; i < limit; i += 1) {
        const ch = text[i];
        if (ch === '>') {
          matchedEnd = i + 1;
          break;
        }
        if (ch === '<' || ch === '\n' || ch === '\r') {
          break;
        }
      }
    }
    if (matchedEnd !== -1) {
      if (tag === 'SYSTEM_MESSAGE' && isHarnessSystemMessageMention(text, pos, matchedEnd)) {
        continue;
      }
      return { tag, start: pos, end: matchedEnd };
    }
  }
  return null;
}

function matchXmlCloseTagAt(text, pos, tagName) {
  const needle = `</${tagName}`;
  if (!text.startsWith(needle, pos)) return null;
  const afterName = pos + needle.length;
  let i = afterName;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t') && i - afterName < 32) {
    i += 1;
  }
  return i < text.length && text[i] === '>' ? { start: pos, end: i + 1 } : null;
}

function stripBalancedXmlTags(text, tagNames) {
  const out = [];
  let cursor = 0;
  let activeTag = null;
  let depth = 0;

  while (cursor < text.length) {
    const ltIdx = text.indexOf('<', cursor);
    if (ltIdx === -1) {
      if (activeTag === null) {
        out.push(text.slice(cursor));
      }
      break;
    }

    if (activeTag === null) {
      const openMatch = matchXmlOpenTagAt(text, ltIdx, tagNames);
      if (openMatch) {
        out.push(text.slice(cursor, ltIdx));
        activeTag = openMatch.tag;
        depth = 1;
        cursor = openMatch.end;
        continue;
      }
      out.push(text.slice(cursor, ltIdx + 1));
      cursor = ltIdx + 1;
      continue;
    }

    const closeMatch = matchXmlCloseTagAt(text, ltIdx, activeTag);
    if (closeMatch) {
      depth -= 1;
      cursor = closeMatch.end;
      if (depth === 0) {
        out.push('\n');
        activeTag = null;
      }
      continue;
    }

    const nestedOpen = matchXmlOpenTagAt(text, ltIdx, [activeTag]);
    if (nestedOpen) {
      depth += 1;
      cursor = nestedOpen.end;
      continue;
    }

    cursor = ltIdx + 1;
  }

  return out.join('');
}

function extractMetadataHeaderWorkspaces(rawText, explicitSet) {
  if (typeof rawText !== 'string' || !rawText) return;
  const cleanedText = stripBalancedXmlTags(rawText.replace(/\r\n/g, '\n'), IGNORED_HEADER_XML_TAGS);
  const lines = cleanedText.split('\n');
  let inActiveList = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('<')) {
      inActiveList = false;
      continue;
    }

    const activeMatch = ACTIVE_WORKSPACES_HEADER_RE.exec(trimmed);
    if (activeMatch) {
      inActiveList = true;
      const inlineVal = activeMatch[1].trim();
      if (inlineVal && !/^(?:none|\(none\))$/i.test(inlineVal)) {
        for (const part of inlineVal.split(',')) {
          const val = part.trim();
          if (/^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/]|~\/|\/|file:\/\/)/.test(val)) {
            addWorkspaceHint(explicitSet, val, { isExplicit: true, trimIntraProject: false });
          }
        }
      }
      continue;
    }

    if (inActiveList) {
      if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
        const val = trimmed.slice(2).trim();
        if (/^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/]|~\/|\/|file:\/\/)/.test(val)) {
          addWorkspaceHint(explicitSet, val, { isExplicit: true, trimIntraProject: false });
        }
        continue;
      }
      inActiveList = false;
    }

    const headerMatch = SINGLE_WORKSPACE_HEADER_RE.exec(trimmed);
    if (headerMatch) {
      const val = headerMatch[1].trim();
      if (/^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/]|~\/|\/|file:\/\/)/.test(val)) {
        addWorkspaceHint(explicitSet, val, { isExplicit: true, trimIntraProject: false });
      }
    }
  }
}

function collectExplicitFromObject(obj, explicitSet) {
  if (!isPlainObject(obj)) return;
  for (const key of EXPLICIT_DIR_KEYS) {
    if (typeof obj[key] === 'string') {
      addWorkspaceHint(explicitSet, obj[key], { isExplicit: true, trimIntraProject: false });
    }
  }
  for (const key of EXPLICIT_DIR_ARRAY_KEYS) {
    if (Array.isArray(obj[key])) {
      for (const entry of obj[key]) {
        if (typeof entry === 'string') {
          addWorkspaceHint(explicitSet, entry, { isExplicit: true, trimIntraProject: false });
        }
      }
    }
  }
}

function collectToolCallWorkspaces(toolCalls, explicitSet, inferredSet) {
  if (!Array.isArray(toolCalls)) return;
  for (const tc of toolCalls) {
    if (!isPlainObject(tc)) continue;
    const rawArgs = tc.args !== undefined ? tc.args : tc.arguments;
    const args = parseToolArgs(rawArgs);
    if (!args) {
      if (typeof rawArgs === 'string') {
        extractProsePaths(rawArgs, inferredSet);
      }
      continue;
    }

    for (const key of EXPLICIT_DIR_KEYS) {
      if (typeof args[key] === 'string') {
        addWorkspaceHint(explicitSet, args[key], { isExplicit: true, trimIntraProject: true });
      }
    }
    for (const key of TOOL_FILE_PATH_KEYS) {
      if (typeof args[key] === 'string') {
        addWorkspaceHint(inferredSet, args[key], { isExplicit: false, treatAsFile: true, trimIntraProject: true });
      }
    }
    for (const key of TOOL_AMBIGUOUS_PATH_KEYS) {
      if (typeof args[key] === 'string') {
        addWorkspaceHint(inferredSet, args[key], { isExplicit: false, treatAsFile: false, trimIntraProject: true });
      }
    }
    for (const key of TOOL_ARRAY_PATH_KEYS) {
      if (Array.isArray(args[key])) {
        for (const entry of args[key]) {
          if (typeof entry === 'string') {
            addWorkspaceHint(inferredSet, entry, { isExplicit: false, treatAsFile: false, trimIntraProject: true });
          }
        }
      }
    }
    for (const editKey of TOOL_EDIT_ARRAY_KEYS) {
      if (Array.isArray(args[editKey])) {
        for (const edit of args[editKey]) {
          if (!isPlainObject(edit)) continue;
          for (const key of [...TOOL_FILE_PATH_KEYS, ...TOOL_AMBIGUOUS_PATH_KEYS]) {
            if (typeof edit[key] === 'string') {
              addWorkspaceHint(inferredSet, edit[key], { isExplicit: false, treatAsFile: true, trimIntraProject: true });
            }
          }
        }
      }
    }
    for (const cmdKey of TOOL_COMMAND_KEYS) {
      if (typeof args[cmdKey] === 'string') {
        extractCommandPaths(args[cmdKey], inferredSet);
      }
    }
    if (Array.isArray(args.commands)) {
      for (const cmd of args.commands) {
        if (typeof cmd === 'string') {
          extractCommandPaths(cmd, inferredSet);
        }
      }
    }
  }
}

function extractHeadMetadata(headRecords, mtimeNs, tailRecords = []) {
  let startedAt = '';
  let firstPrompt = '';
  let hasUserInput = false;
  const explicitWorkspaces = new Set();
  const inferredWorkspaces = new Set();

  for (const obj of headRecords) {
    if (!startedAt && typeof obj.created_at === 'string' && obj.created_at.trim().length > 0) {
      startedAt = sanitizeMetaString(obj.created_at, 64);
    }

    collectExplicitFromObject(obj, explicitWorkspaces);
    if (isPlainObject(obj.metadata)) {
      collectExplicitFromObject(obj.metadata, explicitWorkspaces);
    }
    collectToolCallWorkspaces(obj.tool_calls, explicitWorkspaces, inferredWorkspaces);

    if (Array.isArray(obj.files)) {
      for (const fileItem of obj.files) {
        if (typeof fileItem === 'string') {
          addWorkspaceHint(inferredWorkspaces, fileItem, { isExplicit: false, treatAsFile: true, trimIntraProject: true });
        }
      }
    }

    const type = typeof obj.type === 'string' ? obj.type.trim() : '';
    if (type === 'USER_INPUT') {
      hasUserInput = true;
      const rawPrompt =
        (typeof obj.content === 'string' && obj.content.length > 0 ? obj.content : '')
        || (typeof obj.text === 'string' && obj.text.length > 0 ? obj.text : '')
        || (typeof obj.message === 'string' && obj.message.length > 0 ? obj.message : '');

      if (rawPrompt) {
        extractMetadataHeaderWorkspaces(rawPrompt, explicitWorkspaces);
        const cleaned = cleanUserPromptText(rawPrompt);
        if (typeof cleaned === 'string' && cleaned.length > 0) {
          extractProsePaths(cleaned, inferredWorkspaces);
          if (!firstPrompt) {
            firstPrompt = clipSingleLine(cleaned, MAX_FIRST_PROMPT_CHARS);
          }
        }
      }
    } else if (type === 'PLANNER_RESPONSE') {
      const rawReply =
        (typeof obj.content === 'string' && obj.content.length > 0 ? obj.content : '')
        || (typeof obj.response === 'string' && obj.response.length > 0 ? obj.response : '')
        || (typeof obj.text === 'string' && obj.text.length > 0 ? obj.text : '');
      if (rawReply) {
        extractProsePaths(rawReply, inferredWorkspaces);
      }
    }
  }

  // If USER_INPUT fell outside the 64 KiB head window (e.g. long initial SYSTEM_MESSAGE), scan tailRecords.
  if ((!hasUserInput || !firstPrompt) && Array.isArray(tailRecords) && tailRecords.length > 0) {
    for (const obj of tailRecords) {
      if (!obj || typeof obj !== 'object') continue;
      const type = typeof obj.type === 'string' ? obj.type.trim() : '';
      if (type !== 'USER_INPUT') continue;
      hasUserInput = true;
      if (!firstPrompt) {
        const rawPrompt =
          (typeof obj.content === 'string' && obj.content.length > 0 ? obj.content : '')
          || (typeof obj.text === 'string' && obj.text.length > 0 ? obj.text : '')
          || (typeof obj.message === 'string' && obj.message.length > 0 ? obj.message : '');
        if (rawPrompt) {
          extractMetadataHeaderWorkspaces(rawPrompt, explicitWorkspaces);
          const cleaned = cleanUserPromptText(rawPrompt);
          if (cleaned) {
            firstPrompt = clipSingleLine(cleaned, MAX_FIRST_PROMPT_CHARS);
          }
        }
      }
      if (firstPrompt) break;
    }
  }

  if (!startedAt) {
    startedAt = mtimeNsToIso(mtimeNs);
  }

  const firstHeadType = headRecords.length > 0 && typeof headRecords[0]?.type === 'string'
    ? headRecords[0].type.trim()
    : '';
  const isSubagent = !hasUserInput && !firstPrompt && firstHeadType === 'SYSTEM_MESSAGE';

  const combinedCandidates = [...explicitWorkspaces];
  for (const w of inferredWorkspaces) {
    if (!explicitWorkspaces.has(w)) {
      combinedCandidates.push(w);
    }
  }
  const hasNonBareHome = combinedCandidates.some((w) => !isBareHomeDir(w));
  const filteredCandidates = hasNonBareHome
    ? combinedCandidates.filter((w) => !isBareHomeDir(w))
    : combinedCandidates;

  const mergedWorkspaces = filteredCandidates.slice(0, MAX_WORKSPACES);

  return {
    startedAt,
    firstPrompt,
    workspaces: mergedWorkspaces,
    isSubagent,
    hasUserInput,
    firstHeadType,
  };
}

function parseMiddleLineForUserInput(lineBuf, isComplete = true) {
  if (!lineBuf || lineBuf.length === 0) {
    return { kind: 'other', record: null };
  }
  if (isComplete && lineBuf.length <= HEAD_READ_BYTES) {
    if (!lineBuf.includes(MIDDLE_USER_MARKER)) {
      return { kind: 'other', record: null };
    }
    const trimmed = lineBuf.toString('utf8').replace(/^\uFEFF/, '').trim();
    if (!trimmed) {
      return { kind: 'other', record: null };
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed) && typeof parsed.type === 'string') {
        const type = parsed.type.trim();
        if (type === 'USER_INPUT') {
          return { kind: 'user', record: parsed };
        }
        if (type.length > 0) {
          return { kind: 'other', record: null };
        }
      }
    } catch {
      return { kind: 'unknown', record: null };
    }
    return { kind: 'unknown', record: null };
  }
  const prefixFields = parseTopLevelJsonPrefix(sliceValidUtf8Prefix(lineBuf.subarray(0, HEAD_READ_BYTES)));
  if (isPlainObject(prefixFields) && typeof prefixFields.type === 'string') {
    const type = prefixFields.type.trim();
    if (type === 'USER_INPUT') {
      return { kind: 'user', record: prefixFields };
    }
    if (type.length > 0) {
      return { kind: 'other', record: null };
    }
  }
  return { kind: 'unknown', record: null };
}

/**
 * Bounded middle-slice scan for large SYSTEM_MESSAGE-headed sessions whose USER_INPUT
 * may lie between the 64 KiB head and 16 KiB tail windows. Fails open if the byte cap,
 * deadline, or an unclassified >64 KiB line prevents proving the middle slice is non-user.
 */
function scanMiddleForUserInput(fd, startOffset, endOffset, skipPartialFirst, deadlineAt) {
  if (endOffset <= startOffset) {
    return { found: false, exhaustive: true, record: null };
  }

  let offset = startOffset;
  let bytesScanned = 0;
  let carry = Buffer.alloc(0);
  let skipFirst = skipPartialFirst;
  let skippingLongLine = false;
  let hadUnclassifiedLine = false;

  while (offset < endOffset) {
    if (bytesScanned >= MAX_MIDDLE_USER_SCAN_BYTES) {
      return { found: false, exhaustive: false, record: null };
    }
    if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
      return { found: false, exhaustive: false, record: null };
    }

    const toRead = Math.min(MIDDLE_SCAN_CHUNK_BYTES, endOffset - offset);
    const chunk = readFdRange(fd, offset, toRead);
    if (chunk.length === 0) break;
    offset += chunk.length;
    bytesScanned += chunk.length;

    let pos = 0;
    while (pos < chunk.length) {
      const nlIdx = chunk.indexOf(0x0a, pos);
      if (nlIdx === -1) {
        if (!skipFirst && !skippingLongLine) {
          const tailSlice = chunk.subarray(pos);
          carry = carry.length > 0 ? Buffer.concat([carry, tailSlice]) : Buffer.from(tailSlice);
          if (carry.length >= HEAD_READ_BYTES) {
            const inspected = parseMiddleLineForUserInput(carry, false);
            if (inspected.kind === 'user') {
              return { found: true, exhaustive: false, record: inspected.record };
            }
            if (inspected.kind === 'unknown') {
              hadUnclassifiedLine = true;
            }
            carry = Buffer.alloc(0);
            skippingLongLine = true;
          }
        }
        break;
      }

      if (skipFirst) {
        skipFirst = false;
      } else if (skippingLongLine) {
        skippingLongLine = false;
      } else {
        const linePart = chunk.subarray(pos, nlIdx);
        const fullLine = carry.length > 0 ? Buffer.concat([carry, linePart]) : linePart;
        carry = Buffer.alloc(0);
        const inspected = parseMiddleLineForUserInput(fullLine, true);
        if (inspected.kind === 'user') {
          return { found: true, exhaustive: false, record: inspected.record };
        }
        if (inspected.kind === 'unknown') {
          hadUnclassifiedLine = true;
        }
      }

      pos = nlIdx + 1;
    }
  }

  if (carry.length > 0 && !skipFirst && !skippingLongLine) {
    const inspected = parseMiddleLineForUserInput(carry, false);
    if (inspected.kind === 'user') {
      return { found: true, exhaustive: false, record: inspected.record };
    }
    if (inspected.kind === 'unknown') {
      hadUnclassifiedLine = true;
    }
  }

  return {
    found: false,
    exhaustive: offset >= endOffset && !hadUnclassifiedLine && !skippingLongLine,
    record: null,
  };
}

function extractApproxSteps(tailRecords, headRecords, sizeBytes) {
  for (let i = tailRecords.length - 1; i >= 0; i -= 1) {
    const rec = tailRecords[i];
    if (Number.isInteger(rec.step_index) && rec.step_index >= 0) {
      return rec.step_index + 1;
    }
  }
  if (sizeBytes > HEAD_READ_BYTES) {
    for (let i = headRecords.length - 1; i >= 0; i -= 1) {
      const rec = headRecords[i];
      if (Number.isInteger(rec.step_index) && rec.step_index >= 0) {
        return rec.step_index + 1;
      }
    }
  }
  return 0;
}

function matchesSessionFilters(session, queryFilter, workspaceFilter) {
  if (workspaceFilter !== null) {
    const wsMatch = session.workspaces.some((w) => normalizeWindowsFilterSlashes(w).toLowerCase().includes(workspaceFilter));
    if (!wsMatch) return false;
  }

  if (queryFilter !== null) {
    const idMatch = session.conversation_id.toLowerCase().includes(queryFilter);
    const promptMatch = session.first_prompt.toLowerCase().includes(queryFilter);
    const wsMatch = session.workspaces.some((w) => normalizeWindowsFilterSlashes(w).toLowerCase().includes(queryFilter));
    if (!idMatch && !promptMatch && !wsMatch) return false;
  }

  return true;
}

function isBenignDiscoveryError(err) {
  return Boolean(err && typeof err.code === 'string' && BENIGN_DISCOVERY_ERROR_CODES.has(err.code));
}

function discoverCandidates(brainDir, envOpts, startTime = Date.now()) {
  let dir;
  try {
    dir = opendirSync(brainDir);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { candidates: [], discoveryPartial: false, discoverySkippedErrors: 0 };
    }
    throw err;
  }

  const candidates = [];
  let discoveryPartial = false;
  let discoverySkippedErrors = 0;
  let inspectedEntries = 0;

  try {
    for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
      if (Date.now() - startTime >= SESSION_LIST_DEADLINE_MS) {
        discoveryPartial = true;
        break;
      }
      inspectedEntries += 1;
      if (inspectedEntries > MAX_DISCOVERY_CANDIDATES) {
        discoveryPartial = true;
        break;
      }
      if (entry.isSymbolicLink() || !entry.isDirectory()) {
        continue;
      }

      let safeId;
      let source;
      let fileStat;
      try {
        safeId = validateConversationId(entry.name);
        const entryStat = lstatSync(join(brainDir, safeId));
        if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) {
          continue;
        }
        source = resolveTranscriptSource(safeId, envOpts);
        if (!source.found) {
          continue;
        }
        fileStat = lstatSync(source.path, { bigint: true });
      } catch (err) {
        if (!isBenignDiscoveryError(err)) {
          discoveryPartial = true;
          discoverySkippedErrors += 1;
        }
        continue;
      }

      if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        continue;
      }
      if (fileStat.dev !== source.lstatDev || fileStat.ino !== source.lstatIno) {
        discoveryPartial = true;
        discoverySkippedErrors += 1;
        continue;
      }

      candidates.push({
        conversationId: safeId,
        mtimeNs: fileStat.mtimeNs,
        sizeBytes: Number(fileStat.size),
      });
    }
  } finally {
    try {
      dir.closeSync();
    } catch {
      // Ignore close error
    }
  }

  candidates.sort((a, b) => {
    if (a.mtimeNs !== b.mtimeNs) {
      return a.mtimeNs > b.mtimeNs ? -1 : 1;
    }
    if (a.conversationId < b.conversationId) return -1;
    if (a.conversationId > b.conversationId) return 1;
    return 0;
  });

  return { candidates, discoveryPartial, discoverySkippedErrors };
}

function inspectSessionCandidate(candidate, envOpts, deadlineAt = Infinity) {
  let opened;
  try {
    opened = openTranscriptReadOnly(candidate.conversationId, envOpts);
  } catch {
    return { session: null, skippedError: true };
  }
  if (!opened || !opened.found) {
    return { session: null, skippedError: false };
  }

  try {
    try {
      const sizeBytes = Number(opened.stat.size);
      const mtimeNs = opened.stat.mtimeNs;
      const {
        headRecords,
        tailRecords,
        headBuf,
        middleScanStart,
        middleScanEnd,
        skipPartialMiddleStart,
      } = parseHeadAndTailRecords(opened.fd, sizeBytes);

      const usePartialHead =
        sizeBytes > HEAD_READ_BYTES
        && headRecords.length === 0
        && hasNonEmptyJsonHead(headBuf);
      const meta = usePartialHead
        ? extractPartialFirstLineMetadata(headBuf, mtimeNs, tailRecords)
        : extractHeadMetadata(headRecords, mtimeNs, tailRecords);

      let { startedAt, firstPrompt, workspaces, isSubagent, hasUserInput, firstHeadType } = meta;
      let approxSteps = extractApproxSteps(tailRecords, headRecords, sizeBytes);
      if (approxSteps === 0 && Number.isInteger(meta.approxSteps) && meta.approxSteps > 0) {
        approxSteps = meta.approxSteps;
      }

      if (!hasUserInput && firstHeadType === 'SYSTEM_MESSAGE' && sizeBytes > HEAD_READ_BYTES) {
        const middleRes = scanMiddleForUserInput(
          opened.fd,
          middleScanStart,
          middleScanEnd,
          skipPartialMiddleStart,
          deadlineAt
        );
        if (middleRes.found) {
          hasUserInput = true;
          isSubagent = false;
          const rec = middleRes.record;
          if (rec) {
            const extraWorkspaces = new Set();
            collectExplicitFromObject(rec, extraWorkspaces);
            if (isPlainObject(rec.metadata)) {
              collectExplicitFromObject(rec.metadata, extraWorkspaces);
            }
            const rawPrompt =
              (typeof rec.content === 'string' && rec.content.length > 0 ? rec.content : '')
              || (typeof rec.text === 'string' && rec.text.length > 0 ? rec.text : '')
              || (typeof rec.message === 'string' && rec.message.length > 0 ? rec.message : '');
            if (rawPrompt) {
              extractMetadataHeaderWorkspaces(rawPrompt, extraWorkspaces);
              if (!firstPrompt) {
                const cleaned = cleanUserPromptText(rawPrompt);
                if (cleaned) {
                  firstPrompt = clipSingleLine(cleaned, MAX_FIRST_PROMPT_CHARS);
                }
              }
            }
            if (extraWorkspaces.size > 0) {
              const combined = [...workspaces];
              for (const w of extraWorkspaces) {
                if (!combined.includes(w)) combined.push(w);
              }
              const hasNonBareHome = combined.some((w) => !isBareHomeDir(w));
              workspaces = (hasNonBareHome ? combined.filter((w) => !isBareHomeDir(w)) : combined).slice(0, MAX_WORKSPACES);
            }
          }
        } else if (!middleRes.exhaustive) {
          // Bounded scan hit cap or deadline before scanning the whole file: fail open.
          isSubagent = false;
        }
      }

      const updatedAt = mtimeNsToIso(mtimeNs);

      return {
        session: {
          conversation_id: candidate.conversationId,
          updated_at: updatedAt,
          started_at: startedAt,
          approx_steps: approxSteps,
          size_bytes: sizeBytes,
          first_prompt: firstPrompt,
          workspaces,
        },
        isSubagent,
        skippedError: false,
      };
    } catch {
      return { session: null, skippedError: true };
    }
  } finally {
    try {
      closeSync(opened.fd);
    } catch {
      // Ignore close error
    }
  }
}

/**
 * List recent Antigravity conversation sessions under brainDir in bounded read-only mode.
 */
export function listRecentSessions(options = {}, envOpts = {}) {
  const { limit, queryFilter, workspaceFilter, includeEmpty, includeSubagents } = parseOptions(options);
  const startTime = Date.now();
  const deadlineAt = startTime + SESSION_LIST_DEADLINE_MS;
  const brainDir = resolveBrainDir(envOpts);

  let brainStat;
  try {
    brainStat = lstatSync(brainDir);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { ok: true, sessions: [], total_scanned: 0, partial: false };
    }
    throw err;
  }

  if (brainStat.isSymbolicLink()) {
    throw makeCodedError('Brain directory cannot be a symlink', 'SYMLINK_NOT_ALLOWED');
  }
  if (!brainStat.isDirectory()) {
    throw makeCodedError('Brain directory path is not a directory', 'INVALID_BRAIN_DIR');
  }

  const { candidates, discoveryPartial, discoverySkippedErrors } = discoverCandidates(brainDir, envOpts, startTime);
  const sessions = [];
  let totalScanned = discoverySkippedErrors;
  let partial = discoveryPartial;

  for (let i = 0; i < candidates.length; i += 1) {
    if (sessions.length >= limit) {
      break;
    }
    if (totalScanned >= MAX_SESSIONS_SCAN || Date.now() >= deadlineAt) {
      partial = true;
      break;
    }

    totalScanned += 1;
    const { session, isSubagent, skippedError } = inspectSessionCandidate(candidates[i], envOpts, deadlineAt);
    if (skippedError) {
      partial = true;
      continue;
    }
    if (!session) {
      continue;
    }
    if (!includeEmpty && session.approx_steps === 0 && !session.first_prompt) {
      continue;
    }
    if (!includeSubagents && isSubagent) {
      continue;
    }
    if (!matchesSessionFilters(session, queryFilter, workspaceFilter)) {
      continue;
    }

    sessions.push(isSubagent ? { ...session, is_subagent: true } : session);
  }

  return {
    ok: true,
    sessions,
    total_scanned: totalScanned,
    partial,
  };
}

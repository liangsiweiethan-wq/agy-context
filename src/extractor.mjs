import { readSync } from 'node:fs';
import { extractCjkBigrams } from './tokenizer.mjs';

const HTTP_URL_RE = /https?:\/\/[^\s"'<>()[\]]+/gi;
const SLASHED_FILE_RE = /(?:^|[\s"'`(\[<,;=])((?:\.{0,2}\/|~\/|[A-Za-z]:\\|\/)?(?:[A-Za-z0-9._@-]+(?:\/|\\))+[A-Za-z0-9._@-]+\.[A-Za-z][A-Za-z0-9]{0,9})(?=$|[\s"'`)\]>.,:;!?#])/g;
const STANDALONE_FILE_RE = /(?:^|[\s"'`(\[<,;=])([A-Za-z0-9][A-Za-z0-9._-]*\.(?:mjs|cjs|js|ts|tsx|jsx|json|jsonl|md|yml|yaml|sqlite|db|py|go|rs|sh|zsh|svg|css|html|toml|txt|log))(?=$|[\s"'`)\]>.,:;!?#])/gi;

const MAX_FD_CHUNK_BYTES = 262144;

const PROMPT_XML_TAGS = [
  'ADDITIONAL_METADATA',
  'USER_SETTINGS',
  'USER_SETTINGS_CHANGE',
  'CONTEXT_SUMMARY',
  'USER_REQUEST',
];

const HARNESS_PREAMBLE_PREFIX = 'The following is a ';
const HARNESS_PREAMBLE_SUFFIX = ' not actually sent by the user.';
const HARNESS_USER_PREAMBLE = `${HARNESS_PREAMBLE_PREFIX}<SYSTEM_MESSAGE>${HARNESS_PREAMBLE_SUFFIX}`;
const MAX_HARNESS_PREAMBLE_GAP = 512;

function isHarnessSystemMessageMention(text, openStart, openEnd) {
  if (text.startsWith(HARNESS_PREAMBLE_SUFFIX, openEnd)) {
    return true;
  }
  const prefixStart = openStart - HARNESS_PREAMBLE_PREFIX.length;
  return prefixStart >= 0 && text.slice(prefixStart, openStart) === HARNESS_PREAMBLE_PREFIX;
}

const INJECTED_SYSTEM_PREAMBLE = 'The following system message was injected';

const HARNESS_NOISE_MARKERS = [
  '[AGY-CONTEXT-GUARD REHYDRATE',
  '<CONTEXT_SUMMARY>',
  '# Resuming from a compaction',
  'The following is a <SYSTEM_MESSAGE>',
];

const SINGLE_PATH_KEYS = [
  'Path',
  'path',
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

const ARRAY_PATH_KEYS = ['paths', 'Paths', 'ImagePaths', 'files', 'Files'];
const EDIT_ARRAY_KEYS = ['edits', 'Edits'];
const COMMAND_KEYS = ['CommandLine', 'commandLine', 'command'];

const TOOL_SUMMARY_KEYS = [
  'Path',
  'path',
  'TargetFile',
  'file',
  'paths',
  'CommandLine',
  'toolSummary',
  'query',
  'queries',
  'Action',
  'TaskId',
  'ScriptPath',
];

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function getStringField(value) {
  return typeof value === 'string' && value.length > 0 ? value : '';
}

function normalizeText(str) {
  return str.replace(/\r\n/g, '\n');
}

function safePrefixSlice(text, maxEnd) {
  if (maxEnd <= 0) return '';
  if (maxEnd >= text.length) return text;
  let end = maxEnd;
  const prev = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  if (prev >= 0xD800 && prev <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) {
    end -= 1;
  }
  return text.slice(0, end);
}

function safeSuffixSlice(text, maxTail) {
  if (maxTail <= 0) return '';
  if (maxTail >= text.length) return text;
  let start = text.length - maxTail;
  const prev = text.charCodeAt(start - 1);
  const cur = text.charCodeAt(start);
  if (prev >= 0xD800 && prev <= 0xDBFF && cur >= 0xDC00 && cur <= 0xDFFF) {
    start += 1;
  }
  return text.slice(start);
}

function truncateCap(str, maxChars) {
  if (!str) return '';
  const text = normalizeText(str);
  if (text.length <= maxChars) return text;
  const suffix = '\n...[truncated]';
  if (maxChars <= suffix.length) return safePrefixSlice(text, maxChars);
  return safePrefixSlice(text, maxChars - suffix.length) + suffix;
}

function truncateHeadTail(str, maxChars = 2500, headChars = 1600, tailChars = 800) {
  if (!str) return '';
  const text = normalizeText(str);
  if (text.length <= maxChars) return text;
  const sep = '\n...\n';
  const safeHead = Math.min(headChars, Math.max(0, maxChars - sep.length));
  const safeTail = Math.min(tailChars, Math.max(0, maxChars - sep.length - safeHead));
  return safePrefixSlice(text, safeHead) + sep + safeSuffixSlice(text, safeTail);
}

function addCandidatePath(targetSet, rawPath) {
  if (typeof rawPath !== 'string') return;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > 512) return;
  if (/[\0\r\n]/.test(trimmed)) return;
  if (/^https?:\/\//i.test(trimmed)) return;
  targetSet.add(trimmed);
}

function extractPathsFromText(text, targetSet) {
  if (typeof text !== 'string' || !text) return;
  const scrubbed = text.replace(HTTP_URL_RE, ' ');

  for (const re of [SLASHED_FILE_RE, STANDALONE_FILE_RE]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(scrubbed)) !== null) {
      addCandidatePath(targetSet, match[1]);
    }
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

function formatToolCallSummary(tc) {
  if (!isPlainObject(tc)) return '';
  const name = getStringField(tc.name) || getStringField(tc.tool) || 'unknown_tool';
  const rawArgs = tc.args !== undefined ? tc.args : tc.arguments;
  const parsedArgs = parseToolArgs(rawArgs);

  if (!parsedArgs) {
    if (typeof rawArgs === 'string' && rawArgs.trim()) {
      return `[tool:${name}] ${truncateCap(rawArgs.trim(), 240)}`;
    }
    return `[tool:${name}]`;
  }

  const parts = [];
  for (const key of TOOL_SUMMARY_KEYS) {
    const val = parsedArgs[key];
    if (typeof val === 'string' && val.trim()) {
      parts.push(`${key}=${truncateCap(val.trim(), 160)}`);
    } else if (Array.isArray(val) && val.length > 0) {
      const items = val
        .filter((x) => typeof x === 'string' && x.trim())
        .slice(0, 5)
        .map((x) => truncateCap(x.trim(), 80));
      if (items.length > 0) {
        parts.push(`${key}=[${items.join(', ')}]`);
      }
    }
  }

  for (const editKey of EDIT_ARRAY_KEYS) {
    const edits = parsedArgs[editKey];
    if (Array.isArray(edits) && edits.length > 0) {
      const editPaths = edits
        .map((e) => (isPlainObject(e) ? getStringField(e.path) || getStringField(e.Path) || getStringField(e.TargetFile) : ''))
        .filter(Boolean)
        .slice(0, 5);
      if (editPaths.length > 0) {
        parts.push(`${editKey}=[${editPaths.join(', ')}]`);
      }
    }
  }

  if (parts.length === 0) {
    const keys = Object.keys(parsedArgs).slice(0, 4);
    if (keys.length > 0) {
      return `[tool:${name}] keys=${keys.join(',')}`;
    }
    return `[tool:${name}]`;
  }

  return `[tool:${name}] ${truncateCap(parts.join(' '), 320)}`;
}

function makePreviewText(rawText, maxLen = 240) {
  if (!rawText) return '';
  const collapsed = rawText.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${safePrefixSlice(collapsed, maxLen - 3).trimEnd()}...`;
}

/**
 * Extract deduplicated referenced file paths from tool_calls and user/assistant text mentions.
 */
export function extractReferencedFiles(rawObj) {
  if (!isPlainObject(rawObj)) return [];
  const files = new Set();

  if (Array.isArray(rawObj.tool_calls)) {
    for (const tc of rawObj.tool_calls) {
      if (!isPlainObject(tc)) continue;
      const rawArgs = tc.args !== undefined ? tc.args : tc.arguments;
      const args = parseToolArgs(rawArgs);
      if (!args) {
        if (typeof rawArgs === 'string') {
          extractPathsFromText(rawArgs, files);
        }
        continue;
      }

      for (const key of SINGLE_PATH_KEYS) {
        if (typeof args[key] === 'string') {
          addCandidatePath(files, args[key]);
        }
      }

      for (const key of ARRAY_PATH_KEYS) {
        if (Array.isArray(args[key])) {
          for (const entry of args[key]) {
            if (typeof entry === 'string') {
              addCandidatePath(files, entry);
            }
          }
        }
      }

      for (const editKey of EDIT_ARRAY_KEYS) {
        if (Array.isArray(args[editKey])) {
          for (const edit of args[editKey]) {
            if (!isPlainObject(edit)) continue;
            for (const key of SINGLE_PATH_KEYS) {
              if (typeof edit[key] === 'string') {
                addCandidatePath(files, edit[key]);
              }
            }
          }
        }
      }

      for (const cmdKey of COMMAND_KEYS) {
        if (typeof args[cmdKey] === 'string') {
          extractPathsFromText(args[cmdKey], files);
        }
      }
      if (Array.isArray(args.commands)) {
        for (const cmd of args.commands) {
          if (typeof cmd === 'string') {
            extractPathsFromText(cmd, files);
          }
        }
      }
    }
  }

  const type = getStringField(rawObj.type);
  if (type === 'USER_INPUT' || type === 'PLANNER_RESPONSE') {
    const rawText = getStringField(rawObj.content) || getStringField(rawObj.response) || getStringField(rawObj.text);
    const text = type === 'USER_INPUT' ? cleanUserPromptText(rawText) : rawText;
    if (text) {
      extractPathsFromText(text, files);
    }
  }

  return Array.from(files);
}

function capMetaField(value, maxChars = 64) {
  const raw = getStringField(value);
  if (!raw) return '';
  const singleLine = raw.replace(/[\r\n\0]+/g, ' ').trim();
  return singleLine.length <= maxChars ? singleLine : safePrefixSlice(singleLine, maxChars);
}

function findOpenTag(text, tagName, fromIndex) {
  const needle = `<${tagName}`;
  let pos = fromIndex;
  while (pos < text.length) {
    const idx = text.indexOf(needle, pos);
    if (idx === -1) return null;
    const afterName = idx + needle.length;
    if (afterName >= text.length) return null;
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
      if (tagName === 'SYSTEM_MESSAGE' && isHarnessSystemMessageMention(text, idx, matchedEnd)) {
        pos = matchedEnd;
        continue;
      }
      return { start: idx, end: matchedEnd };
    }
    pos = afterName;
  }
  return null;
}

function matchCloseTagAt(text, idx, needleLen) {
  const afterName = idx + needleLen;
  if (afterName >= text.length) return null;
  let i = afterName;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t') && i - afterName < 32) {
    i += 1;
  }
  return i < text.length && text[i] === '>' ? { start: idx, end: i + 1 } : null;
}

function findCloseTag(text, tagName, fromIndex) {
  const needle = `</${tagName}`;
  let pos = fromIndex;
  while (pos < text.length) {
    const idx = text.indexOf(needle, pos);
    if (idx === -1) return null;
    const matched = matchCloseTagAt(text, idx, needle.length);
    if (matched) return matched;
    pos = idx + needle.length;
  }
  return null;
}

function findLastCloseTag(text, tagName, fromIndex) {
  const needle = `</${tagName}`;
  let searchEnd = text.length;
  while (searchEnd > fromIndex) {
    const idx = text.lastIndexOf(needle, searchEnd - 1);
    if (idx < fromIndex) return null;
    const matched = matchCloseTagAt(text, idx, needle.length);
    if (matched) return matched;
    searchEnd = idx;
  }
  return null;
}

function findBalancedCloseTag(text, tagName, openEnd) {
  let depth = 1;
  let pos = openEnd;
  let lastClose = null;
  while (pos < text.length) {
    const nextClose = findCloseTag(text, tagName, pos);
    if (!nextClose) break;
    const nextOpen = findOpenTag(text, tagName, pos);
    if (nextOpen && nextOpen.start < nextClose.start) {
      depth += 1;
      pos = nextOpen.end;
    } else {
      depth -= 1;
      lastClose = nextClose;
      pos = nextClose.end;
      if (depth === 0) return nextClose;
    }
  }
  return lastClose ?? findLastCloseTag(text, tagName, openEnd);
}

function pushNonEmptyChunk(chunks, str, state) {
  if (!str) return;
  chunks.push(str);
  if (!state.hasNonWhitespace && str.trim() !== '') {
    state.hasNonWhitespace = true;
  }
}

/**
 * Strip outer boilerplate Antigravity XML blocks (including harness-injected
 * USER_SETTINGS_CHANGE and trailing <SYSTEM_MESSAGE> blocks) from USER_INPUT text,
 * unwrap <USER_REQUEST> tags (preserving any literal XML tags pasted inside),
 * and normalize excessive blank lines while preserving readable breaks.
 */
export function cleanUserPromptText(text) {
  if (typeof text !== 'string' || !text) return '';

  const normalized = normalizeText(text);
  const disabled = Object.create(null);
  const cachedOpen = Object.create(null);
  let preambleDisabled = false;
  let cachedPreambleIdx = -1;
  const chunks = [];
  const state = { hasNonWhitespace: false };
  let cursor = 0;

  while (cursor < normalized.length) {
    let earliestTag = null;
    let earliestOpen = null;

    for (const tagName of PROMPT_XML_TAGS) {
      if (disabled[tagName]) continue;
      let match = cachedOpen[tagName];
      if (!match || match.start < cursor) {
        match = findOpenTag(normalized, tagName, cursor);
        if (!match) {
          disabled[tagName] = true;
          continue;
        }
        cachedOpen[tagName] = match;
      }
      if (!earliestOpen || match.start < earliestOpen.start) {
        earliestOpen = match;
        earliestTag = tagName;
      }
    }

    if (!preambleDisabled && cachedPreambleIdx < cursor) {
      cachedPreambleIdx = normalized.indexOf(HARNESS_USER_PREAMBLE, cursor);
      if (cachedPreambleIdx === -1) {
        preambleDisabled = true;
      }
    }

    if (
      !preambleDisabled
      && cachedPreambleIdx !== -1
      && (!earliestOpen || cachedPreambleIdx < earliestOpen.start)
    ) {
      const afterSentence = cachedPreambleIdx + HARNESS_USER_PREAMBLE.length;
      const openSys = findOpenTag(normalized, 'SYSTEM_MESSAGE', afterSentence);
      const gap = openSys ? normalized.slice(afterSentence, openSys.start) : '';
      const hasValidGap = Boolean(
        openSys
        && gap.length <= MAX_HARNESS_PREAMBLE_GAP
        && !gap.trimEnd().includes('\n')
        && !gap.includes(HARNESS_USER_PREAMBLE)
        && (!earliestOpen || openSys.start < earliestOpen.start),
      );
      const closeSys = hasValidGap
        ? findBalancedCloseTag(normalized, 'SYSTEM_MESSAGE', openSys.end)
        : null;

      if (closeSys) {
        const prefix = normalized.slice(cursor, cachedPreambleIdx);
        pushNonEmptyChunk(chunks, prefix, state);
        if (chunks.length > 0 && closeSys.end < normalized.length) {
          const prevChunk = chunks[chunks.length - 1];
          const prevCh = prevChunk[prevChunk.length - 1];
          const nextCh = normalized[closeSys.end];
          if (!/\s/.test(prevCh) && !/\s/.test(nextCh)) {
            chunks.push(' ');
          }
        }
        cursor = closeSys.end;
        continue;
      }

      // Advance monotonically past this unpaired preamble without disabling checks for later valid blocks.
      pushNonEmptyChunk(chunks, normalized.slice(cursor, afterSentence), state);
      cursor = afterSentence;
      continue;
    }

    if (!earliestOpen) break;

    const prefix = normalized.slice(cursor, earliestOpen.start);
    const close = earliestTag === 'USER_REQUEST'
      ? findBalancedCloseTag(normalized, 'USER_REQUEST', earliestOpen.end)
      : findCloseTag(normalized, earliestTag, earliestOpen.end);

    if (!close) {
      if (earliestTag === 'USER_REQUEST' && !state.hasNonWhitespace && prefix.trim() === '') {
        pushNonEmptyChunk(chunks, prefix, state);
        pushNonEmptyChunk(chunks, normalized.slice(earliestOpen.end), state);
        cursor = normalized.length;
        break;
      }
      // Missing closing tag: keep literal tag/text intact without swallowing user content.
      disabled[earliestTag] = true;
      pushNonEmptyChunk(chunks, normalized.slice(cursor, earliestOpen.end), state);
      cursor = earliestOpen.end;
      continue;
    }

    pushNonEmptyChunk(chunks, prefix, state);

    if (earliestTag === 'USER_REQUEST') {
      pushNonEmptyChunk(chunks, normalized.slice(earliestOpen.end, close.start), state);
    } else if (chunks.length > 0 && close.end < normalized.length) {
      const prevChunk = chunks[chunks.length - 1];
      const prevCh = prevChunk[prevChunk.length - 1];
      const nextCh = normalized[close.end];
      if (!/\s/.test(prevCh) && !/\s/.test(nextCh)) {
        chunks.push(' ');
      }
    }

    cursor = close.end;
  }

  const combined = cursor === 0
    ? normalized
    : (cursor < normalized.length ? `${chunks.join('')}${normalized.slice(cursor)}` : chunks.join(''));

  return combined.replace(/\n(?:[ \t]*\n)+/g, '\n\n').trim();
}

function computeIsNoise(type, source, rawContent) {
  if (type === 'SYSTEM_MESSAGE' || type === 'CHECKPOINT') {
    return 1;
  }
  if (
    type !== 'USER_INPUT'
    && type !== 'PLANNER_RESPONSE'
    && type !== 'ERROR_MESSAGE'
    && source.toLowerCase() !== 'error'
    && rawContent
  ) {
    const trimmed = rawContent.trimStart();
    for (const marker of HARNESS_NOISE_MARKERS) {
      if (trimmed.startsWith(marker)) {
        return 1;
      }
    }
    if (trimmed.startsWith(INJECTED_SYSTEM_PREAMBLE)) {
      const afterPreamble = trimmed.slice(
        INJECTED_SYSTEM_PREAMBLE.length,
        INJECTED_SYSTEM_PREAMBLE.length + 256
      );
      for (const marker of HARNESS_NOISE_MARKERS) {
        if (afterPreamble.includes(marker)) {
          return 1;
        }
      }
    }
  }
  return 0;
}

/**
 * Normalize a raw transcript step object into an indexable record, or return null if invalid.
 */
export function normalizeStepRecord(rawObj) {
  if (!isPlainObject(rawObj)) return null;
  if (!Number.isInteger(rawObj.step_index) || rawObj.step_index < 0) return null;

  const stepIndex = rawObj.step_index;
  const source = capMetaField(rawObj.source, 64) || 'UNKNOWN';
  const type = capMetaField(rawObj.type, 64) || 'UNKNOWN';
  const createdAt = capMetaField(rawObj.created_at, 64);
  const files = extractReferencedFiles(rawObj);

  let rawText = '';
  let ftsText = '';
  let rawContentForNoise = '';

  if (type === 'USER_INPUT') {
    const content = getStringField(rawObj.content) || getStringField(rawObj.text) || getStringField(rawObj.message);
    rawText = truncateCap(content, 16000);
    ftsText = truncateCap(cleanUserPromptText(content), 16000);
  } else if (type === 'PLANNER_RESPONSE') {
    const parts = [];
    const content = getStringField(rawObj.content) || getStringField(rawObj.response) || getStringField(rawObj.text);
    if (content) {
      parts.push(truncateCap(content, 16000));
    }
    const thinking = getStringField(rawObj.thinking);
    if (thinking) {
      parts.push(`[thinking] ${truncateCap(thinking, 2000)}`);
    }
    if (Array.isArray(rawObj.tool_calls) && rawObj.tool_calls.length > 0) {
      const summaries = rawObj.tool_calls.map(formatToolCallSummary).filter(Boolean);
      if (summaries.length > 0) {
        parts.push(truncateCap(summaries.join('\n'), 4000));
      }
    }
    const errText = getStringField(rawObj.error);
    if (errText) {
      parts.push(`[error] ${truncateCap(errText, 2000)}`);
    }
    rawText = parts.join('\n').trim();
    ftsText = rawText;
  } else if (type === 'ERROR_MESSAGE') {
    const parts = [];
    const errText = getStringField(rawObj.error);
    const content = getStringField(rawObj.content) || getStringField(rawObj.message);
    if (errText) {
      parts.push(truncateCap(errText, 4000));
    }
    if (content && content !== errText) {
      parts.push(truncateCap(content, 4000));
    }
    rawText = parts.join('\n').trim();
    ftsText = rawText;
  } else {
    const parts = [];
    const content = getStringField(rawObj.content) || getStringField(rawObj.summary) || getStringField(rawObj.message);
    const errText = getStringField(rawObj.error);
    if (content) parts.push(content);
    if (errText && errText !== content) parts.push(`[error] ${errText}`);
    rawContentForNoise = parts.join('\n').trim();
    rawText = truncateHeadTail(rawContentForNoise, 2500, 1600, 800);
    ftsText = rawText;
  }

  const isNoise = computeIsNoise(type, source, rawContentForNoise);

  return {
    step_index: stepIndex,
    source,
    type,
    created_at: createdAt,
    raw_text: rawText,
    fts_text: ftsText,
    cjk_bigrams: extractCjkBigrams(ftsText),
    preview_text: makePreviewText(ftsText),
    is_noise: isNoise,
    files,
  };
}

/**
 * Parse newline-delimited JSON records from a Buffer starting at startByteOffset,
 * stopping before any incomplete non-newline-terminated trailing JSON line.
 */
export function parseJsonlBuffer(buffer, startByteOffset = 0) {
  const buf = Buffer.isBuffer(buffer)
    ? buffer
    : (typeof buffer === 'string' ? Buffer.from(buffer, 'utf8') : Buffer.from(buffer ?? []));

  const offset = Number.isInteger(startByteOffset) && startByteOffset >= 0
    ? Math.min(startByteOffset, buf.length)
    : 0;

  if (offset >= buf.length) {
    return { records: [], nextByteOffset: buf.length, skippedLines: 0 };
  }

  const slice = buf.subarray(offset);
  const records = [];
  let skippedLines = 0;
  let cursor = 0;
  let isFirstLine = offset === 0;

  while (cursor < slice.length) {
    const nlIdx = slice.indexOf(0x0a, cursor);
    if (nlIdx !== -1) {
      let lineEnd = nlIdx;
      if (lineEnd > cursor && slice[lineEnd - 1] === 0x0d) {
        lineEnd -= 1;
      }
      let lineStr = slice.subarray(cursor, lineEnd).toString('utf8');
      if (isFirstLine && lineStr.charCodeAt(0) === 0xfeff) {
        lineStr = lineStr.slice(1);
      }
      isFirstLine = false;
      cursor = nlIdx + 1;

      const trimmed = lineStr.trim();
      if (!trimmed) continue;

      try {
        const parsed = JSON.parse(trimmed);
        if (isPlainObject(parsed)) {
          records.push(parsed);
        } else {
          skippedLines += 1;
        }
      } catch {
        skippedLines += 1;
      }
    } else {
      let tailStr = slice.subarray(cursor).toString('utf8');
      if (isFirstLine && tailStr.charCodeAt(0) === 0xfeff) {
        tailStr = tailStr.slice(1);
      }
      const trimmed = tailStr.trim();
      if (!trimmed) {
        cursor = slice.length;
        break;
      }

      try {
        const parsed = JSON.parse(trimmed);
        if (isPlainObject(parsed)) {
          records.push(parsed);
        } else {
          skippedLines += 1;
        }
        cursor = slice.length;
      } catch {
        // Incomplete in-flight write: stop before this tail
      }
      break;
    }
  }

  return {
    records,
    nextByteOffset: offset + cursor,
    skippedLines,
  };
}

/**
 * Stream and parse newline-delimited JSON steps directly from an open read-only file descriptor
 * in bounded chunks (<= 256 KiB), preserving multi-byte UTF-8 boundaries and incomplete tails.
 */
export function parseJsonlFd(fd, startByteOffset, fileSize, onRecord, options = {}) {
  const rawStart = typeof startByteOffset === 'bigint' ? Number(startByteOffset) : Number(startByteOffset ?? 0);
  const rawEnd = typeof fileSize === 'bigint' ? Number(fileSize) : Number(fileSize ?? 0);
  const startOffset = Number.isFinite(rawStart) && rawStart >= 0 ? Math.trunc(rawStart) : 0;
  const endOffset = Number.isFinite(rawEnd) && rawEnd >= 0 ? Math.trunc(rawEnd) : 0;

  if (startOffset >= endOffset) {
    return {
      nextByteOffset: startOffset,
      processedLines: 0,
      skippedLines: 0,
      timedOut: false,
    };
  }

  const rawDeadline = options?.deadlineAt;
  const hasDeadline = typeof rawDeadline === 'number' && Number.isFinite(rawDeadline);
  const isTimedOut = () => hasDeadline && Date.now() >= rawDeadline;

  if (isTimedOut()) {
    return {
      nextByteOffset: startOffset,
      processedLines: 0,
      skippedLines: 0,
      timedOut: true,
    };
  }

  const reqChunk = Number(options?.chunkBytes);
  const chunkSize = Number.isFinite(reqChunk) && reqChunk > 0
    ? Math.min(MAX_FD_CHUNK_BYTES, Math.trunc(reqChunk))
    : MAX_FD_CHUNK_BYTES;

  const readBuf = Buffer.allocUnsafe(Math.min(chunkSize, endOffset - startOffset));
  let readPos = startOffset;
  let lineStartOffset = startOffset;
  let tailParts = [];
  let tailLen = 0;
  let isFirstLine = startOffset === 0;
  let processedLines = 0;
  let skippedLines = 0;
  let timedOut = false;

  const emitCompleteLine = (lineBuf) => {
    let end = lineBuf.length;
    if (end > 0 && lineBuf[end - 1] === 0x0d) {
      end -= 1;
    }
    let lineStr = lineBuf.subarray(0, end).toString('utf8');
    if (isFirstLine && lineStr.charCodeAt(0) === 0xfeff) {
      lineStr = lineStr.slice(1);
    }
    isFirstLine = false;

    const trimmed = lineStr.trim();
    if (!trimmed) return;

    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      skippedLines += 1;
      return;
    }

    if (!isPlainObject(parsed)) {
      skippedLines += 1;
      return;
    }
    const normalized = normalizeStepRecord(parsed);
    if (!normalized) {
      skippedLines += 1;
      return;
    }
    if (typeof onRecord === 'function') {
      onRecord(normalized);
    }
    processedLines += 1;
  };

  while (!timedOut && readPos < endOffset) {
    if (isTimedOut()) {
      timedOut = true;
      break;
    }

    const want = Math.min(readBuf.length, endOffset - readPos);
    let chunkLen = 0;
    while (chunkLen < want) {
      const n = readSync(fd, readBuf, chunkLen, want - chunkLen, readPos + chunkLen);
      if (n === 0) break;
      chunkLen += n;
    }
    if (chunkLen === 0) break;

    readPos += chunkLen;
    const chunk = readBuf.subarray(0, chunkLen);
    let cursor = 0;

    while (cursor < chunk.length) {
      const nlIdx = chunk.indexOf(0x0a, cursor);
      if (nlIdx === -1) {
        const rem = Buffer.from(chunk.subarray(cursor));
        tailParts.push(rem);
        tailLen += rem.length;
        break;
      }

      const seg = chunk.subarray(cursor, nlIdx);
      const lineBuf = tailParts.length > 0 ? Buffer.concat([...tailParts, seg]) : seg;
      const consumedBytes = tailLen + (nlIdx - cursor) + 1;

      tailParts = [];
      tailLen = 0;
      cursor = nlIdx + 1;
      lineStartOffset += consumedBytes;

      emitCompleteLine(lineBuf);
      if (!timedOut && isTimedOut()) {
        timedOut = true;
        break;
      }
    }
  }

  let nextByteOffset = lineStartOffset;

  if (!timedOut && tailLen > 0) {
    if (isTimedOut()) {
      timedOut = true;
    } else {
      const tailBuf = tailParts.length === 1 ? tailParts[0] : Buffer.concat(tailParts);
      let tailStr = tailBuf.toString('utf8');
      if (isFirstLine && tailStr.charCodeAt(0) === 0xfeff) {
        tailStr = tailStr.slice(1);
      }
      const trimmed = tailStr.trim();

      if (!trimmed) {
        nextByteOffset = lineStartOffset + tailLen;
      } else {
        let parsed;
        let validJson = false;
        try {
          parsed = JSON.parse(trimmed);
          validJson = true;
        } catch {
          // Incomplete trailing partial line without '\n': hold back nextByteOffset before this tail
          nextByteOffset = lineStartOffset;
        }

        if (validJson) {
          if (!isPlainObject(parsed)) {
            skippedLines += 1;
          } else {
            const normalized = normalizeStepRecord(parsed);
            if (!normalized) {
              skippedLines += 1;
            } else {
              if (typeof onRecord === 'function') {
                onRecord(normalized);
              }
              processedLines += 1;
            }
          }
          nextByteOffset = lineStartOffset + tailLen;
        }
      }
    }
  }

  if (!timedOut && isTimedOut()) {
    timedOut = true;
  }

  return {
    nextByteOffset,
    processedLines,
    skippedLines,
    timedOut,
  };
}

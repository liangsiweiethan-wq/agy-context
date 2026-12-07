import { isPlainObject } from './config.mjs';
import {
  deprioritizeBareHome,
  extractWorkspacesFromMetadata,
  extractWorkspacesFromRecords,
  isBareHomeDir,
  normalizeWorkspaceCandidate,
} from './workspace.mjs';

export {
  deprioritizeBareHome,
  extractWorkspacesFromMetadata,
  extractWorkspacesFromRecords,
  isBareHomeDir,
  normalizeWorkspaceCandidate,
};

const HTTP_URL_RE = /https?:\/\/[^\s"'<>()[\]]+/gi;
const SLASHED_FILE_RE = /(?:^|[\s"'`(\[<,;=])((?:\.{0,2}\/|~\/|[A-Za-z]:\\|\/)?(?:[A-Za-z0-9._@-]+(?:\/|\\))+[A-Za-z0-9._@-]+\.[A-Za-z][A-Za-z0-9]{0,9})(?=$|[\s"'`)\]>.,:;!?#])/g;
const STANDALONE_FILE_RE = /(?:^|[\s"'`(\[<,;=])([A-Za-z0-9][A-Za-z0-9._-]*\.(?:mjs|cjs|js|ts|tsx|jsx|json|jsonl|md|yml|yaml|sqlite|db|py|go|rs|sh|zsh|svg|css|html|toml|txt|log))(?=$|[\s"'`)\]>.,:;!?#])/gi;
const PROMPT_XML_TAGS = ['ADDITIONAL_METADATA', 'USER_SETTINGS', 'USER_SETTINGS_CHANGE', 'CONTEXT_SUMMARY', 'USER_REQUEST'];
const HARNESS_PREFIX = 'The following is a ';
const HARNESS_SUFFIX = ' not actually sent by the user.';
const HARNESS_PREAMBLE = `${HARNESS_PREFIX}<SYSTEM_MESSAGE>${HARNESS_SUFFIX}`;
const INJECTED_PREAMBLE = 'The following system message was injected';
const NOISE_MARKERS = ['[AGY-CONTEXT REHYDRATE', '[AGY-CONTEXT-GUARD REHYDRATE', '<CONTEXT_SUMMARY>', '# Resuming from a compaction', 'The following is a <SYSTEM_MESSAGE>'];

export const SINGLE_PATH_KEYS = ['Path', 'path', 'TargetFile', 'targetFile', 'target_file', 'file', 'File', 'filePath', 'file_path', 'ScriptPath', 'scriptPath'];
const ARRAY_PATH_KEYS = ['paths', 'Paths', 'ImagePaths', 'files', 'Files'];
const EDIT_ARRAY_KEYS = ['edits', 'Edits'];
const COMMAND_KEYS = ['CommandLine', 'commandLine', 'command'];

export function safePrefixSlice(text, maxEnd) {
  if (maxEnd <= 0) return '';
  if (maxEnd >= text.length) return text;
  let end = maxEnd;
  if (text.charCodeAt(end - 1) >= 0xD800 && text.charCodeAt(end - 1) <= 0xDBFF && text.charCodeAt(end) >= 0xDC00 && text.charCodeAt(end) <= 0xDFFF) end -= 1;
  return text.slice(0, end);
}

export function safeSuffixSlice(text, maxTail) {
  if (maxTail <= 0) return '';
  if (maxTail >= text.length) return text;
  let start = text.length - maxTail;
  if (text.charCodeAt(start - 1) >= 0xD800 && text.charCodeAt(start - 1) <= 0xDBFF && text.charCodeAt(start) >= 0xDC00 && text.charCodeAt(start) <= 0xDFFF) start += 1;
  return text.slice(start);
}

export function clipSingleLine(rawText, maxLen) {
  if (typeof rawText !== 'string' || !rawText || maxLen <= 0) return '';
  const collapsed = rawText.replace(/\s+/g, ' ').trim();
  if (!collapsed || collapsed.length <= maxLen) return collapsed;
  return maxLen <= 3 ? safePrefixSlice(collapsed, maxLen) : `${safePrefixSlice(collapsed, maxLen - 3).trimEnd()}...`;
}

export function parseToolArgs(rawArgs) {
  if (isPlainObject(rawArgs)) return rawArgs;
  if (typeof rawArgs !== 'string' || !rawArgs.trim()) return null;
  try { const parsed = JSON.parse(rawArgs.trim()); return isPlainObject(parsed) ? parsed : null; } catch { return null; }
}

const isHarnessMention = (text, openStart, openEnd) => text.startsWith(HARNESS_SUFFIX, openEnd)
  || (openStart >= HARNESS_PREFIX.length && text.slice(openStart - HARNESS_PREFIX.length, openStart) === HARNESS_PREFIX);

function findOpenTag(text, tagName, fromIdx) {
  const needle = `<${tagName}`;
  for (let pos = fromIdx; pos < text.length;) {
    const idx = text.indexOf(needle, pos);
    if (idx === -1) return null;
    const after = idx + needle.length;
    if (after >= text.length) return null;
    let end = -1;
    if (text[after] === '>') end = after + 1;
    else if (text[after] === ' ' || text[after] === '\t') {
      for (let i = after + 1; i < Math.min(text.length, after + 256); i += 1) {
        if (text[i] === '>') { end = i + 1; break; }
        if (text[i] === '<' || text[i] === '\n' || text[i] === '\r') break;
      }
    }
    if (end !== -1) {
      if (tagName === 'SYSTEM_MESSAGE' && isHarnessMention(text, idx, end)) { pos = end; continue; }
      return { start: idx, end };
    }
    pos = after;
  }
  return null;
}

function findCloseTag(text, tagName, fromIdx, fromEnd = false) {
  const needle = `</${tagName}`;
  for (let pos = fromEnd ? text.length : fromIdx; fromEnd ? pos > fromIdx : pos < text.length;) {
    const idx = fromEnd ? text.lastIndexOf(needle, pos - 1) : text.indexOf(needle, pos);
    if (idx === -1 || idx < fromIdx) return null;
    let i = idx + needle.length;
    while (i < text.length && (text[i] === ' ' || text[i] === '\t') && i - (idx + needle.length) < 32) i += 1;
    if (i < text.length && text[i] === '>') return { start: idx, end: i + 1 };
    pos = fromEnd ? idx : idx + needle.length;
  }
  return null;
}

function findBalancedCloseTag(text, tagName, openEnd) {
  let depth = 1, pos = openEnd, lastClose = null;
  while (pos < text.length) {
    const nextClose = findCloseTag(text, tagName, pos, false);
    if (!nextClose) break;
    const nextOpen = findOpenTag(text, tagName, pos);
    if (nextOpen && nextOpen.start < nextClose.start) { depth += 1; pos = nextOpen.end; }
    else { depth -= 1; lastClose = nextClose; pos = nextClose.end; if (depth === 0) return nextClose; }
  }
  return lastClose ?? findCloseTag(text, tagName, openEnd, true);
}

/** Strip or unwrap balanced XML tag blocks and optional harness SYSTEM_MESSAGE preamble blocks. */
export function stripXmlBlocks(text, { tags, unwrapTag = null, stripHarness = false }) {
  const normalized = text.replace(/\r\n/g, '\n'), disabled = Object.create(null), cached = Object.create(null), chunks = [];
  let preambleOff = !stripHarness, preambleIdx = -1, cursor = 0, hasNonWs = false;
  const push = (s) => { if (s) { chunks.push(s); if (!hasNonWs && s.trim() !== '') hasNonWs = true; } };
  const padWs = (ch) => { const last = chunks[chunks.length - 1]; if (last && ch && !/\s/.test(last[last.length - 1]) && !/\s/.test(ch)) chunks.push(' '); };

  while (cursor < normalized.length) {
    let earliestTag = null, earliestOpen = null;
    for (const tag of tags) {
      if (disabled[tag]) continue;
      let m = cached[tag];
      if (!m || m.start < cursor) { m = findOpenTag(normalized, tag, cursor); if (!m) { disabled[tag] = true; continue; } cached[tag] = m; }
      if (!earliestOpen || m.start < earliestOpen.start) { earliestOpen = m; earliestTag = tag; }
    }
    if (!preambleOff && preambleIdx < cursor) { preambleIdx = normalized.indexOf(HARNESS_PREAMBLE, cursor); if (preambleIdx === -1) preambleOff = true; }
    if (!preambleOff && preambleIdx !== -1 && (!earliestOpen || preambleIdx < earliestOpen.start)) {
      const after = preambleIdx + HARNESS_PREAMBLE.length, openSys = findOpenTag(normalized, 'SYSTEM_MESSAGE', after);
      const gap = openSys ? normalized.slice(after, openSys.start) : '';
      const valid = openSys && gap.length <= 512 && !gap.trimEnd().includes('\n') && !gap.includes(HARNESS_PREAMBLE) && (!earliestOpen || openSys.start < earliestOpen.start);
      const closeSys = valid ? findBalancedCloseTag(normalized, 'SYSTEM_MESSAGE', openSys.end) : null;
      if (closeSys) {
        push(normalized.slice(cursor, preambleIdx));
        if (closeSys.end < normalized.length) padWs(normalized[closeSys.end]);
        cursor = closeSys.end; continue;
      }
      push(normalized.slice(cursor, after)); cursor = after; continue;
    }
    if (!earliestOpen) break;
    const prefix = normalized.slice(cursor, earliestOpen.start);
    const close = (earliestTag === unwrapTag || earliestTag === 'SYSTEM_MESSAGE')
      ? findBalancedCloseTag(normalized, earliestTag, earliestOpen.end) : findCloseTag(normalized, earliestTag, earliestOpen.end, false);
    if (!close) {
      if (earliestTag === unwrapTag && !hasNonWs && prefix.trim() === '') { push(prefix); push(normalized.slice(earliestOpen.end)); cursor = normalized.length; break; }
      disabled[earliestTag] = true; push(normalized.slice(cursor, earliestOpen.end)); cursor = earliestOpen.end; continue;
    }
    push(prefix);
    if (earliestTag === unwrapTag) push(normalized.slice(earliestOpen.end, close.start));
    else if (close.end < normalized.length) padWs(normalized[close.end]);
    cursor = close.end;
  }
  const combined = cursor === 0 ? normalized : (cursor < normalized.length ? `${chunks.join('')}${normalized.slice(cursor)}` : chunks.join(''));
  return combined.replace(/\n(?:[ \t]*\n)+/g, '\n\n').trim();
}

/** Strip outer XML boilerplate and trailing harness SYSTEM_MESSAGE blocks, unwrapping <USER_REQUEST>. */
export const cleanUserPromptText = (text) => (typeof text === 'string' && text
  ? stripXmlBlocks(text, { tags: PROMPT_XML_TAGS, unwrapTag: 'USER_REQUEST', stripHarness: true })
  : '');

/** Return 1 when a step represents system/checkpoint/rehydration boilerplate noise, else 0. */
export function computeIsNoise(type, source, rawContent) {
  if (type === 'SYSTEM_MESSAGE' || type === 'CHECKPOINT') return 1;
  const srcLower = typeof source === 'string' ? source.toLowerCase() : '';
  if (type !== 'USER_INPUT' && type !== 'PLANNER_RESPONSE' && type !== 'ERROR_MESSAGE' && srcLower !== 'error' && rawContent) {
    const trimmed = rawContent.trimStart();
    if (NOISE_MARKERS.some((m) => trimmed.startsWith(m))) return 1;
    if (trimmed.startsWith(INJECTED_PREAMBLE)) {
      const head = trimmed.slice(INJECTED_PREAMBLE.length, INJECTED_PREAMBLE.length + 256);
      if (NOISE_MARKERS.some((m) => head.includes(m))) return 1;
    }
  }
  return 0;
}

export function scanToolCalls(toolCalls, handlers) {
  if (!Array.isArray(toolCalls)) return;
  for (const tc of toolCalls) {
    if (!isPlainObject(tc)) continue;
    const rawArgs = tc.args !== undefined ? tc.args : tc.arguments, args = parseToolArgs(rawArgs);
    if (!args) { if (typeof rawArgs === 'string') handlers.onRawString(rawArgs); continue; }
    if (handlers.onExplicitDir && handlers.explicitKeys) for (const k of handlers.explicitKeys) if (typeof args[k] === 'string') handlers.onExplicitDir(args[k]);
    for (const k of SINGLE_PATH_KEYS) if (typeof args[k] === 'string') handlers.onArgPath(args[k], k, false);
    for (const k of ARRAY_PATH_KEYS) if (Array.isArray(args[k])) for (const e of args[k]) if (typeof e === 'string') handlers.onArgPath(e, k, false);
    for (const ek of EDIT_ARRAY_KEYS) if (Array.isArray(args[ek])) for (const ed of args[ek]) if (isPlainObject(ed)) for (const k of SINGLE_PATH_KEYS) if (typeof ed[k] === 'string') handlers.onArgPath(ed[k], k, true);
    for (const ck of COMMAND_KEYS) if (typeof args[ck] === 'string') handlers.onCmd(args[ck]);
    if (Array.isArray(args.commands)) for (const c of args.commands) if (typeof c === 'string') handlers.onCmd(c);
  }
}

export function extractRegexMatches(text, res, cb) {
  if (typeof text !== 'string' || !text) return;
  const scrubbed = text.replace(HTTP_URL_RE, ' ');
  for (const re of res) { re.lastIndex = 0; let m; while ((m = re.exec(scrubbed)) !== null) cb(m[2] ?? m[1]); }
}

/** Extract deduplicated referenced file paths from tool_calls and prompt/response text. */
export function extractReferencedFiles(rawObj) {
  if (!isPlainObject(rawObj)) return [];
  const files = new Set();
  const addFile = (p) => { const t = typeof p === 'string' ? p.trim() : ''; if (t && t.length <= 512 && !/[\0\r\n]/.test(t) && !/^https?:\/\//i.test(t)) files.add(t); };
  scanToolCalls(rawObj.tool_calls, {
    onRawString: (s) => extractRegexMatches(s, [SLASHED_FILE_RE, STANDALONE_FILE_RE], addFile),
    onArgPath: (p) => addFile(p),
    onCmd: (c) => extractRegexMatches(c, [SLASHED_FILE_RE, STANDALONE_FILE_RE], addFile),
  });
  const type = typeof rawObj.type === 'string' ? rawObj.type : '';
  if (type === 'USER_INPUT' || type === 'PLANNER_RESPONSE') {
    const raw = (typeof rawObj.content === 'string' && rawObj.content) || (typeof rawObj.response === 'string' && rawObj.response) || (typeof rawObj.text === 'string' && rawObj.text) || '';
    extractRegexMatches(type === 'USER_INPUT' ? cleanUserPromptText(raw) : raw, [SLASHED_FILE_RE, STANDALONE_FILE_RE], addFile);
  }
  return Array.from(files);
}

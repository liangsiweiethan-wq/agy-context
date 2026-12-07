import { readSync } from 'node:fs';
import { extractCjkBigrams } from '../search/tokenizer.mjs';
import { isPlainObject } from './config.mjs';
import {
  cleanUserPromptText,
  clipSingleLine,
  computeIsNoise,
  extractReferencedFiles,
  parseToolArgs,
  safePrefixSlice,
  safeSuffixSlice,
} from './clean.mjs';
import { probeHeadTailMeta } from './probe.mjs';

const MAX_FD_CHUNK_BYTES = 262144;
const TOOL_SUMMARY_KEYS = ['Path', 'path', 'TargetFile', 'file', 'paths', 'CommandLine', 'toolSummary', 'query', 'queries', 'Action', 'TaskId', 'ScriptPath'];

const strField = (v) => (typeof v === 'string' && v.length > 0 ? v : '');
const capMeta = (v, max = 64) => (strField(v) ? safePrefixSlice(strField(v).replace(/[\r\n\0]+/g, ' ').trim(), max) : '');

function truncateCap(str, maxChars) {
  if (!str) return '';
  const text = str.replace(/\r\n/g, '\n');
  if (text.length <= maxChars) return text;
  const suffix = '\n...[truncated]';
  return maxChars <= suffix.length ? safePrefixSlice(text, maxChars) : safePrefixSlice(text, maxChars - suffix.length) + suffix;
}

function truncateHeadTail(str, maxChars = 2500, headChars = 1600, tailChars = 800) {
  if (!str) return '';
  const text = str.replace(/\r\n/g, '\n');
  if (text.length <= maxChars) return text;
  const sep = '\n...\n';
  const safeHead = Math.min(headChars, Math.max(0, maxChars - sep.length));
  return safePrefixSlice(text, safeHead) + sep + safeSuffixSlice(text, Math.min(tailChars, Math.max(0, maxChars - sep.length - safeHead)));
}

function formatToolCallSummary(tc) {
  if (!isPlainObject(tc)) return '';
  const name = strField(tc.name) || strField(tc.tool) || 'unknown_tool', rawArgs = tc.args !== undefined ? tc.args : tc.arguments, parsed = parseToolArgs(rawArgs);
  if (!parsed) return typeof rawArgs === 'string' && rawArgs.trim() ? `[tool:${name}] ${truncateCap(rawArgs.trim(), 240)}` : `[tool:${name}]`;
  const parts = [];
  for (const key of TOOL_SUMMARY_KEYS) {
    const val = parsed[key];
    if (typeof val === 'string' && val.trim()) parts.push(`${key}=${truncateCap(val.trim(), 160)}`);
    else if (Array.isArray(val) && val.length > 0) {
      const items = val.filter((x) => typeof x === 'string' && x.trim()).slice(0, 5).map((x) => truncateCap(x.trim(), 80));
      if (items.length > 0) parts.push(`${key}=[${items.join(', ')}]`);
    }
  }
  for (const ek of ['edits', 'Edits']) {
    if (Array.isArray(parsed[ek]) && parsed[ek].length > 0) {
      const paths = parsed[ek].map((e) => (isPlainObject(e) ? strField(e.path) || strField(e.Path) || strField(e.TargetFile) : '')).filter(Boolean).slice(0, 5);
      if (paths.length > 0) parts.push(`${ek}=[${paths.join(', ')}]`);
    }
  }
  return parts.length > 0 ? `[tool:${name}] ${truncateCap(parts.join(' '), 320)}` : (Object.keys(parsed).length ? `[tool:${name}] keys=${Object.keys(parsed).slice(0, 4).join(',')}` : `[tool:${name}]`);
}

/** Normalize a raw transcript step object into an indexable record, or return null if invalid. */
export function normalizeStepRecord(rawObj) {
  if (!isPlainObject(rawObj) || !Number.isInteger(rawObj.step_index) || rawObj.step_index < 0) return null;
  const source = capMeta(rawObj.source) || 'UNKNOWN', type = capMeta(rawObj.type) || 'UNKNOWN', createdAt = capMeta(rawObj.created_at);
  let rawText = '', ftsText = '', rawContentForNoise = '';

  if (type === 'USER_INPUT') {
    const content = strField(rawObj.content) || strField(rawObj.text) || strField(rawObj.message);
    rawText = truncateCap(content, 16000);
    ftsText = truncateCap(cleanUserPromptText(content), 16000);
  } else if (type === 'PLANNER_RESPONSE') {
    const parts = [], content = strField(rawObj.content) || strField(rawObj.response) || strField(rawObj.text);
    if (content) parts.push(truncateCap(content, 16000));
    if (strField(rawObj.thinking)) parts.push(`[thinking] ${truncateCap(rawObj.thinking, 2000)}`);
    if (Array.isArray(rawObj.tool_calls) && rawObj.tool_calls.length > 0) {
      const s = rawObj.tool_calls.map(formatToolCallSummary).filter(Boolean);
      if (s.length > 0) parts.push(truncateCap(s.join('\n'), 4000));
    }
    if (strField(rawObj.error)) parts.push(`[error] ${truncateCap(rawObj.error, 2000)}`);
    rawText = ftsText = truncateCap(parts.join('\n').trim(), 16000);
  } else if (type === 'ERROR_MESSAGE') {
    const errText = strField(rawObj.error), content = strField(rawObj.content) || strField(rawObj.message);
    rawText = ftsText = truncateCap([errText && truncateCap(errText, 4000), content && content !== errText && truncateCap(content, 4000)].filter(Boolean).join('\n').trim(), 8000);
  } else {
    const content = strField(rawObj.content) || strField(rawObj.summary) || strField(rawObj.message), errText = strField(rawObj.error);
    rawContentForNoise = [content, errText && errText !== content && `[error] ${errText}`].filter(Boolean).join('\n').trim();
    rawText = ftsText = truncateHeadTail(rawContentForNoise, 2500, 1600, 800);
  }

  return {
    step_index: rawObj.step_index, source, type, created_at: createdAt, raw_text: rawText, fts_text: ftsText,
    cjk_bigrams: extractCjkBigrams(ftsText), preview_text: clipSingleLine(ftsText, 240),
    is_noise: computeIsNoise(type, source, rawContentForNoise), files: extractReferencedFiles(rawObj),
  };
}

function parseJsonlLineStr(rawStr, stripBom) {
  const s = (stripBom && rawStr.charCodeAt(0) === 0xfeff ? rawStr.slice(1) : rawStr).trim();
  if (!s) return { kind: 'empty' };
  try { const parsed = JSON.parse(s); return isPlainObject(parsed) ? { kind: 'ok', obj: parsed } : { kind: 'skip' }; } catch { return { kind: 'bad' }; }
}

/** Parse newline-delimited JSON objects from a Buffer, holding back incomplete trailing lines. */
export function parseJsonlBuffer(buffer, startByteOffset = 0) {
  const buf = Buffer.isBuffer(buffer) ? buffer : (typeof buffer === 'string' ? Buffer.from(buffer, 'utf8') : Buffer.from(buffer ?? []));
  const offset = Number.isInteger(startByteOffset) && startByteOffset >= 0 ? Math.min(startByteOffset, buf.length) : 0;
  if (offset >= buf.length) return { records: [], next_byte_offset: buf.length, skipped_lines: 0 };
  const slice = buf.subarray(offset), records = [];
  let skipped = 0, cursor = 0, isFirst = offset === 0;
  while (cursor < slice.length) {
    const nlIdx = slice.indexOf(0x0a, cursor);
    const end = nlIdx !== -1 ? (nlIdx > cursor && slice[nlIdx - 1] === 0x0d ? nlIdx - 1 : nlIdx) : slice.length;
    const res = parseJsonlLineStr(slice.subarray(cursor, end).toString('utf8'), isFirst);
    isFirst = false;
    if (nlIdx !== -1) { cursor = nlIdx + 1; if (res.kind === 'ok') records.push(res.obj); else if (res.kind !== 'empty') skipped += 1; }
    else { if (res.kind !== 'bad') { if (res.kind === 'ok') records.push(res.obj); else if (res.kind !== 'empty') skipped += 1; cursor = slice.length; } break; }
  }
  return { records, next_byte_offset: offset + cursor, skipped_lines: skipped };
}

/** Stream and parse JSONL records from an open read-only fd in <=256KiB UTF-8-safe chunks. */
export function parseJsonlFd(fd, startByteOffset, fileSize, onRecord, options = {}) {
  const startOffset = Number.isFinite(Number(startByteOffset)) && Number(startByteOffset) >= 0 ? Math.trunc(Number(startByteOffset)) : 0;
  const endOffset = Number.isFinite(Number(fileSize)) && Number(fileSize) >= 0 ? Math.trunc(Number(fileSize)) : 0;
  if (startOffset >= endOffset) return { next_byte_offset: startOffset, processed_lines: 0, skipped_lines: 0, timed_out: false };
  const deadlineAt = options?.deadlineAt ?? options?.deadline_at;
  const isTimedOut = () => typeof deadlineAt === 'number' && Number.isFinite(deadlineAt) && Date.now() >= deadlineAt;
  if (isTimedOut()) return { next_byte_offset: startOffset, processed_lines: 0, skipped_lines: 0, timed_out: true };

  const reqChunk = Number(options?.chunkBytes ?? options?.chunk_bytes);
  const chunkSize = Number.isFinite(reqChunk) && reqChunk > 0 ? Math.min(MAX_FD_CHUNK_BYTES, Math.trunc(reqChunk)) : MAX_FD_CHUNK_BYTES;
  const readBuf = Buffer.allocUnsafe(Math.min(chunkSize, endOffset - startOffset));
  let readPos = startOffset, lineStartOffset = startOffset, tailParts = [], tailLen = 0, isFirst = startOffset === 0, processed = 0, skipped = 0, timedOut = false;

  const emitLine = (rawStr, endByteOffset, isTail) => {
    const res = parseJsonlLineStr(rawStr, isFirst);
    isFirst = false;
    if (res.kind === 'empty') return 'advance';
    if (res.kind === 'bad') { if (!isTail) skipped += 1; return isTail ? 'hold' : 'advance'; }
    if (res.kind === 'skip') { skipped += 1; return 'advance'; }
    const norm = normalizeStepRecord(res.obj);
    if (!norm) { skipped += 1; return 'advance'; }
    processed += 1;
    if (typeof onRecord === 'function' && onRecord(norm, endByteOffset) === false) { timedOut = true; return 'stop'; }
    return 'advance';
  };

  while (!timedOut && readPos < endOffset) {
    if (isTimedOut()) { timedOut = true; break; }
    const want = Math.min(readBuf.length, endOffset - readPos);
    let chunkLen = 0;
    while (chunkLen < want) { const n = readSync(fd, readBuf, chunkLen, want - chunkLen, readPos + chunkLen); if (n === 0) break; chunkLen += n; }
    if (chunkLen === 0) break;
    readPos += chunkLen;
    const chunk = readBuf.subarray(0, chunkLen);
    for (let cursor = 0; cursor < chunk.length;) {
      const nlIdx = chunk.indexOf(0x0a, cursor);
      if (nlIdx === -1) { const rem = Buffer.from(chunk.subarray(cursor)); tailParts.push(rem); tailLen += rem.length; break; }
      const lineBuf = tailParts.length > 0 ? Buffer.concat([...tailParts, chunk.subarray(cursor, nlIdx)]) : chunk.subarray(cursor, nlIdx);
      lineStartOffset += tailLen + (nlIdx - cursor) + 1;
      tailParts = []; tailLen = 0; cursor = nlIdx + 1;
      const end = lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d ? lineBuf.length - 1 : lineBuf.length;
      if (emitLine(lineBuf.subarray(0, end).toString('utf8'), lineStartOffset, false) === 'stop' || isTimedOut()) { timedOut = true; break; }
    }
  }

  let nextByteOffset = lineStartOffset;
  if (!timedOut && tailLen > 0) {
    if (isTimedOut()) timedOut = true;
    else {
      const tailBuf = tailParts.length === 1 ? tailParts[0] : Buffer.concat(tailParts);
      if (emitLine(tailBuf.toString('utf8'), lineStartOffset + tailLen, true) !== 'hold') nextByteOffset = lineStartOffset + tailLen;
    }
  }
  if (!timedOut && isTimedOut()) timedOut = true;
  return { next_byte_offset: nextByteOffset, processed_lines: processed, skipped_lines: skipped, timed_out: timedOut };
}

/** Extract fast head+tail session metadata (with partial first-line and <=2MiB middle scan fallback). */
export function readHeadAndTailMeta(fd, sizeBytes, mtimeNs, deadlineAt = Infinity) {
  return probeHeadTailMeta(fd, sizeBytes, mtimeNs, deadlineAt, parseJsonlBuffer);
}

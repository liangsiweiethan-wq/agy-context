import { readSync } from 'node:fs';
import { isPlainObject } from './config.mjs';
import { cleanUserPromptText, clipSingleLine, deprioritizeBareHome, extractWorkspacesFromRecords, safePrefixSlice } from './clean.mjs';

const HEAD_READ_BYTES = 65536;
const TAIL_CHUNK_BYTES = 32768;
const MAX_TAIL_SCAN_BYTES = 512 * 1024;
const MAX_MIDDLE_USER_SCAN_BYTES = 2 * 1024 * 1024;
const MIDDLE_SCAN_CHUNK_BYTES = 65536;
const MIDDLE_USER_MARKER = Buffer.from('"USER_INPUT"');

const strField = (v) => (typeof v === 'string' && v.length > 0 ? v : '');
const capMeta = (v, max = 64) => (strField(v) ? safePrefixSlice(strField(v).replace(/[\r\n\0]+/g, ' ').trim(), max) : '');

function readFdRange(fd, offset, length) {
  if (length <= 0) return { buf: Buffer.alloc(0), shortRead: false };
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) { const n = readSync(fd, buf, total, length - total, offset + total); if (n === 0) break; total += n; }
  return { buf: total === length ? buf : buf.subarray(0, total), shortRead: total < length };
}

function mtimeNsToIso(mtimeNs) {
  if (mtimeNs === undefined || mtimeNs === null) return '';
  const ms = typeof mtimeNs === 'bigint' ? Math.trunc(Number(mtimeNs / 1000000n)) : (typeof mtimeNs === 'string' && /^\d+$/.test(mtimeNs) ? Math.trunc(Number(BigInt(mtimeNs) / 1000000n)) : NaN);
  const d = Number.isFinite(ms) ? new Date(ms) : null;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString() : '';
}

function sliceValidUtf8Prefix(buf) {
  let end = buf.length, cont = 0;
  while (end > 0 && cont < 3 && (buf[end - 1] & 0xc0) === 0x80) { end -= 1; cont += 1; }
  if (end > 0 && (buf[end - 1] & 0x80) !== 0) {
    const lead = buf[end - 1], exp = (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
    if (end - 1 + exp > buf.length) end -= 1;
  }
  return buf.subarray(0, end).toString('utf8').replace(/^\uFEFF/, '');
}

const scanJsonStrEnd = (str, qStart) => { for (let i = qStart + 1; i < str.length; i += 1) { if (str[i] === '\\') i += 1; else if (str[i] === '"') return i; } return -1; };
const scanJsonCompoundEnd = (str, openIdx) => {
  for (let i = openIdx, depth = 0; i < str.length; i += 1) {
    if (str[i] === '"') { const q = scanJsonStrEnd(str, i); if (q === -1) return -1; i = q; }
    else if (str[i] === '{' || str[i] === '[') depth += 1;
    else if ((str[i] === '}' || str[i] === ']') && --depth === 0) return i;
  }
  return -1;
};

function parseTopLevelJsonPrefix(prefixStr) {
  const fields = Object.create(null), skipWs = (i) => { while (i < prefixStr.length && /\s/.test(prefixStr[i])) i += 1; return i; };
  let pos = skipWs(0);
  if (prefixStr[pos] !== '{') return fields;
  pos += 1;
  const COMPOUND = new Set(['metadata', 'tool_calls', 'files', 'workspaces', 'Workspaces', 'workspaceRoots', 'workspace_roots']);
  while (pos < prefixStr.length) {
    pos = skipWs(pos);
    if (prefixStr[pos] === ',') pos = skipWs(pos + 1);
    if (pos >= prefixStr.length || prefixStr[pos] === '}' || prefixStr[pos] !== '"') break;
    const keyEnd = scanJsonStrEnd(prefixStr, pos);
    if (keyEnd === -1) break;
    let key = null;
    try { key = JSON.parse(prefixStr.slice(pos, keyEnd + 1)); } catch { break; }
    pos = skipWs(keyEnd + 1);
    if (typeof key !== 'string' || prefixStr[pos] !== ':') break;
    pos = skipWs(pos + 1);
    if (pos >= prefixStr.length) break;
    const ch = prefixStr[pos];
    if (ch === '"') {
      const valEnd = scanJsonStrEnd(prefixStr, pos);
      if (valEnd !== -1) { try { fields[key] = JSON.parse(prefixStr.slice(pos, valEnd + 1)); } catch { /* ignore */ } pos = valEnd + 1; }
      else {
        let rawBody = prefixStr.slice(pos + 1).replace(/\\u[0-9a-fA-F]{0,3}$/, ''), slashes = 0;
        for (let k = rawBody.length - 1; k >= 0 && rawBody[k] === '\\'; k -= 1) slashes += 1;
        if (slashes % 2 === 1) rawBody = rawBody.slice(0, -1);
        try {
          const s = JSON.parse(`"${rawBody}"`);
          fields[key] = s.length && s.charCodeAt(s.length - 1) >= 0xd800 && s.charCodeAt(s.length - 1) <= 0xdbff ? s.slice(0, -1) : s;
        } catch { fields[key] = rawBody.replace(/\\n/g, '\n').replace(/\\r/g, '\r').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\'); }
        break;
      }
    } else if (ch === '{' || ch === '[') {
      const valEnd = scanJsonCompoundEnd(prefixStr, pos);
      if (valEnd === -1) break;
      if (COMPOUND.has(key)) { try { fields[key] = JSON.parse(prefixStr.slice(pos, valEnd + 1)); } catch { /* ignore */ } }
      pos = valEnd + 1;
    } else {
      let valEnd = pos;
      while (valEnd < prefixStr.length && !/[\s,}]/.test(prefixStr[valEnd])) valEnd += 1;
      if (key === 'step_index' && valEnd > pos && valEnd < prefixStr.length) { try { fields.step_index = JSON.parse(prefixStr.slice(pos, valEnd)); } catch { /* ignore */ } }
      pos = valEnd;
    }
  }
  return fields;
}

function inspectMiddleLine(lineBuf, complete) {
  if (!lineBuf || lineBuf.length === 0) return { kind: 'other', record: null };
  if (complete && lineBuf.length <= HEAD_READ_BYTES) {
    if (!lineBuf.includes(MIDDLE_USER_MARKER)) return { kind: 'other', record: null };
    const t = lineBuf.toString('utf8').replace(/^\uFEFF/, '').trim();
    if (!t) return { kind: 'other', record: null };
    try {
      const obj = JSON.parse(t), tp = isPlainObject(obj) && typeof obj.type === 'string' ? obj.type.trim() : '';
      return tp === 'USER_INPUT' ? { kind: 'user', record: obj } : (tp ? { kind: 'other', record: null } : { kind: 'unknown', record: null });
    } catch { return { kind: 'unknown', record: null }; }
  }
  const fields = parseTopLevelJsonPrefix(sliceValidUtf8Prefix(lineBuf.subarray(0, HEAD_READ_BYTES)));
  const tp = typeof fields.type === 'string' ? fields.type.trim() : '';
  return tp === 'USER_INPUT' ? { kind: 'user', record: fields } : (tp ? { kind: 'other', record: null } : { kind: 'unknown', record: null });
}

function scanMiddleForUserInput(fd, startOffset, endOffset, skipPartialFirst, deadlineAt) {
  if (endOffset <= startOffset) return { found: false, exhaustive: true, timed_out: false, short_read: false, record: null };
  let offset = startOffset, bytesScanned = 0, carry = Buffer.alloc(0), skipFirst = skipPartialFirst, skippingLong = false, hadUnknown = false;
  while (offset < endOffset) {
    if (bytesScanned >= MAX_MIDDLE_USER_SCAN_BYTES) return { found: false, exhaustive: false, timed_out: false, short_read: false, record: null };
    if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) return { found: false, exhaustive: false, timed_out: true, short_read: false, record: null };
    const want = Math.min(MIDDLE_SCAN_CHUNK_BYTES, endOffset - offset);
    const { buf: chunk, shortRead } = readFdRange(fd, offset, want);
    if (shortRead) return { found: false, exhaustive: false, timed_out: false, short_read: true, record: null };
    offset += chunk.length; bytesScanned += chunk.length;
    for (let pos = 0; pos < chunk.length;) {
      const nlIdx = chunk.indexOf(0x0a, pos);
      if (nlIdx === -1) {
        if (!skipFirst && !skippingLong) {
          carry = carry.length > 0 ? Buffer.concat([carry, chunk.subarray(pos)]) : Buffer.from(chunk.subarray(pos));
          if (carry.length >= HEAD_READ_BYTES) {
            const res = inspectMiddleLine(carry, false);
            if (res.kind === 'user') return { found: true, exhaustive: false, timed_out: false, short_read: false, record: res.record };
            if (res.kind === 'unknown') hadUnknown = true;
            carry = Buffer.alloc(0); skippingLong = true;
          }
        }
        break;
      }
      if (skipFirst) skipFirst = false;
      else if (skippingLong) skippingLong = false;
      else {
        const res = inspectMiddleLine(carry.length > 0 ? Buffer.concat([carry, chunk.subarray(pos, nlIdx)]) : chunk.subarray(pos, nlIdx), true);
        carry = Buffer.alloc(0);
        if (res.kind === 'user') return { found: true, exhaustive: false, timed_out: false, short_read: false, record: res.record };
        if (res.kind === 'unknown') hadUnknown = true;
      }
      pos = nlIdx + 1;
    }
  }
  if (carry.length > 0 && !skipFirst && !skippingLong) {
    const res = inspectMiddleLine(carry, false);
    if (res.kind === 'user') return { found: true, exhaustive: false, timed_out: false, short_read: false, record: res.record };
    if (res.kind === 'unknown') hadUnknown = true;
  }
  return { found: false, exhaustive: offset >= endOffset && !hadUnknown && !skippingLong, timed_out: false, short_read: false, record: null };
}

function hasNonWhitespace(buf) {
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i];
    if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) return true;
  }
  return false;
}

const hasTailStep = (r) => Number.isInteger(r?.step_index) && r.step_index >= 0;
const hasTailTs = (r) => typeof r?.created_at === 'string' && r.created_at.trim().length > 0;

function scanTailRecordsBackward(fd, sizeBytes, deadlineAt, parseBufferFn) {
  const floorOffset = Math.max(0, sizeBytes - MAX_TAIL_SCAN_BYTES);
  let tailAcc = Buffer.alloc(0), chunkStart = sizeBytes;
  let bestRecords = [], bestSliceStart = sizeBytes;
  while (chunkStart > floorOffset) {
    if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
      return { records: bestRecords, sliceStart: bestSliceStart, hasUnparsed: bestRecords.length === 0 && hasNonWhitespace(tailAcc), shortRead: false, timedOut: true };
    }
    const nextStart = Math.max(floorOffset, chunkStart - TAIL_CHUNK_BYTES);
    const res = readFdRange(fd, nextStart, chunkStart - nextStart);
    if (res.shortRead) {
      return { records: bestRecords, sliceStart: bestSliceStart, hasUnparsed: bestRecords.length === 0 && hasNonWhitespace(tailAcc), shortRead: true, timedOut: false };
    }
    tailAcc = tailAcc.length === 0 ? res.buf : Buffer.concat([res.buf, tailAcc]);
    chunkStart = nextStart;
    const firstNl = chunkStart === 0 ? -1 : tailAcc.indexOf(0x0a);
    if (chunkStart > 0 && firstNl === -1) continue;
    const sliceFrom = chunkStart === 0 ? 0 : firstNl + 1;
    const records = parseBufferFn(sliceFrom === 0 ? tailAcc : tailAcc.subarray(sliceFrom), 0).records;
    if (records.length > 0) {
      bestRecords = records;
      bestSliceStart = chunkStart + sliceFrom;
      if (records.some(hasTailStep) && records.some(hasTailTs)) {
        return { records, sliceStart: bestSliceStart, hasUnparsed: false, shortRead: false, timedOut: false };
      }
    }
  }
  const fallbackStart = Math.max(0, sizeBytes - tailAcc.length);
  return { records: bestRecords, sliceStart: bestRecords.length > 0 ? bestSliceStart : fallbackStart, hasUnparsed: bestRecords.length === 0 && hasNonWhitespace(tailAcc), shortRead: false, timedOut: false };
}

/** Extract fast head+tail session metadata (with partial first-line and <=2MiB middle scan fallback). */
export function probeHeadTailMeta(fd, sizeBytesRaw, mtimeNs, deadlineAt, parseBufferFn) {
  const sizeBytes = Number(sizeBytesRaw ?? 0), updatedAt = mtimeNsToIso(mtimeNs);
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
    return { started_at: updatedAt, updated_at: updatedAt, tail_updated_at: '', tail_has_unparsed_data: false, first_step: 0, first_epoch_ms: null, approx_steps: 0, first_prompt: '', workspaces: [], is_subagent: false, has_user_input: false, partial: false, short_read: false };
  }

  let headRecords = [], tailRecords = [], headBuf = Buffer.alloc(0), middleStart = sizeBytes, middleEnd = sizeBytes, skipPartialMiddleStart = false;
  let shortRead = false, tailTimedOut = false, tailHasNonWs = false;
  if (sizeBytes <= HEAD_READ_BYTES) {
    const hRes = readFdRange(fd, 0, sizeBytes);
    headBuf = hRes.buf; shortRead = hRes.shortRead;
    headRecords = tailRecords = parseBufferFn(headBuf, 0).records;
  } else {
    const hRes = readFdRange(fd, 0, HEAD_READ_BYTES);
    headBuf = hRes.buf;
    const lastNl = headBuf.lastIndexOf(0x0a);
    const tailScan = scanTailRecordsBackward(fd, sizeBytes, deadlineAt, parseBufferFn);
    shortRead = hRes.shortRead || tailScan.shortRead;
    tailTimedOut = tailScan.timedOut;
    tailHasNonWs = tailScan.hasUnparsed;
    headRecords = lastNl === -1 ? [] : parseBufferFn(headBuf.subarray(0, lastNl), 0).records;
    tailRecords = tailScan.records;
    middleStart = lastNl === -1 ? HEAD_READ_BYTES : lastNl + 1;
    middleEnd = Math.max(middleStart, tailScan.sliceStart);
    skipPartialMiddleStart = lastNl === -1;
  }

  let effectiveHead = headRecords, partialFirst = null;
  if (sizeBytes > HEAD_READ_BYTES && headRecords.length === 0) {
    const sample = headBuf.subarray(0, Math.min(headBuf.length, 4096)).toString('utf8').replace(/^\uFEFF/, '').trimStart();
    if (sample.startsWith('{') || sample.includes('"step_index"')) {
      partialFirst = parseTopLevelJsonPrefix(sliceValidUtf8Prefix(headBuf));
      if (!partialFirst.type && (partialFirst.source === 'USER' || (typeof partialFirst.content === 'string' && /<(?:USER_REQUEST|ADDITIONAL_METADATA|USER_SETTINGS|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY)\b/.test(partialFirst.content)))) {
        partialFirst.type = 'USER_INPUT';
      }
      if (Object.keys(partialFirst).length > 0) effectiveHead = [partialFirst];
    }
  }

  let startedAt = '', firstStep = 0, foundFirstStep = false, firstEpochMs = null, firstPrompt = '', hasUserInput = false;
  const extractPrompt = (o) => { const r = strField(o?.content) || strField(o?.text) || strField(o?.message); return r ? clipSingleLine(cleanUserPromptText(r), 240) : ''; };
  for (const obj of effectiveHead) {
    if (!startedAt && typeof obj.created_at === 'string' && obj.created_at.trim()) startedAt = capMeta(obj.created_at);
    if (!foundFirstStep && Number.isInteger(obj.step_index) && obj.step_index >= 0) {
      firstStep = obj.step_index; foundFirstStep = true;
      const ts = typeof obj.created_at === 'string' ? Date.parse(obj.created_at) : NaN;
      if (Number.isFinite(ts)) firstEpochMs = Math.trunc(ts);
    }
    if (typeof obj.type === 'string' && obj.type.trim() === 'USER_INPUT') { hasUserInput = true; if (!firstPrompt) firstPrompt = extractPrompt(obj); }
  }

  const wsList = extractWorkspacesFromRecords(effectiveHead, { max: 10 });
  if ((!hasUserInput || !firstPrompt) && tailRecords.length > 0) {
    for (const obj of tailRecords) {
      if (typeof obj?.type === 'string' && obj.type.trim() === 'USER_INPUT') {
        hasUserInput = true;
        if (!firstPrompt) firstPrompt = extractPrompt(obj);
        wsList.push(...extractWorkspacesFromRecords([obj], { max: 5 }));
        if (firstPrompt) break;
      }
    }
  }

  if (!startedAt) startedAt = updatedAt;
  const firstHeadType = effectiveHead.length > 0 && typeof effectiveHead[0]?.type === 'string' ? effectiveHead[0].type.trim() : '';
  let isSubagent = !hasUserInput && !firstPrompt && firstHeadType === 'SYSTEM_MESSAGE', partial = shortRead || tailTimedOut, midShortRead = false;

  if (!shortRead && !hasUserInput && firstHeadType === 'SYSTEM_MESSAGE' && sizeBytes > HEAD_READ_BYTES) {
    const mid = scanMiddleForUserInput(fd, middleStart, middleEnd, skipPartialMiddleStart, deadlineAt);
    if (mid.found && mid.record) {
      hasUserInput = true; isSubagent = false;
      if (!firstPrompt) firstPrompt = extractPrompt(mid.record);
      wsList.push(...extractWorkspacesFromRecords([mid.record], { max: 5 }));
    } else if (!mid.exhaustive) { isSubagent = false; if (mid.timed_out || mid.short_read) partial = true; if (mid.short_read) midShortRead = true; }
  }

  let approxSteps = 0, tailUpdatedAt = '';
  for (let i = tailRecords.length - 1; i >= 0; i -= 1) {
    if (!tailUpdatedAt && typeof tailRecords[i]?.created_at === 'string' && tailRecords[i].created_at.trim()) tailUpdatedAt = capMeta(tailRecords[i].created_at);
    if (approxSteps === 0 && Number.isInteger(tailRecords[i].step_index) && tailRecords[i].step_index >= 0) approxSteps = tailRecords[i].step_index + 1;
    if (tailUpdatedAt && approxSteps > 0) break;
  }
  const tailHasUnparsedData = sizeBytes > HEAD_READ_BYTES && tailRecords.length === 0 && tailHasNonWs;
  if (approxSteps === 0 && sizeBytes > HEAD_READ_BYTES) {
    for (let i = effectiveHead.length - 1; i >= 0; i -= 1) if (Number.isInteger(effectiveHead[i].step_index) && effectiveHead[i].step_index >= 0) { approxSteps = effectiveHead[i].step_index + 1; break; }
    if (approxSteps === 0 && (partialFirst || tailHasUnparsedData)) approxSteps = 1;
  }

  return {
    started_at: startedAt, updated_at: tailUpdatedAt || updatedAt || startedAt, tail_updated_at: tailUpdatedAt, tail_has_unparsed_data: tailHasUnparsedData, first_step: firstStep, first_epoch_ms: firstEpochMs,
    approx_steps: approxSteps, first_prompt: firstPrompt, workspaces: deprioritizeBareHome(wsList, 5),
    is_subagent: isSubagent, has_user_input: hasUserInput, partial, short_read: shortRead || midShortRead,
  };
}

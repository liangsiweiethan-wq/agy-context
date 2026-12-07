import { createHash } from 'node:crypto';
import { closeSync, readSync } from 'node:fs';
import { WARM_LARGE_DELTA_BYTES, clampInt, isPlainObject, makeCodedError } from '../core/config.mjs';
import { cleanUserPromptText, clipSingleLine, deprioritizeBareHome, extractWorkspacesFromRecords } from '../core/clean.mjs';
import { normalizeStepRecord, readHeadAndTailMeta } from '../core/jsonl.mjs';
import { openTranscriptReadOnly, validateConversationId } from '../core/paths.mjs';
import { prepareWrite } from '../core/sqlite.mjs';
import { segmentCjkForFts } from '../search/tokenizer.mjs';
import { EMPTY_SHA256 } from './db.mjs';

const HASH_CHUNK_BYTES = 262144;
const DEFAULT_BATCH_SIZE = 200;
const MAX_SYNC_RECORD_BYTES = 2 * 1024 * 1024;

function advanceHashToOffset(fd, hash, fromOffset, toOffset, deadlineAt, nowFn = Date.now) {
  if (toOffset <= fromOffset) return { ok: true, hashed_offset: fromOffset, timed_out: false, short_read: false };
  const buf = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, toOffset - fromOffset));
  let pos = fromOffset;
  while (pos < toOffset) {
    if (Number.isFinite(deadlineAt) && nowFn() >= deadlineAt) {
      return { ok: false, hashed_offset: pos, timed_out: true, short_read: false };
    }
    const want = Math.min(buf.length, toOffset - pos);
    const n = readSync(fd, buf, 0, want, pos);
    if (n <= 0) return { ok: false, hashed_offset: pos, timed_out: false, short_read: true };
    hash.update(buf.subarray(0, n));
    pos += n;
  }
  return { ok: true, hashed_offset: pos, timed_out: false, short_read: false };
}

const parseJsonlLineStr = (rawStr, stripBom) => {
  const s = (stripBom && rawStr.charCodeAt(0) === 0xfeff ? rawStr.slice(1) : rawStr).trim();
  if (!s) return { kind: 'empty' };
  try { const p = JSON.parse(s); return isPlainObject(p) ? { kind: 'ok', obj: p } : { kind: 'skip' }; } catch { return { kind: 'bad' }; }
};

const pickCas = (r) => ({ source_root: r.source_root, source_file: r.source_file, source_dev: r.source_dev, source_ino: r.source_ino, indexed_offset: r.indexed_offset, prefix_sha256: r.prefix_sha256 });
const matchesCas = (a, b) => Boolean(a && b && a.source_root === b.source_root && a.source_file === b.source_file && a.source_dev === b.source_dev && a.source_ino === b.source_ino && a.indexed_offset === b.indexed_offset && a.prefix_sha256 === b.prefix_sha256);

/** Single-pass chunked read: parses JSONL records and hashes exact consumed bytes synchronously. */
function streamJsonlFdWithHash(fd, runningHash, startByteOffset, fileSize, onRecord, deadlineAt, nowFn = Date.now, maxRecordBytes = MAX_SYNC_RECORD_BYTES) {
  const startOffset = Number.isInteger(startByteOffset) && startByteOffset >= 0 ? startByteOffset : 0;
  const endOffset = Number.isInteger(fileSize) && fileSize >= 0 ? fileSize : 0;
  if (startOffset >= endOffset) return { next_byte_offset: startOffset, skipped_lines: 0, timed_out: false, oversized: false };
  const isTimedOut = () => Number.isFinite(deadlineAt) && nowFn() >= deadlineAt;
  if (isTimedOut()) return { next_byte_offset: startOffset, skipped_lines: 0, timed_out: true, oversized: false };

  const readBuf = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, endOffset - startOffset));
  let readPos = startOffset, lineStartOffset = startOffset, tailParts = [], tailLen = 0, lineOversized = false, isFirst = startOffset === 0, skipped = 0, skippedOversized = 0, timedOut = false;
  let lastRecordHashHex = runningHash.copy().digest('hex');

  const parseLine = (lineStr, isTail) => {
    const res = parseJsonlLineStr(lineStr, isFirst);
    isFirst = false;
    if (res.kind === 'empty') return 'advance';
    if (res.kind === 'bad') { if (!isTail) skipped += 1; return isTail ? 'hold' : 'advance'; }
    if (res.kind === 'skip') { skipped += 1; return 'advance'; }
    const norm = normalizeStepRecord(res.obj);
    if (!norm) { skipped += 1; return 'advance'; }
    return { kind: 'ok', norm, raw: res.obj };
  };

  while (!timedOut && readPos < endOffset) {
    if (isTimedOut()) { timedOut = true; break; }
    const want = Math.min(readBuf.length, endOffset - readPos);
    let chunkLen = 0;
    while (chunkLen < want) {
      const n = readSync(fd, readBuf, chunkLen, want - chunkLen, readPos + chunkLen);
      if (n === 0) throw makeCodedError(`Short read while streaming transcript (${readPos + chunkLen} of ${endOffset} bytes)`, 'TRANSCRIPT_SHORT_READ');
      chunkLen += n;
    }
    readPos += chunkLen;
    const chunk = readBuf.subarray(0, chunkLen);
    for (let cursor = 0; cursor < chunk.length;) {
      const nlIdx = chunk.indexOf(0x0a, cursor);
      if (nlIdx === -1) {
        const rem = chunk.subarray(cursor);
        if (lineOversized) runningHash.update(rem);
        else if (tailLen + rem.length > maxRecordBytes) {
          for (const p of tailParts) runningHash.update(p);
          runningHash.update(rem); tailParts = []; lineOversized = true;
        } else tailParts.push(Buffer.from(rem));
        tailLen += rem.length; break;
      }
      const seg = chunk.subarray(cursor, nlIdx), segWithNl = chunk.subarray(cursor, nlIdx + 1);
      if (lineOversized || tailLen + seg.length > maxRecordBytes) {
        if (!lineOversized) for (const p of tailParts) runningHash.update(p);
        runningHash.update(segWithNl);
        lineStartOffset += tailLen + segWithNl.length; tailParts = []; tailLen = 0; lineOversized = false; cursor = nlIdx + 1;
        skipped += 1; skippedOversized += 1; isFirst = false;
        if (isTimedOut()) { timedOut = true; break; }
        continue;
      }
      for (const p of tailParts) runningHash.update(p);
      runningHash.update(segWithNl);
      const lineBuf = tailParts.length > 0 ? Buffer.concat([...tailParts, seg]) : seg;
      lineStartOffset += tailLen + segWithNl.length; tailParts = []; tailLen = 0; cursor = nlIdx + 1;
      const parsedLine = parseLine(lineBuf.subarray(0, lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d ? lineBuf.length - 1 : lineBuf.length).toString('utf8'), false);
      if (parsedLine?.kind === 'ok') {
        lastRecordHashHex = runningHash.copy().digest('hex');
        if (onRecord(parsedLine.norm, lineStartOffset, lastRecordHashHex, parsedLine.raw) === false) { timedOut = true; break; }
      }
      if (isTimedOut()) { timedOut = true; break; }
    }
  }

  let nextByteOffset = lineStartOffset;
  if (!timedOut && (tailLen > 0 || lineOversized)) {
    if (isTimedOut()) timedOut = true;
    else if (lineOversized || tailLen > maxRecordBytes) { skipped += 1; skippedOversized += 1; }
    else {
      const parsedTail = parseLine((tailParts.length === 1 ? tailParts[0] : Buffer.concat(tailParts)).toString('utf8'), true);
      if (parsedTail !== 'hold') {
        runningHash.update(tailParts.length === 1 ? tailParts[0] : Buffer.concat(tailParts)); nextByteOffset = lineStartOffset + tailLen;
        if (parsedTail?.kind === 'ok') { lastRecordHashHex = runningHash.copy().digest('hex'); if (onRecord(parsedTail.norm, nextByteOffset, lastRecordHashHex, parsedTail.raw) === false) timedOut = true; }
      }
    }
  }
  if (!timedOut && isTimedOut()) timedOut = true;
  return { next_byte_offset: nextByteOffset, skipped_lines: skipped, timed_out: timedOut, oversized: skippedOversized > 0 };
}

function getSessionStats(db, conversationId) {
  const row = db.prepare(
    'SELECT COUNT(*) AS total_steps, COALESCE(MAX(step_index), -1) AS max_step_index FROM steps WHERE conversation_id = ?',
  ).get(conversationId);
  return { total_steps: Number(row?.total_steps ?? 0), max_step_index: Number(row?.max_step_index ?? -1) };
}

function ensureSessionRow(db, fd, fileSize, sourceInfo, deadlineAt, preloadedMeta = null) {
  const meta = preloadedMeta ?? readHeadAndTailMeta(fd, fileSize, sourceInfo.mtime_ns, deadlineAt);
  if (meta.short_read) throw makeCodedError('Short read while reading transcript metadata', 'TRANSCRIPT_SHORT_READ');
  if (meta.partial) throw makeCodedError('Timed out extracting complete session metadata', 'SYNC_META_PARTIAL');
  prepareWrite(db, `
    INSERT OR IGNORE INTO sessions (
      conversation_id, source_root, source_file, source_dev, source_ino, mtime_ns, size_bytes,
      started_at, updated_at, first_step, first_epoch_ms, approx_steps,
      first_prompt, workspaces_json, is_subagent, last_accessed_ms
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    sourceInfo.conversation_id, sourceInfo.source_root, sourceInfo.source_file,
    sourceInfo.source_dev, sourceInfo.source_ino, sourceInfo.mtime_ns, fileSize,
    meta.started_at, meta.updated_at, meta.first_step, meta.first_epoch_ms,
    meta.approx_steps, meta.first_prompt, JSON.stringify(meta.workspaces ?? []),
    meta.is_subagent ? 1 : 0, Date.now(),
  );
}

function buildPartialSyncResult(validId, sourceRoot, sourceFile, sourcePath, byteOffset, fileSize, mtimeMs, stats, rebuilt, didWrite, staleCache = false) {
  return {
    ok: false, found: true, conversation_id: validId, source_root: sourceRoot, source_file: sourceFile,
    source_path: sourcePath, byte_offset: byteOffset, file_size: fileSize, mtime_ms: mtimeMs,
    total_steps: stats.total_steps, max_step_index: stats.max_step_index, added_steps: 0,
    skipped_lines: 0, rebuilt, did_write: didWrite, partial: true, timed_out: true, skipped_large: false, stale_cache: Boolean(staleCache),
  };
}

const buildUpToDateResult = (validId, sourceRoot, sourceFile, sourcePath, sourceDev, sourceIno, fileSize, mtimeMs, prefixSha, stats) => ({
  ok: true, found: true, conversation_id: validId, source_root: sourceRoot, source_file: sourceFile,
  source_path: sourcePath, source_dev: sourceDev, source_ino: sourceIno, byte_offset: fileSize,
  file_size: fileSize, mtime_ms: mtimeMs, total_steps: stats.total_steps, max_step_index: stats.max_step_index,
  added_steps: 0, skipped_lines: 0, rebuilt: false, did_write: false, partial: false,
  timed_out: false, skipped_large: false, stale_cache: false, prefix_sha256: prefixSha,
});

function runSyncAttempt(db, validId, options, deadlineAt, nowFn = Date.now) {
  const batchSize = clampInt(options.batchSize ?? options.batch_size, 1, 2000, DEFAULT_BATCH_SIZE);
  const maxRecordBytes = clampInt(options.maxRecordBytes ?? options.max_record_bytes, 64, 16 * 1024 * 1024, MAX_SYNC_RECORD_BYTES);
  const maxColdBytes = Number.isFinite(options.maxColdBytes) && options.maxColdBytes > 0 ? options.maxColdBytes : Infinity;
  const maxWarmDeltaBytes = Number.isFinite(options.maxWarmDeltaBytes) && options.maxWarmDeltaBytes > 0
    ? options.maxWarmDeltaBytes : WARM_LARGE_DELTA_BYTES;

  const opened = openTranscriptReadOnly(validId, options);
  if (!opened.found) {
    return {
      ok: false, found: false, reason: opened.reason, conversation_id: validId,
      source_root: null, source_file: null, source_path: null, byte_offset: 0, file_size: 0,
      mtime_ms: 0, total_steps: 0, max_step_index: -1, added_steps: 0, skipped_lines: 0,
      rebuilt: false, did_write: false, partial: false, timed_out: false, skipped_large: false,
    };
  }

  const fd = opened.fd;
  try {
    const stat = opened.stat, fileSize = Number(stat.size);
    const sourceRoot = opened.source_root, sourceFile = opened.filename, sourcePath = opened.path;
    const sourceDev = String(stat.dev), sourceIno = String(stat.ino), mtimeNs = String(stat.mtimeNs);
    const mtimeMs = Math.trunc(Number(stat.mtimeNs / 1000000n));

    const getSess = db.prepare('SELECT * FROM sessions WHERE conversation_id = ?');
    const existing = getSess.get(validId);
    const isZeroUpToDate = Boolean(
      existing && fileSize === 0 && existing.source_root === sourceRoot && existing.source_file === sourceFile
      && existing.source_dev === sourceDev && existing.source_ino === sourceIno
      && existing.mtime_ns === mtimeNs && existing.size_bytes === 0
      && existing.indexed_offset === 0 && existing.prefix_sha256 === EMPTY_SHA256,
    );

    if (isZeroUpToDate) {
      if (!options.skipTouchLru) prepareWrite(db, 'UPDATE sessions SET last_accessed_ms = ? WHERE conversation_id = ?').run(Date.now(), validId);
      return buildUpToDateResult(validId, sourceRoot, sourceFile, sourcePath, sourceDev, sourceIno, 0, mtimeMs, EMPTY_SHA256, getSessionStats(db, validId));
    }

    const savedOffset = Number(existing?.indexed_offset ?? 0);
    let needsRebuild = Boolean(
      !existing || !existing.prefix_sha256 || existing.source_root !== sourceRoot || existing.source_file !== sourceFile
      || existing.source_dev !== sourceDev || existing.source_ino !== sourceIno || !Number.isInteger(savedOffset)
      || savedOffset <= 0 || fileSize < savedOffset || (fileSize === savedOffset && existing.mtime_ns !== mtimeNs),
    );

    let runningHash = createHash('sha256'), sameSizeVerified = false;
    if (!needsRebuild && savedOffset > 0) {
      const resumeCheck = advanceHashToOffset(fd, runningHash, 0, savedOffset, deadlineAt, nowFn);
      if (resumeCheck.timed_out) {
        return buildPartialSyncResult(validId, sourceRoot, sourceFile, sourcePath, savedOffset, fileSize, mtimeMs, { total_steps: 0, max_step_index: -1 }, false, false, true);
      }
      if (resumeCheck.short_read) {
        throw makeCodedError(`Short read while verifying transcript prefix (${resumeCheck.hashed_offset} of ${savedOffset} bytes)`, 'TRANSCRIPT_SHORT_READ');
      }
      if (!resumeCheck.ok || runningHash.copy().digest('hex') !== existing.prefix_sha256) {
        needsRebuild = true;
        runningHash = createHash('sha256');
      } else if (fileSize === savedOffset && existing.mtime_ns === mtimeNs && existing.size_bytes === fileSize) sameSizeVerified = true;
    }

    if (sameSizeVerified) {
      if (!options.skipTouchLru) prepareWrite(db, 'UPDATE sessions SET last_accessed_ms = ? WHERE conversation_id = ?').run(Date.now(), validId);
      return buildUpToDateResult(validId, sourceRoot, sourceFile, sourcePath, sourceDev, sourceIno, fileSize, mtimeMs, existing.prefix_sha256, getSessionStats(db, validId));
    }

    const deltaBytes = needsRebuild ? fileSize : (fileSize - savedOffset);
    if (fileSize > maxColdBytes && (needsRebuild || deltaBytes > maxWarmDeltaBytes)) {
      const stats = needsRebuild || !existing ? { total_steps: 0, max_step_index: -1 } : getSessionStats(db, validId);
      return {
        ok: false, found: true, conversation_id: validId, source_root: sourceRoot, source_file: sourceFile,
        source_path: sourcePath, byte_offset: savedOffset, file_size: fileSize, mtime_ms: mtimeMs,
        total_steps: stats.total_steps, max_step_index: stats.max_step_index, added_steps: 0,
        skipped_lines: 0, rebuilt: false, did_write: false, partial: false, timed_out: false, skipped_large: true, stale_cache: needsRebuild,
      };
    }

    if (nowFn() >= deadlineAt) {
      const stats = !needsRebuild && existing ? getSessionStats(db, validId) : { total_steps: 0, max_step_index: -1 };
      return buildPartialSyncResult(validId, sourceRoot, sourceFile, sourcePath, savedOffset, fileSize, mtimeMs, stats, needsRebuild, false, needsRebuild);
    }
    const freshMeta = needsRebuild ? readHeadAndTailMeta(fd, fileSize, mtimeNs, deadlineAt) : null;
    if (freshMeta?.short_read) throw makeCodedError('Short read while reading transcript metadata', 'TRANSCRIPT_SHORT_READ');
    if (freshMeta?.partial) {
      const stats = existing && !needsRebuild ? getSessionStats(db, validId) : { total_steps: 0, max_step_index: -1 };
      return buildPartialSyncResult(validId, sourceRoot, sourceFile, sourcePath, savedOffset, fileSize, mtimeMs, stats, needsRebuild, false, needsRebuild);
    }

    const readFromOffset = needsRebuild ? 0 : savedOffset;
    const selStepId = db.prepare('SELECT id FROM steps WHERE conversation_id = ? AND step_index = ?');
    const delFtsAll = prepareWrite(db, 'DELETE FROM steps_fts WHERE rowid IN (SELECT id FROM steps WHERE conversation_id = ?)');
    const delStepsAll = prepareWrite(db, 'DELETE FROM steps WHERE conversation_id = ?');
    const delOneEmbed = prepareWrite(db, 'DELETE FROM step_embeddings WHERE step_id = ?');
    const delOneFts = prepareWrite(db, 'DELETE FROM steps_fts WHERE rowid = ?');
    const insFts = prepareWrite(db, 'INSERT INTO steps_fts(rowid, raw_text, cjk_bigrams) VALUES (?, ?, ?)');
    const upsertStep = db.prepare(`
      INSERT INTO steps (
        conversation_id, step_index, source, type, created_at, raw_text, fts_text, preview_text, files_json, is_noise
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id, step_index) DO UPDATE SET
        source = excluded.source, type = excluded.type, created_at = excluded.created_at,
        raw_text = excluded.raw_text, fts_text = excluded.fts_text, preview_text = excluded.preview_text,
        files_json = excluded.files_json, is_noise = excluded.is_noise
      RETURNING id
    `);
    const updateSessMeta = prepareWrite(db, `
      UPDATE sessions SET started_at = ?, updated_at = ?, first_step = ?, first_epoch_ms = ?,
        approx_steps = ?, first_prompt = ?, workspaces_json = ?, is_subagent = ? WHERE conversation_id = ?
    `);
    const safeParseWs = (v) => { try { const a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
    const updateSess = prepareWrite(db, `
      UPDATE sessions SET
        source_root = ?, source_file = ?, source_dev = ?, source_ino = ?, mtime_ns = ?, size_bytes = ?,
        updated_at = ?, indexed_steps = ?, max_step = ?, indexed_offset = ?, prefix_sha256 = ?,
        first_prompt = ?, workspaces_json = ?, is_subagent = ?, last_accessed_ms = ?,
        approx_steps = MAX(approx_steps, ?)
      WHERE conversation_id = ?
    `);

    let expectedRow = existing ? pickCas(existing) : null;
    let wipedYet = false, appliedFreshMeta = false, addedSteps = 0, didWrite = false, lastCommittedOffset = readFromOffset;
    let pendingBatch = [], batchWorkspaces = new Set(), batchFirstPrompt = '', batchHasUserInput = false, batchLastCreatedAt = '';
    let batchEndOffset = readFromOffset, batchEndHash = EMPTY_SHA256;

    const flushBatch = (commitOffset, commitHashHex) => {
      const commitHash = commitOffset === 0 ? EMPTY_SHA256 : commitHashHex;

      db.exec('BEGIN IMMEDIATE');
      try {
        let live = getSess.get(validId);
        let insertedFreshRow = false;
        if (expectedRow === null) {
          if (live) {
            if (live.indexed_offset === 0 && (!live.prefix_sha256 || live.prefix_sha256.startsWith('probe:')) && live.source_root === sourceRoot && live.source_file === sourceFile && live.source_dev === sourceDev && live.source_ino === sourceIno) {
              expectedRow = pickCas(live);
            } else throw makeCodedError('Concurrent session write detected during sync', 'SYNC_CONFLICT_RETRY');
          } else {
            ensureSessionRow(db, fd, fileSize, { conversation_id: validId, source_root: sourceRoot, source_file: sourceFile, source_dev: sourceDev, source_ino: sourceIno, mtime_ns: mtimeNs }, deadlineAt, freshMeta);
            insertedFreshRow = true;
            live = getSess.get(validId);
          }
        } else if (!matchesCas(live, expectedRow)) throw makeCodedError('Concurrent session state change detected during sync', 'SYNC_CONFLICT_RETRY');

        if (needsRebuild && !wipedYet) {
          delFtsAll.run(validId); delStepsAll.run(validId); wipedYet = true;
          if (!insertedFreshRow && freshMeta) updateSessMeta.run(freshMeta.started_at, freshMeta.updated_at, freshMeta.first_step, freshMeta.first_epoch_ms, freshMeta.approx_steps, freshMeta.first_prompt, JSON.stringify(freshMeta.workspaces ?? []), freshMeta.is_subagent ? 1 : 0, validId);
        }
        for (const rec of pendingBatch) {
          const ftsText = rec.fts_text ?? rec.raw_text, storedFts = ftsText === rec.raw_text ? null : ftsText;
          const hadPrev = Boolean(selStepId.get(validId, rec.step_index));
          const row = upsertStep.get(validId, rec.step_index, rec.source, rec.type, rec.created_at, rec.raw_text, storedFts, rec.preview_text, JSON.stringify(rec.files ?? []), rec.is_noise ? 1 : 0);
          if (hadPrev) { delOneEmbed.run(row.id); delOneFts.run(row.id); }
          insFts.run(row.id, segmentCjkForFts(ftsText), rec.cjk_bigrams ?? '');
          addedSteps += 1;
        }
        const stats = getSessionStats(db, validId);
        const baseMeta = (needsRebuild && freshMeta && !appliedFreshMeta) ? freshMeta : live;
        const mtimeIso = Number.isFinite(mtimeMs) && mtimeMs > 0 ? new Date(mtimeMs).toISOString() : '';
        const nextUpdatedAt = batchLastCreatedAt || String(baseMeta?.updated_at ?? '') || mtimeIso;
        const nextPrompt = String(baseMeta?.first_prompt ?? '') || batchFirstPrompt;
        const nextSub = (Number(baseMeta?.is_subagent ?? 0) === 1 && !batchHasUserInput && !nextPrompt) ? 1 : 0;
        const curWs = Array.isArray(baseMeta?.workspaces) ? baseMeta.workspaces : safeParseWs(baseMeta?.workspaces_json);
        const batchWs = batchWorkspaces.size > 0 ? [...batchWorkspaces] : [];
        const nextWsJson = JSON.stringify(batchWs.length > 0 ? deprioritizeBareHome([...curWs, ...batchWs], 5) : curWs);
        updateSess.run(sourceRoot, sourceFile, sourceDev, sourceIno, mtimeNs, fileSize, nextUpdatedAt, stats.total_steps, stats.max_step_index, commitOffset, commitHash, nextPrompt, nextWsJson, nextSub, Date.now(), stats.max_step_index >= 0 ? stats.max_step_index + 1 : 0, validId);
        db.exec('COMMIT');
        if (needsRebuild && freshMeta) appliedFreshMeta = true;
        expectedRow = { source_root: sourceRoot, source_file: sourceFile, source_dev: sourceDev, source_ino: sourceIno, indexed_offset: commitOffset, prefix_sha256: commitHash };
        didWrite = true; lastCommittedOffset = commitOffset;
        pendingBatch = []; batchWorkspaces = new Set(); batchFirstPrompt = ''; batchHasUserInput = false; batchLastCreatedAt = '';
        return true;
      } catch (err) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } throw err; }
    };

    let parsed;
    try {
      parsed = streamJsonlFdWithHash(fd, runningHash, readFromOffset, fileSize, (rec, endOffset, hashAtRecordHex, rawObj) => {
        pendingBatch.push(rec); batchEndOffset = endOffset; batchEndHash = hashAtRecordHex;
        if (rawObj) {
          if (batchWorkspaces.size < 10) for (const w of extractWorkspacesFromRecords([rawObj], { max: 5 })) if (batchWorkspaces.size < 10) batchWorkspaces.add(w);
          const rt = typeof rawObj.type === 'string' ? rawObj.type.trim() : '';
          if (rt === 'USER_INPUT') {
            batchHasUserInput = true;
            if (!batchFirstPrompt) { const rawMsg = (typeof rawObj.content === 'string' && rawObj.content) || (typeof rawObj.text === 'string' && rawObj.text) || (typeof rawObj.message === 'string' && rawObj.message) || ''; if (rawMsg) batchFirstPrompt = clipSingleLine(cleanUserPromptText(rawMsg), 240); }
          }
          if (typeof rawObj.created_at === 'string' && rawObj.created_at.trim()) batchLastCreatedAt = rawObj.created_at.trim().slice(0, 64);
        }
        if (pendingBatch.length >= batchSize) { flushBatch(batchEndOffset, batchEndHash); if (nowFn() >= deadlineAt) return false; }
        return true;
      }, deadlineAt, nowFn, maxRecordBytes);
      if (!parsed.timed_out && (pendingBatch.length > 0 || parsed.next_byte_offset > lastCommittedOffset || (needsRebuild && !wipedYet))) flushBatch(parsed.next_byte_offset, parsed.next_byte_offset === 0 ? EMPTY_SHA256 : runningHash.copy().digest('hex'));
      else if (parsed.timed_out && pendingBatch.length > 0) flushBatch(batchEndOffset, batchEndHash);
    } catch (err) {
      if (err?.code === 'SYNC_META_PARTIAL') {
        const staleCache = Boolean(needsRebuild && !wipedYet);
        return buildPartialSyncResult(validId, sourceRoot, sourceFile, sourcePath, savedOffset, fileSize, mtimeMs, !staleCache && existing ? getSessionStats(db, validId) : { total_steps: 0, max_step_index: -1 }, needsRebuild, didWrite, staleCache);
      }
      throw err;
    }

    const staleCache = Boolean(needsRebuild && !wipedYet), finalStats = staleCache ? { total_steps: 0, max_step_index: -1 } : getSessionStats(db, validId), timedOut = parsed.timed_out === true;
    return {
      ok: !timedOut && !staleCache, found: true, conversation_id: validId, source_root: sourceRoot, source_file: sourceFile,
      source_path: sourcePath, source_dev: sourceDev, source_ino: sourceIno, byte_offset: didWrite ? lastCommittedOffset : savedOffset,
      file_size: fileSize, mtime_ms: mtimeMs, total_steps: finalStats.total_steps, max_step_index: finalStats.max_step_index,
      added_steps: addedSteps, skipped_lines: parsed.skipped_lines ?? 0, rebuilt: needsRebuild,
      did_write: didWrite, partial: timedOut || Boolean(parsed.oversized), timed_out: timedOut, skipped_large: false, stale_cache: staleCache,
      prefix_sha256: didWrite ? (expectedRow?.prefix_sha256 ?? '') : (existing?.prefix_sha256 ?? ''),
    };
  } finally { try { closeSync(fd); } catch { /* ignore */ } }
}

/** Incrementally sync (or rebuild on mismatch/truncation) one conversation's steps in 200-step transactions. */
export function syncConversationSteps(db, conversationId, opts = {}) {
  const options = isPlainObject(opts) ? opts : {}, validId = validateConversationId(conversationId);
  const deadlineAt = Number.isFinite(options.deadlineAt) ? options.deadlineAt : Infinity, nowFn = typeof options.now === 'function' ? options.now : Date.now;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try { return runSyncAttempt(db, validId, options, deadlineAt, nowFn); } catch (err) {
      if (err?.code === 'SYNC_CONFLICT_RETRY' && attempt === 0 && nowFn() < deadlineAt) continue;
      if (err?.code === 'SYNC_CONFLICT_RETRY') throw makeCodedError('Sync aborted due to concurrent session state change', 'SYNC_CONFLICT');
      throw err;
    }
  }
  throw makeCodedError('Sync aborted due to concurrent session state change', 'SYNC_CONFLICT');
}

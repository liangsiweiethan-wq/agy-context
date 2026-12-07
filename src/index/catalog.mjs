import { createHash } from 'node:crypto';
import { closeSync, lstatSync, opendirSync, readSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { deprioritizeBareHome, isBareHomeDir, normalizeWorkspaceCandidate } from '../core/clean.mjs';
import { VALID_SOURCES, isPlainObject, makeCodedError } from '../core/config.mjs';
import { readHeadAndTailMeta } from '../core/jsonl.mjs';
import { openTranscriptReadOnly, resolveBrainRoots, resolveTranscriptInRoot, validateConversationId } from '../core/paths.mjs';
import { prepareWrite } from '../core/sqlite.mjs';
import { closeDbQuietly, openIndexDb } from './db.mjs';

const ROOT_ORDER = { custom: 0, desktop: 1, cli: 2 };
const MAX_FORK_DEPTH = 4;
const DEFAULT_SESSIONS_DEADLINE_MS = 5000;
const REL_UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 };
const BENIGN_CODES = new Set([
  'ENOENT', 'ENOTDIR', 'INVALID_CONVERSATION_ID', 'SYMLINK_NOT_ALLOWED',
  'INVALID_TRANSCRIPT_DIR', 'INVALID_TRANSCRIPT_FILE', 'PATH_TRAVERSAL_REJECTED',
  'TRANSCRIPT_NOT_FOUND', 'LOGS_DIR_MISSING', 'CONVERSATION_NOT_FOUND',
]);

const normSlashes = (s) => (/^(?:[A-Za-z]:[\\/]|\\\\)/.test(s) ? s.replace(/\\/g, '/') : s);
const wsKey = (w) => normSlashes(w).replace(/\/+$/, '').toLowerCase() || '/';
const toNonHomeWs = (arr, home) => (Array.isArray(arr) ? arr.map((w) => normalizeWorkspaceCandidate(w, { isExplicit: true })).filter((w) => w && !isBareHomeDir(w, home)) : []);
const wsOverlap = (a, b) => a.some((x) => b.some((y) => {
  const kx = wsKey(x), ky = wsKey(y);
  return kx === ky || ky.startsWith(kx === '/' ? '/' : `${kx}/`) || kx.startsWith(ky === '/' ? '/' : `${ky}/`);
}));
const isBetterFork = (c, b) => !b || (c.exact !== b.exact ? c.exact > b.exact : (c.wsMatch !== b.wsMatch ? c.wsMatch > b.wsMatch : c.gap < b.gap));

function safeParseJsonArray(str) {
  if (typeof str !== 'string' || !str) return [];
  try { const p = JSON.parse(str); return Array.isArray(p) ? p.filter((x) => typeof x === 'string') : []; } catch { return []; }
}

function sameSourceTuple(a, b) {
  return Boolean(a && b && a.source_root === b.source_root && a.source_file === b.source_file && a.source_dev === b.source_dev && a.source_ino === b.source_ino && a.mtime_ns === b.mtime_ns && a.size_bytes === b.size_bytes);
}
const sameFullSnapshotRow = (live, exp) => sameSourceTuple(live, exp) && live.indexed_offset === exp.indexed_offset && live.prefix_sha256 === exp.prefix_sha256;
const computeResetIndexed = (live, item) => Boolean(live.source_root !== item.source_root || live.source_file !== item.source_file || live.source_dev !== item.source_dev || live.source_ino !== item.source_ino || item.size_bytes < live.indexed_offset || (item.size_bytes === live.indexed_offset && live.mtime_ns !== item.mtime_ns));

function verifyPrefixSha256(fd, offset, expectedHex, deadlineAt) {
  const hash = createHash('sha256'), buf = Buffer.allocUnsafe(65_536);
  let pos = 0;
  while (pos < offset) {
    if (Date.now() >= deadlineAt) return 'timed_out';
    const n = readSync(fd, buf, 0, Math.min(buf.length, offset - pos), pos);
    if (n === 0) return 'mismatch';
    hash.update(buf.subarray(0, n)); pos += n;
  }
  return hash.digest('hex') === expectedHex ? 'match' : 'mismatch';
}

function computeHeadTailDigest(fd, fileSize, deadlineAt) {
  if (Date.now() >= deadlineAt) return 'timed_out';
  const hash = createHash('sha256'), hLen = Math.min(65_536, fileSize);
  if (hLen > 0) { const h = Buffer.allocUnsafe(hLen); const n = readSync(fd, h, 0, hLen, 0); hash.update(h.subarray(0, n)); }
  if (fileSize > 65_536) {
    if (Date.now() >= deadlineAt) return 'timed_out';
    const tPos = Math.max(65_536, fileSize - 32_768), tLen = fileSize - tPos, t = Buffer.allocUnsafe(tLen);
    const n = readSync(fd, t, 0, tLen, tPos); hash.update(t.subarray(0, n));
  }
  return `probe:${hash.update(`:${fileSize}`).digest('hex')}`;
}

/** Stream ALL entries across Desktop + CLI brain roots, diff against `sessions`, and prune deleted rows safely. */
export function refreshSessionCatalog(db, opts = {}) {
  const options = isPlainObject(opts) ? opts : {};
  const sourceFilter = options.source ?? 'all';
  if (typeof sourceFilter !== 'string' || !VALID_SOURCES.has(sourceFilter)) {
    throw makeCodedError('source must be one of all, desktop, cli', 'INVALID_ARGUMENT');
  }

  const deadlineAt = Number.isFinite(options.deadlineAt) ? options.deadlineAt : Infinity;
  const roots = resolveBrainRoots(options)
    .filter((r) => sourceFilter === 'all' || r.kind === sourceFilter)
    .sort((a, b) => (ROOT_ORDER[a.kind] ?? 9) - (ROOT_ORDER[b.kind] ?? 9));
  const inScopeKinds = new Set(roots.map((r) => r.kind));
  const successfullyScannedKinds = new Set();
  const failedKinds = new Set();
  const blockedPreferredCids = new Set();
  const existingMap = new Map(
    db.prepare('SELECT conversation_id, source_root, source_file, source_dev, source_ino, mtime_ns, size_bytes, indexed_offset, prefix_sha256 FROM sessions')
      .all()
      .map((r) => [r.conversation_id, r]),
  );

  // Only block lower-priority roots when a higher-priority source was actually in scope and failed/incomplete
  const isHigherPrevBlocked = (prev, curKind) => Boolean(
    prev && (ROOT_ORDER[prev.source_root] ?? 9) < (ROOT_ORDER[curKind] ?? 9)
      && inScopeKinds.has(prev.source_root)
      && (failedKinds.has(prev.source_root) || !successfullyScannedKinds.has(prev.source_root)),
  );
  const seenCids = new Set();
  const pendingUpserts = [];
  let totalScanned = 0;
  let partial = false;

  for (const root of roots) {
    if (Date.now() >= deadlineAt) { partial = true; failedKinds.add(root.kind); continue; }
    let dir;
    try {
      const rootStat = lstatSync(root.dir);
      if (rootStat.isSymbolicLink()) throw makeCodedError('Brain directory cannot be a symlink', 'SYMLINK_NOT_ALLOWED');
      if (!rootStat.isDirectory()) { failedKinds.add(root.kind); continue; }
      dir = opendirSync(root.dir);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) { failedKinds.add(root.kind); continue; }
      throw err;
    }

    let rootPartial = false;
    try {
      for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
        if (Date.now() >= deadlineAt) { partial = true; rootPartial = true; break; }
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        let safeId, resolved, fst;
        try {
          safeId = validateConversationId(entry.name);
          if (seenCids.has(safeId)) continue;
          const est = lstatSync(join(root.dir, safeId));
          if (est.isSymbolicLink() || !est.isDirectory()) continue;
          resolved = resolveTranscriptInRoot(safeId, root);
          if (!resolved.found) continue;
          fst = lstatSync(resolved.path, { bigint: true });
          if (fst.isSymbolicLink() || !fst.isFile() || fst.dev !== resolved.lstat_dev || fst.ino !== resolved.lstat_ino) continue;
        } catch (err) {
          if (!err || !BENIGN_CODES.has(err.code)) {
            partial = true; rootPartial = true;
            if (safeId) blockedPreferredCids.add(safeId);
          }
          continue;
        }

        seenCids.add(safeId);
        totalScanned += 1;
        const prev = existingMap.get(safeId);
        if (blockedPreferredCids.has(safeId) || isHigherPrevBlocked(prev, root.kind)) continue;
        const candTuple = {
          source_root: resolved.source_root, source_file: resolved.filename,
          source_dev: String(fst.dev), source_ino: String(fst.ino),
          mtime_ns: String(fst.mtimeNs), size_bytes: Number(fst.size),
        };
        if (prev && sameSourceTuple(prev, candTuple) && candTuple.size_bytes === 0) continue;
        if (Date.now() >= deadlineAt) { partial = true; rootPartial = true; blockedPreferredCids.add(safeId); break; }
        let opened;
        try { opened = openTranscriptReadOnly(safeId, { brainRoots: [root] }); } catch { partial = true; rootPartial = true; blockedPreferredCids.add(safeId); continue; }
        if (!opened?.found) continue;
        let meta = null, probeDigest = '', prefixMismatch = false, timedOutHere = false;
        const openedTuple = {
          source_root: opened.source_root, source_file: opened.filename,
          source_dev: String(opened.stat.dev), source_ino: String(opened.stat.ino),
          mtime_ns: String(opened.stat.mtimeNs), size_bytes: Number(opened.stat.size),
        };
        try {
          if (prev && sameSourceTuple(prev, openedTuple)) {
            if (Number(prev.indexed_offset) > 0 && prev.prefix_sha256 && !prev.prefix_sha256.startsWith('probe:')) {
              const pRes = verifyPrefixSha256(opened.fd, Number(prev.indexed_offset), prev.prefix_sha256, deadlineAt);
              if (pRes === 'timed_out') timedOutHere = true;
              else if (pRes === 'match') continue;
              else prefixMismatch = true;
            } else {
              probeDigest = computeHeadTailDigest(opened.fd, Number(opened.stat.size), deadlineAt);
              if (probeDigest === 'timed_out') timedOutHere = true;
              else if (prev.prefix_sha256 === probeDigest) continue;
              else prefixMismatch = true;
            }
          }
          if (!timedOutHere && Date.now() < deadlineAt) {
            meta = readHeadAndTailMeta(opened.fd, Number(opened.stat.size), opened.stat.mtimeNs, deadlineAt);
            if (!probeDigest && !meta.partial && Date.now() < deadlineAt) {
              probeDigest = computeHeadTailDigest(opened.fd, Number(opened.stat.size), deadlineAt);
              if (probeDigest === 'timed_out') timedOutHere = true;
            }
            if (!timedOutHere && !prefixMismatch && !meta.partial && Date.now() < deadlineAt && prev && Number(prev.indexed_offset) > 0 && prev.prefix_sha256 && !prev.prefix_sha256.startsWith('probe:') && !computeResetIndexed(prev, openedTuple)) {
              const pRes = verifyPrefixSha256(opened.fd, Number(prev.indexed_offset), prev.prefix_sha256, deadlineAt);
              if (pRes === 'timed_out') timedOutHere = true;
              else if (pRes === 'mismatch') prefixMismatch = true;
            }
          }
        } finally { try { closeSync(opened.fd); } catch { /* ignore */ } }

        // Never persist incomplete metadata when deadline cuts probing short
        if (timedOutHere || !meta || meta.partial || Date.now() >= deadlineAt) { partial = true; rootPartial = true; blockedPreferredCids.add(safeId); break; }

        pendingUpserts.push({ expectedPrev: prev ?? null, conversation_id: safeId, ...openedTuple, meta, probeDigest, prefixMismatch });
      }
    } finally { try { dir.closeSync(); } catch { /* ignore */ } }
    if (rootPartial) failedKinds.add(root.kind); else successfullyScannedKinds.add(root.kind);
  }

  const toDelete = !partial
    ? [...existingMap].filter(([cid, prev]) => !seenCids.has(cid) && successfullyScannedKinds.has(prev.source_root) && !failedKinds.has(prev.source_root)).map(([cid, prev]) => ({ conversation_id: cid, expectedPrev: prev }))
    : [];

  let added = 0, updated = 0, removed = 0;
  if (pendingUpserts.length > 0 || toDelete.length > 0) {
    if (Date.now() >= deadlineAt) {
      partial = true;
    } else {
      const selectLive = db.prepare('SELECT source_root, source_file, source_dev, source_ino, mtime_ns, size_bytes, indexed_offset, prefix_sha256, updated_at, approx_steps, first_prompt, workspaces_json, is_subagent FROM sessions WHERE conversation_id = ?');
      const insertStmt = prepareWrite(db, `INSERT INTO sessions (conversation_id, source_root, source_file, source_dev, source_ino, mtime_ns, size_bytes, started_at, updated_at, first_step, first_epoch_ms, approx_steps, first_prompt, workspaces_json, is_subagent, prefix_sha256, last_accessed_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const updateStmt = prepareWrite(db, `UPDATE sessions SET source_root = ?, source_file = ?, source_dev = ?, source_ino = ?, mtime_ns = ?, size_bytes = ?, started_at = ?, updated_at = ?, first_step = ?, first_epoch_ms = ?, approx_steps = ?, first_prompt = ?, workspaces_json = ?, is_subagent = ?, prefix_sha256 = ? WHERE conversation_id = ?`);
      const delFts = prepareWrite(db, 'DELETE FROM steps_fts WHERE rowid IN (SELECT id FROM steps WHERE conversation_id = ?)');
      const delSteps = prepareWrite(db, 'DELETE FROM steps WHERE conversation_id = ?');
      const resetSess = prepareWrite(db, 'UPDATE sessions SET indexed_steps = 0, max_step = -1, indexed_offset = 0, prefix_sha256 = ? WHERE conversation_id = ?');
      const delSess = prepareWrite(db, 'DELETE FROM sessions WHERE conversation_id = ?');
      const nowMs = Date.now();

      db.exec('BEGIN IMMEDIATE');
      try {
        for (const item of pendingUpserts) {
          if (Date.now() >= deadlineAt) { partial = true; break; }
          const live = selectLive.get(item.conversation_id), wsJson = JSON.stringify(item.meta.workspaces ?? []), sub = item.meta.is_subagent ? 1 : 0, probeSha = item.probeDigest || '';
          if (!item.expectedPrev) {
            if (live) continue;
            insertStmt.run(item.conversation_id, item.source_root, item.source_file, item.source_dev, item.source_ino, item.mtime_ns, item.size_bytes, item.meta.started_at, item.meta.updated_at, item.meta.first_step, item.meta.first_epoch_ms, item.meta.approx_steps, item.meta.first_prompt, wsJson, sub, probeSha, nowMs);
            added += 1; continue;
          }
          if (!live || (!item.prefixMismatch && sameSourceTuple(live, item)) || !sameFullSnapshotRow(live, item.expectedPrev)) continue;
          const reset = computeResetIndexed(live, item) || Boolean(item.prefixMismatch);
          const keepIndexed = !reset && Number(live.indexed_offset ?? 0) > 0;
          const mergedWs = keepIndexed ? deprioritizeBareHome([...safeParseJsonArray(live.workspaces_json), ...(item.meta.workspaces ?? [])], 5) : (item.meta.workspaces ?? []);
          const mergedPrompt = keepIndexed ? (live.first_prompt || item.meta.first_prompt) : item.meta.first_prompt;
          const mergedSub = keepIndexed ? (Number(live.is_subagent ?? 0) === 1 && !item.meta.has_user_input && !mergedPrompt ? 1 : 0) : sub;
          const mergedUpdatedAt = keepIndexed ? (item.meta.tail_updated_at || (item.meta.tail_has_unparsed_data ? item.meta.updated_at : (live.updated_at || item.meta.updated_at))) : item.meta.updated_at;
          const mergedApprox = keepIndexed ? Math.max(Number(live.approx_steps ?? 0), Number(item.meta.approx_steps ?? 0)) : item.meta.approx_steps;
          const nextPrefix = keepIndexed ? (live.prefix_sha256 || probeSha) : probeSha;
          updateStmt.run(item.source_root, item.source_file, item.source_dev, item.source_ino, item.mtime_ns, item.size_bytes, item.meta.started_at, mergedUpdatedAt, item.meta.first_step, item.meta.first_epoch_ms, mergedApprox, mergedPrompt, JSON.stringify(mergedWs), mergedSub, nextPrefix, item.conversation_id);
          if (reset) { delFts.run(item.conversation_id); delSteps.run(item.conversation_id); resetSess.run(probeSha, item.conversation_id); }
          updated += 1;
        }

        for (const delItem of toDelete) {
          if (Date.now() >= deadlineAt) { partial = true; break; }
          const live = selectLive.get(delItem.conversation_id);
          if (!live || !sameFullSnapshotRow(live, delItem.expectedPrev)) continue;
          delFts.run(delItem.conversation_id); delSteps.run(delItem.conversation_id); delSess.run(delItem.conversation_id);
          removed += 1;
        }
        db.exec('COMMIT');
      } catch (err) { try { db.exec('ROLLBACK'); } catch { /* ignore */ } throw err; }
    }
  }
  return { total_scanned: totalScanned, added, updated, removed, partial };
}

function parseSinceMs(rawSince) {
  if (rawSince === undefined || rawSince === null) return null;
  if (typeof rawSince === 'number') {
    if (!Number.isFinite(rawSince) || rawSince < 0) throw makeCodedError('Invalid since timestamp', 'INVALID_ARGUMENT');
    return rawSince;
  }
  if (typeof rawSince !== 'string') throw makeCodedError('since must be an ISO string, epoch ms, or relative window', 'INVALID_ARGUMENT');
  const trimmed = rawSince.trim();
  if (!trimmed) return null;
  const rel = /^(\d+)\s*([smhdw])$/i.exec(trimmed);
  if (rel) return Math.max(0, Date.now() - Number(rel[1]) * REL_UNIT_MS[rel[2].toLowerCase()]);
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) throw makeCodedError('Invalid since timestamp', 'INVALID_ARGUMENT');
  return ms;
}

/** List sessions from the unified SQLite catalog after incremental directory refresh. */
export function listSessions(options = {}, envOpts = {}) {
  const opts = options ?? {};
  if (!isPlainObject(opts)) throw makeCodedError('options must be a plain object', 'INVALID_ARGUMENT');
  const source = opts.source ?? 'all';
  if (typeof source !== 'string' || !VALID_SOURCES.has(source)) throw makeCodedError('source must be one of all, desktop, cli', 'INVALID_ARGUMENT');
  const rawLimit = opts.limit ?? 15;
  if (!Number.isInteger(rawLimit) || rawLimit < 1) throw makeCodedError('limit must be a positive integer', 'INVALID_ARGUMENT');
  const limit = Math.min(50, rawLimit);

  for (const k of ['query', 'workspace']) {
    if (opts[k] !== undefined && opts[k] !== null && (typeof opts[k] !== 'string' || opts[k].includes('\0'))) {
      throw makeCodedError(`Invalid ${k} filter`, 'INVALID_ARGUMENT');
    }
  }
  const queryFilter = typeof opts.query === 'string' && opts.query.trim() ? normSlashes(opts.query.trim()).toLowerCase() : null;
  const wsFilter = typeof opts.workspace === 'string' && opts.workspace.trim() ? normSlashes(opts.workspace.trim()).toLowerCase() : null;
  const sinceMs = parseSinceMs(opts.since);
  const excludeCid = typeof opts.exclude_conversation_id === 'string' && opts.exclude_conversation_id.trim()
    ? validateConversationId(opts.exclude_conversation_id.trim()) : null;
  const includeEmpty = opts.include_empty === true;
  const includeSubagents = opts.include_subagents === true;

  const rawDeadline = opts.deadline_ms ?? opts.deadlineMs ?? envOpts?.deadline_ms ?? envOpts?.deadlineMs;
  if (rawDeadline !== undefined && (typeof rawDeadline !== 'number' || !Number.isFinite(rawDeadline) || rawDeadline <= 0)) {
    throw makeCodedError('deadline_ms must be a positive number', 'INVALID_ARGUMENT');
  }
  const deadlineAt = Number.isFinite(envOpts?.deadlineAt) ? envOpts.deadlineAt : (Date.now() + (rawDeadline ?? DEFAULT_SESSIONS_DEADLINE_MS));
  const scopedEnv = { ...envOpts, deadlineAt };
  const { db } = openIndexDb(scopedEnv);
  try {
    const refresh = refreshSessionCatalog(db, { ...scopedEnv, source });
    const rows = source === 'all'
      ? db.prepare('SELECT * FROM sessions ORDER BY CAST(mtime_ns AS INTEGER) DESC, conversation_id ASC').all()
      : db.prepare('SELECT * FROM sessions WHERE source_root = ? ORDER BY CAST(mtime_ns AS INTEGER) DESC, conversation_id ASC').all(source);

    const matched = [];
    let filterPartial = false;
    for (const row of rows) {
      if (Date.now() >= deadlineAt) { filterPartial = true; break; }
      if ((excludeCid && row.conversation_id === excludeCid) || (!includeEmpty && row.approx_steps === 0 && !row.first_prompt) || (!includeSubagents && row.is_subagent)) continue;
      if (sinceMs !== null) {
        let updatedMs = NaN;
        try { updatedMs = Number(BigInt(row.mtime_ns) / 1000000n); } catch { updatedMs = Date.parse(row.updated_at); }
        if (!Number.isFinite(updatedMs) || updatedMs < sinceMs) continue;
      }
      const workspaces = safeParseJsonArray(row.workspaces_json);
      if (wsFilter && !workspaces.some((w) => normSlashes(w).toLowerCase().includes(wsFilter))) continue;
      if (queryFilter && !row.conversation_id.toLowerCase().includes(queryFilter)
        && !row.first_prompt.toLowerCase().includes(queryFilter)
        && !workspaces.some((w) => normSlashes(w).toLowerCase().includes(queryFilter))) continue;

      matched.push({
        conversation_id: row.conversation_id, source_root: row.source_root, updated_at: row.updated_at,
        started_at: row.started_at, approx_steps: row.approx_steps, size_bytes: row.size_bytes,
        first_prompt: row.first_prompt, workspaces, ...(row.is_subagent ? { is_subagent: true } : {}),
      });
    }
    return { ok: true, sessions: matched.slice(0, limit), total_sessions: matched.length, total_scanned: refresh.total_scanned, partial: refresh.partial || filterPartial };
  } finally { closeDbQuietly(db); }
}

/** Fast SQL-indexed fork parent lookup (up to 4 hops, oldest ancestor first), or null if unavailable. */
export function lookupForkParentFromCatalog(db, childCid, childFirstStep, childFirstEpochMs, brainRoots, envOpts = {}) {
  if (!db || db.isOpen === false || !Number.isInteger(childFirstStep) || childFirstStep <= 0) return null;
  const optObj = isPlainObject(envOpts) ? envOpts : {};
  const roots = Array.isArray(brainRoots) && brainRoots.length > 0
    ? brainRoots.map((r) => (typeof r === 'string' ? { kind: 'custom', dir: r } : r)).filter((r) => r?.dir)
    : resolveBrainRoots(optObj);
  const stmt = db.prepare(`
    SELECT conversation_id, source_root, source_file, first_step, first_epoch_ms, approx_steps, max_step, workspaces_json
    FROM sessions WHERE first_step <= ? AND (approx_steps - 1 >= ? OR max_step >= ?)
  `);
  let stepStmt = null;
  try { stepStmt = db.prepare('SELECT created_at FROM steps WHERE conversation_id = ? AND step_index = ?'); } catch { /* ignore */ }

  const home = optObj.env?.HOME || optObj.env?.USERPROFILE || homedir();
  const visited = new Set(childCid ? [childCid] : []);
  const ancestorsRev = [];
  let curStep = childFirstStep, curWs = toNonHomeWs(optObj.childWorkspaces, home);
  let curEpoch = typeof childFirstEpochMs === 'number' && Number.isFinite(childFirstEpochMs) ? childFirstEpochMs : null;

  for (let hop = 0; hop < MAX_FORK_DEPTH && curStep > 0; hop += 1) {
    const needPrev = curStep - 1;
    let rows;
    try { rows = stmt.all(needPrev, needPrev, needPrev); } catch { return null; }

    let best = null;
    for (const r of rows) {
      if (visited.has(r.conversation_id)) continue;
      const candEpoch = typeof r.first_epoch_ms === 'number' && Number.isFinite(r.first_epoch_ms) ? r.first_epoch_ms : null;
      if (curEpoch !== null && candEpoch !== null && candEpoch > curEpoch + 5000) continue;
      let stepEpoch = null;
      if (stepStmt) {
        try {
          const sr = stepStmt.get(r.conversation_id, needPrev);
          const parsed = sr?.created_at ? Date.parse(sr.created_at) : NaN;
          if (Number.isFinite(parsed)) stepEpoch = parsed;
        } catch { /* ignore */ }
      }
      if (curEpoch !== null && stepEpoch !== null && stepEpoch > curEpoch + 5000) continue;
      const candWs = toNonHomeWs(safeParseJsonArray(r.workspaces_json), home);
      const hasWsMatch = curWs.length > 0 && candWs.length > 0 ? wsOverlap(curWs, candWs) : null;
      if (hasWsMatch === false) continue;
      const candMax = Math.max((r.approx_steps ?? 0) - 1, r.max_step ?? -1);
      const cmpEpoch = stepEpoch ?? candEpoch;
      const cand = {
        exact: candMax === needPrev ? 1 : 0, wsMatch: hasWsMatch === true ? 1 : 0,
        gap: (curEpoch !== null && cmpEpoch !== null) ? Math.max(0, curEpoch - cmpEpoch) : Infinity,
        row: r, epoch: candEpoch, ws: candWs,
      };
      if (isBetterFork(cand, best)) best = cand;
    }
    if (!best) break;
    const r = best.row;
    const matchedRoot = roots.find((rt) => rt.kind === r.source_root) ?? roots[0];
    ancestorsRev.push({
      cid: r.conversation_id, min_step: r.first_step, max_step: needPrev,
      path: matchedRoot ? join(matchedRoot.dir, r.conversation_id, '.system_generated', 'logs', r.source_file || 'transcript.jsonl') : '',
    });
    visited.add(r.conversation_id);
    curStep = r.first_step;
    curEpoch = best.epoch ?? curEpoch;
    if (curWs.length === 0 && best.ws.length > 0) curWs = best.ws;
  }
  return ancestorsRev.length > 0 ? ancestorsRev.reverse() : null;
}

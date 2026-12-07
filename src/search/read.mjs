import { VALID_ROLES, VALID_SOURCES, VALID_TIMELINE_KINDS, isPlainObject, makeCodedError } from '../core/config.mjs';
import { validateConversationId } from '../core/paths.mjs';
import { decodeSqlText, sqlNulSafeText } from '../core/sqlite.mjs';
import { closeDbQuietly, openIndexDb, pruneIndexedStepsIfNeeded, touchSessionAccess } from '../index/db.mjs';
import { syncConversationSteps } from '../index/sync.mjs';
import {
  appendCommonSqlFilters,
  buildRoleFilterClause,
  safeParseFilesJson,
  safeSlice,
} from './rank.mjs';

const MAX_READ_STEPS_RETURN = 50;
const DEFAULT_AROUND_WINDOW = 2;
const MAX_AROUND_WINDOW = 10;
const MAX_STEPS_ARRAY = 20;
const MAX_RANGES_ARRAY = 10;
const DEFAULT_READ_DEADLINE_MS = 5000;

function resolveDeadlineAt(params, envOpts) {
  if (Number.isFinite(envOpts?.deadlineAt)) return envOpts.deadlineAt;
  const raw = params?.deadline_ms ?? params?.deadlineMs ?? envOpts?.deadline_ms ?? envOpts?.deadlineMs;
  if (raw !== undefined) {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
      throw makeCodedError('deadline_ms must be a positive number', 'INVALID_ARGUMENT');
    }
    return Date.now() + raw;
  }
  return Date.now() + DEFAULT_READ_DEADLINE_MS;
}

function assertNonNegInt(val, name) {
  if (!Number.isSafeInteger(val) || val < 0) {
    throw makeCodedError(`${name} must be a non-negative safe integer`, 'INVALID_ARGUMENT');
  }
  return val;
}

function parseBoolOpt(val, def, name) {
  if (val === undefined) return def;
  if (typeof val !== 'boolean') throw makeCodedError(`${name} must be a boolean`, 'INVALID_ARGUMENT');
  return val;
}

function resolveSourceFilter(params, envOpts) {
  const source = params.source ?? envOpts?.source ?? 'all';
  if (typeof source !== 'string' || !VALID_SOURCES.has(source)) {
    throw makeCodedError(`Invalid source: ${source}`, 'INVALID_ARGUMENT');
  }
  return source;
}

function truncateContentFairly(text, cap) {
  if (text.length <= cap) return { text, truncated: false };
  if (cap <= 0) return { text: '', truncated: true };
  const marker = '\n...[truncated]...\n';
  if (cap >= 120) {
    const inner = cap - marker.length;
    const headLen = Math.floor(inner * 0.65);
    const tailLen = inner - headLen;
    return {
      text: `${safeSlice(text, 0, headLen)}${marker}${safeSlice(text, text.length - tailLen, text.length)}`,
      truncated: true,
    };
  }
  const shortMarker = '...';
  if (cap <= shortMarker.length) return { text: safeSlice(text, 0, cap), truncated: true };
  return { text: `${safeSlice(text, 0, cap - shortMarker.length)}${shortMarker}`, truncated: true };
}

function parseSelectionMode(params) {
  const hasRange = params.start_step !== undefined || params.end_step !== undefined;
  const hasAround = params.around_step !== undefined || params.window !== undefined;
  const hasSteps = params.steps !== undefined;
  const hasRanges = params.ranges !== undefined;
  if ([hasRange, hasAround, hasSteps, hasRanges].filter(Boolean).length !== 1) {
    throw makeCodedError('Specify strictly one selection mode: start_step+end_step, around_step, steps, or ranges', 'INVALID_ARGUMENT');
  }

  if (hasRange) {
    const start = assertNonNegInt(params.start_step, 'start_step');
    const end = assertNonNegInt(params.end_step, 'end_step');
    if (start > end) throw makeCodedError('start_step must be <= end_step', 'INVALID_ARGUMENT');
    return { mode: 'range', meta: { start_step: start, end_step: end }, sqlPredicate: 'step_index BETWEEN ? AND ?', sqlParams: [start, end] };
  }

  if (hasAround) {
    const around = assertNonNegInt(params.around_step, 'around_step');
    const win = params.window === undefined ? DEFAULT_AROUND_WINDOW : assertNonNegInt(params.window, 'window');
    if (win > MAX_AROUND_WINDOW) throw makeCodedError(`window must be between 0 and ${MAX_AROUND_WINDOW}`, 'INVALID_ARGUMENT');
    if (!Number.isSafeInteger(around + win)) throw makeCodedError('around_step + window exceeds safe integer limit', 'INVALID_ARGUMENT');
    return { mode: 'around', meta: { around_step: around, window: win }, sqlPredicate: 'step_index BETWEEN ? AND ?', sqlParams: [Math.max(0, around - win), around + win] };
  }

  if (hasSteps) {
    if (!Array.isArray(params.steps) || params.steps.length < 1 || params.steps.length > MAX_STEPS_ARRAY) {
      throw makeCodedError(`steps must be an array of 1..${MAX_STEPS_ARRAY} non-negative integers`, 'INVALID_ARGUMENT');
    }
    const uniqueSteps = Array.from(new Set(params.steps.map((s) => assertNonNegInt(s, 'steps[]')))).sort((a, b) => a - b);
    return { mode: 'steps', meta: {}, sqlPredicate: `step_index IN (${uniqueSteps.map(() => '?').join(', ')})`, sqlParams: uniqueSteps };
  }

  if (!Array.isArray(params.ranges) || params.ranges.length < 1 || params.ranges.length > MAX_RANGES_ARRAY) {
    throw makeCodedError(`ranges must be an array of 1..${MAX_RANGES_ARRAY} {start_step, end_step} objects`, 'INVALID_ARGUMENT');
  }
  const rangeClauses = [], rangeParams = [];
  for (const r of params.ranges) {
    if (!isPlainObject(r)) throw makeCodedError('Each item in ranges must be a plain object', 'INVALID_ARGUMENT');
    const s = assertNonNegInt(r.start_step, 'ranges[].start_step');
    const e = assertNonNegInt(r.end_step, 'ranges[].end_step');
    if (s > e) throw makeCodedError('ranges[].start_step must be <= end_step', 'INVALID_ARGUMENT');
    rangeClauses.push('(step_index BETWEEN ? AND ?)');
    rangeParams.push(s, e);
  }
  return { mode: 'ranges', meta: {}, sqlPredicate: `(${rangeClauses.join(' OR ')})`, sqlParams: rangeParams };
}

function allocateWaterFillingCaps(texts, maxChars) {
  const sorted = texts.map((t, idx) => ({ idx, len: t.length })).sort((a, b) => a.len - b.len);
  const caps = new Array(texts.length).fill(0);
  let remainingBudget = maxChars, remainingCount = texts.length;

  for (let i = 0; i < sorted.length; i += 1) {
    const fairShare = Math.floor(remainingBudget / remainingCount);
    const item = sorted[i];
    if (item.len <= fairShare) {
      caps[item.idx] = item.len;
      remainingBudget -= item.len;
      remainingCount -= 1;
    } else {
      const rem = remainingBudget % remainingCount;
      for (let j = i; j < sorted.length; j += 1) caps[sorted[j].idx] = fairShare + (j - i < rem ? 1 : 0);
      break;
    }
  }
  return caps;
}

function syncStatusFlags(sync) {
  const timed_out = Boolean(sync?.timed_out);
  const skipped_large = Boolean(sync?.skipped_large);
  const partial = Boolean(sync?.partial || timed_out || skipped_large);
  return { partial, timed_out, skipped_large };
}

function appendSourceRootFilter(conditions, sqlParams, source) {
  if (source !== 'all') {
    conditions.push('EXISTS (SELECT 1 FROM sessions sess WHERE sess.conversation_id = steps.conversation_id AND sess.source_root = ?)');
    sqlParams.push(source);
  }
}

function readConsistentSession(db, conversationId, envOpts, source, deadlineAt, queryRowsFn) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const sync = syncConversationSteps(db, conversationId, { ...envOpts, source, deadlineAt });
    if (!sync.found || sync.stale_cache) return { sync, rows: null, stats: null };
    db.exec('BEGIN;');
    try {
      const live = db.prepare('SELECT source_root, source_file, source_dev, source_ino, indexed_offset, prefix_sha256, indexed_steps, max_step FROM sessions WHERE conversation_id = ?').get(conversationId);
      const sourceMatch = live && live.source_root === sync.source_root && live.source_file === sync.source_file
        && live.source_dev === sync.source_dev && live.source_ino === sync.source_ino
        && Number(live.indexed_offset) === Number(sync.byte_offset) && live.prefix_sha256 === sync.prefix_sha256
        && (source === 'all' || live.source_root === source);
      if (sourceMatch) {
        const rows = queryRowsFn();
        const stats = { total_steps: Number(live.indexed_steps ?? 0), max_step_index: Number(live.max_step ?? -1) };
        db.exec('COMMIT;');
        return { sync, rows, stats };
      }
      db.exec('COMMIT;');
    } catch (err) {
      try { db.exec('ROLLBACK;'); } catch { /* ignore */ }
      throw err;
    }
    if (Date.now() >= deadlineAt) break;
  }
  return {
    sync: {
      ok: false, found: true, conversation_id: conversationId, source_root: null, source_file: null,
      source_path: null, byte_offset: 0, file_size: 0, mtime_ms: 0, total_steps: 0, max_step_index: -1,
      added_steps: 0, skipped_lines: 0, rebuilt: false, did_write: false, partial: true, timed_out: true,
      skipped_large: false, stale_cache: true,
    },
    rows: null,
    stats: null,
  };
}

/**
 * Read bounded steps from a single conversation using strictly one selection mode
 * (`start_step+end_step`, `around_step`, `steps`, or `ranges`) with fair water-filling truncation.
 */
export function readTranscriptSteps(params, envOpts = {}) {
  if (!isPlainObject(params)) throw makeCodedError('params must be a plain object', 'INVALID_ARGUMENT');
  const conversationId = validateConversationId(params.conversation_id);
  const selection = parseSelectionMode(params);
  const source = resolveSourceFilter(params, envOpts);

  const role = params.role ?? 'all';
  if (typeof role !== 'string' || !VALID_ROLES.has(role)) throw makeCodedError(`Invalid role: ${role}`, 'INVALID_ARGUMENT');
  const includeSystem = parseBoolOpt(params.include_system, false, 'include_system');
  const cleanUser = parseBoolOpt(params.clean_user, true, 'clean_user');
  const maxChars = params.max_chars ?? 3200;
  if (!Number.isInteger(maxChars) || maxChars < 200 || maxChars > 3800) {
    throw makeCodedError('max_chars must be an integer between 200 and 3800', 'INVALID_ARGUMENT');
  }

  const deadlineAt = resolveDeadlineAt(params, envOpts);
  const { db, db_path } = openIndexDb({ ...envOpts, deadlineAt });
  try {
    const conditions = ['conversation_id = ?', selection.sqlPredicate];
    const sqlParams = [conversationId, ...selection.sqlParams];
    appendCommonSqlFilters(conditions, sqlParams, { role, includeSystem }, '');
    appendSourceRootFilter(conditions, sqlParams, source);

    const { sync, rows, stats } = readConsistentSession(db, conversationId, envOpts, source, deadlineAt, () => db.prepare(
      `SELECT step_index, source, type, created_at, files_json,
              CASE WHEN ? = 1 AND UPPER(type) = 'USER_INPUT' THEN ${sqlNulSafeText('COALESCE(fts_text, raw_text)')} ELSE ${sqlNulSafeText('raw_text')} END AS selected_text
       FROM steps
       WHERE ${conditions.join(' AND ')}
       ORDER BY step_index ASC
       LIMIT ?`,
    ).all(cleanUser ? 1 : 0, ...sqlParams, MAX_READ_STEPS_RETURN + 1));

    const statusFlags = syncStatusFlags(sync);
    if (!sync.found) {
      return {
        ok: false, found: false, reason: sync.reason ?? 'CONVERSATION_NOT_FOUND',
        conversation_id: conversationId, ...selection.meta, ...statusFlags, steps: [],
      };
    }
    if (sync.stale_cache || !rows) {
      return {
        ok: false, found: true, reason: sync.skipped_large ? 'TRANSCRIPT_TOO_LARGE' : 'TIMED_OUT',
        conversation_id: conversationId, ...selection.meta, role, include_system: includeSystem,
        clean_user: cleanUser, total_steps: 0, max_step_index: -1, max_chars: maxChars,
        truncated: false, ...statusFlags, steps: [],
      };
    }
    touchSessionAccess(db, [conversationId]);

    const hasMore = rows.length > MAX_READ_STEPS_RETURN;
    const pageRows = hasMore ? rows.slice(0, MAX_READ_STEPS_RETURN) : rows;
    const nextStep = selection.mode === 'range' && hasMore ? Number(rows[MAX_READ_STEPS_RETURN].step_index) : null;
    const texts = pageRows.map((r) => decodeSqlText(r.selected_text) ?? '');
    const caps = pageRows.length > 0 ? allocateWaterFillingCaps(texts, maxChars) : [];
    let anyTruncated = false;

    const steps = pageRows.map((row, idx) => {
      const fullText = texts[idx];
      const clipped = truncateContentFairly(fullText, caps[idx]);
      if (clipped.truncated) anyTruncated = true;
      return {
        step_index: Number(row.step_index),
        source: row.source,
        type: row.type,
        created_at: row.created_at,
        chars: fullText.length,
        content: clipped.text,
        files: safeParseFilesJson(row.files_json),
        truncated: clipped.truncated,
      };
    });

    if (sync.did_write && Date.now() < deadlineAt) {
      pruneIndexedStepsIfNeeded(db, db_path, { ...envOpts, protectedIds: [conversationId], deadlineAt });
    }

    return {
      ok: true, found: true, conversation_id: conversationId, ...selection.meta,
      role, include_system: includeSystem, clean_user: cleanUser,
      total_steps: stats.total_steps, max_step_index: stats.max_step_index, max_chars: maxChars,
      truncated: anyTruncated || hasMore,
      ...statusFlags,
      ...(nextStep !== null ? { next_step: nextStep } : {}),
      steps,
    };
  } finally {
    closeDbQuietly(db);
  }
}

/** List compact high-level timeline entries (`all|user|files|checkpoints`) for a conversation. */
export function getTranscriptTimeline(params, envOpts = {}) {
  if (!isPlainObject(params)) throw makeCodedError('params must be a plain object', 'INVALID_ARGUMENT');
  const conversationId = validateConversationId(params.conversation_id);
  const source = resolveSourceFilter(params, envOpts);

  const kind = params.kind ?? 'all';
  if (typeof kind !== 'string' || !VALID_TIMELINE_KINDS.has(kind)) {
    throw makeCodedError(`Invalid timeline kind: ${kind}`, 'INVALID_ARGUMENT');
  }
  const limit = params.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw makeCodedError('limit must be an integer between 1 and 50', 'INVALID_ARGUMENT');
  }
  const includeSystem = parseBoolOpt(params.include_system, false, 'include_system');
  const afterStep = params.after_step !== undefined ? assertNonNegInt(params.after_step, 'after_step') : null;
  const beforeStep = params.before_step !== undefined ? assertNonNegInt(params.before_step, 'before_step') : null;
  if (afterStep !== null && beforeStep !== null && afterStep > beforeStep) {
    throw makeCodedError('after_step must be <= before_step', 'INVALID_ARGUMENT');
  }

  const deadlineAt = resolveDeadlineAt(params, envOpts);
  const { db, db_path } = openIndexDb({ ...envOpts, deadlineAt });
  try {
    const conditions = ['conversation_id = ?'];
    const sqlParams = [conversationId];
    if (kind === 'user') conditions.push(buildRoleFilterClause('user', ''));
    else if (kind === 'files') conditions.push("(files_json != '[]' AND files_json != '')");
    else if (kind === 'checkpoints') conditions.push("UPPER(type) = 'CHECKPOINT'");

    if (!includeSystem && kind !== 'user' && kind !== 'checkpoints') conditions.push('is_noise = 0');
    if (afterStep !== null) { conditions.push('step_index >= ?'); sqlParams.push(afterStep); }
    if (beforeStep !== null) { conditions.push('step_index <= ?'); sqlParams.push(beforeStep); }
    appendSourceRootFilter(conditions, sqlParams, source);

    const { sync, rows, stats } = readConsistentSession(db, conversationId, envOpts, source, deadlineAt, () => db.prepare(
      `SELECT step_index, created_at, source, type, ${sqlNulSafeText('preview_text')} AS preview_text, files_json, ${sqlNulSafeText('raw_text')} AS raw_text
       FROM steps
       WHERE ${conditions.join(' AND ')}
       ORDER BY step_index DESC
       LIMIT ?`,
    ).all(...sqlParams, limit));

    const statusFlags = syncStatusFlags(sync);
    if (!sync.found) {
      return {
        ok: false, found: false, reason: sync.reason ?? 'CONVERSATION_NOT_FOUND',
        conversation_id: conversationId, kind, limit, total_steps: 0, max_step_index: -1,
        ...statusFlags, entries: [],
      };
    }
    if (sync.stale_cache || !rows) {
      return {
        ok: false, found: true, reason: sync.skipped_large ? 'TRANSCRIPT_TOO_LARGE' : 'TIMED_OUT',
        conversation_id: conversationId, kind, limit, total_steps: 0, max_step_index: -1,
        ...statusFlags, entries: [],
      };
    }
    touchSessionAccess(db, [conversationId]);

    const entries = rows.map((row) => {
      const prevDecoded = decodeSqlText(row.preview_text), rawDecoded = decodeSqlText(row.raw_text);
      const normalized = typeof prevDecoded === 'string' ? prevDecoded.replace(/\s+/g, ' ').trim() : '';
      const summary = normalized.length > 220 ? `${safeSlice(normalized, 0, 217).trimEnd()}...` : normalized;
      return {
        step_index: Number(row.step_index),
        created_at: row.created_at,
        source: row.source,
        type: row.type,
        chars: typeof rawDecoded === 'string' ? rawDecoded.length : 0,
        summary,
        files: safeParseFilesJson(row.files_json),
      };
    });

    if (sync.did_write && Date.now() < deadlineAt) {
      pruneIndexedStepsIfNeeded(db, db_path, { ...envOpts, protectedIds: [conversationId], deadlineAt });
    }

    return {
      ok: true, found: true, conversation_id: conversationId, kind, limit,
      total_steps: stats.total_steps, max_step_index: stats.max_step_index,
      ...statusFlags, entries,
    };
  } finally {
    closeDbQuietly(db);
  }
}

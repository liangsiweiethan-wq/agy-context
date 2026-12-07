#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { clampInt } from '../core/config.mjs';
import {
  openTranscriptFileSafe,
  resolveBrainRoots,
  resolveTranscriptSource,
  validateConversationId,
} from '../core/paths.mjs';
import {
  COMPACTION_NEW_SESSION_THRESHOLD,
  WATERMARK_TIERS,
  buildMultiCompactionNotice,
  buildSweetSpotStopPrompt,
  sendDesktopNotice,
} from './notify.mjs';
import {
  FRESH_CHECKPOINT_MAX_GAP,
  buildLeanRehydration,
  resolveForkAncestors,
  scanTranscript,
} from './rehydrate.mjs';
import {
  claimGuardCheckpoint,
  closeGuardDbQuietly,
  getGuardState,
  openGuardDb,
  saveGuardState,
} from './state.mjs';

const DEFAULT_HOOK_BUDGET_MS = 3_500;
const MAX_HOOK_BUDGET_MS = 4_200;
const MISSING_TRANSCRIPT_CODES = new Set([
  'ENOENT', 'ENOTDIR', 'BRAIN_DIR_MISSING', 'CONVERSATION_NOT_FOUND', 'LOGS_DIR_MISSING', 'TRANSCRIPT_NOT_FOUND',
]);

const remMs = (deadlineAt) => Math.max(0, deadlineAt - Date.now());

function closeOpenedHandles(compactOpened, fullOpened) {
  if (compactOpened?.fd !== undefined) try { fs.closeSync(compactOpened.fd); } catch { /* ignore */ }
  if (fullOpened && fullOpened !== compactOpened && fullOpened.fd !== undefined) {
    try { fs.closeSync(fullOpened.fd); } catch { /* ignore */ }
  }
}

function tryOpenSafe(filePath, expectedCid, roots, deadlineAt) {
  try {
    return openTranscriptFileSafe(filePath, { expectedConversationId: expectedCid, roots, deadlineMs: remMs(deadlineAt) });
  } catch (err) {
    if (err && MISSING_TRANSCRIPT_CODES.has(err.code)) return null;
    throw err;
  }
}

function openVerifiedTranscripts(payload, env, deadlineAt) {
  const rawCid = payload?.conversationId ?? payload?.conversation_id;
  const expectedCid = rawCid !== undefined && rawCid !== null && rawCid !== '' ? validateConversationId(rawCid) : undefined;
  const tp = typeof payload?.transcriptPath === 'string' ? payload.transcriptPath : (typeof payload?.transcript_path === 'string' ? payload.transcript_path : '');
  const ad = typeof payload?.artifactDirectoryPath === 'string' ? payload.artifactDirectoryPath : (typeof payload?.artifact_directory_path === 'string' ? payload.artifact_directory_path : '');
  const roots = resolveBrainRoots({ env });

  let compactOpened = null;
  if (tp.trim()) {
    compactOpened = tryOpenSafe(tp.trim(), expectedCid, roots, deadlineAt);
  } else if (ad.trim()) {
    const logs = path.join(ad.trim(), '.system_generated', 'logs');
    compactOpened = tryOpenSafe(path.join(logs, 'transcript.jsonl'), expectedCid, roots, deadlineAt)
      ?? tryOpenSafe(path.join(logs, 'transcript_full.jsonl'), expectedCid, roots, deadlineAt);
  } else if (expectedCid) {
    const src = resolveTranscriptSource(expectedCid, { env });
    if (src?.found && src.path) {
      const compactCand = path.join(path.dirname(src.path), 'transcript.jsonl');
      compactOpened = tryOpenSafe(compactCand, expectedCid, roots, deadlineAt)
        ?? tryOpenSafe(src.path, expectedCid, roots, deadlineAt);
    }
  }
  if (!compactOpened) return null;

  let fullOpened = compactOpened;
  if (compactOpened.filename !== 'transcript_full.jsonl') {
    const fullCand = path.join(path.dirname(compactOpened.path), 'transcript_full.jsonl');
    try {
      fullOpened = tryOpenSafe(fullCand, compactOpened.conversation_id, roots, deadlineAt) ?? compactOpened;
    } catch (err) {
      closeOpenedHandles(compactOpened, null);
      throw err;
    }
  }
  return { compactOpened, fullOpened, roots, cid: compactOpened.conversation_id };
}

function resolveDeadlineAt(env, deps) {
  const explicit = deps?.deadlineAt ?? deps?.deadline_at;
  if (typeof explicit === 'number' && Number.isFinite(explicit)) return explicit;
  const rawBudget = deps?.hookBudgetMs ?? deps?.hook_budget_ms ?? env?.AGY_CONTEXT_GUARD_BUDGET_MS;
  return Date.now() + clampInt(rawBudget, 0, MAX_HOOK_BUDGET_MS, DEFAULT_HOOK_BUDGET_MS);
}

/**
 * Antigravity PreInvocation hook: emits `{}` or `{ injectSteps: [{ systemMessage: { systemMessage } }] }`
 * with ZERO `metadata` property to avoid Antigravity 2.38.0 panic.
 */
export function runGuardHook(rawInput, env = process.env, deps = {}) {
  if (typeof rawInput !== 'string' || !rawInput.trim()) return {};
  let payload;
  try { payload = JSON.parse(rawInput); } catch { return {}; }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};

  const deadlineAt = resolveDeadlineAt(env, deps);
  if (Date.now() >= deadlineAt) return {};

  let opened;
  try {
    opened = openVerifiedTranscripts(payload, env, deadlineAt);
  } catch (err) {
    if (err?.code === 'TIMED_OUT') return {};
    throw err;
  }
  if (!opened) return {};

  const { compactOpened, fullOpened, roots, cid } = opened;
  const notify = typeof deps?.notify === 'function' ? deps.notify : sendDesktopNotice;
  const envOpts = { env, deadlineAt };
  let db = null;

  try {
    db = openGuardDb(envOpts);
    const prevState = getGuardState(db, cid, envOpts);
    const hadState = Boolean(prevState);
    const prevCp = prevState ? (prevState.last_checkpoint ?? null) : null;
    const casOpts = prevState && !prevState.from_legacy
      ? {
          expectedPrevCheckpoint: prevCp,
          expectedPrevPrefixSha256: prevState.prefix_sha256 || '',
          expectedPrevOffset: Number(prevState.checked_offset) || 0,
          expectedPrevSourceFile: prevState.source_file || '',
          expectedPrevSourceDev: prevState.source_dev || '',
          expectedPrevSourceIno: prevState.source_ino || '',
          deadlineAt,
        }
      : { expectNoRow: true, deadlineAt };

    const scan = scanTranscript(compactOpened, prevState || {}, { deadlineAt });
    if (scan.timed_out || Date.now() >= deadlineAt) return {};

    const nextState = {
      last_checkpoint: scan.latest_cp,
      checked_offset: scan.new_offset,
      active_tokens: scan.active_tokens,
      warned_tier: scan.warned_tier,
      compaction_count: scan.compaction_count,
      source_file: scan.source_file,
      source_dev: scan.source_dev,
      source_ino: scan.source_ino,
      prefix_sha256: scan.prefix_sha256,
      fork_ancestors: prevState?.fork_ancestors || null,
      last_notice: prevState?.last_notice || null,
      updated_at: new Date().toISOString(),
    };

    const sawCompactionOrStop = Boolean(
      prevState && (
        prevState.compaction_count > 0
        || prevState.last_checkpoint !== null
        || prevState.last_notice?.sweet_spot_stop_sent
        || prevState.last_notice?.kind === 'rehydrate'
        || prevState.last_notice?.kind === 'watermark'
      ),
    ) || scan.compaction_count > 0 || scan.latest_cp !== null;

    const isRealRebuild = Boolean(prevState?.prefix_sha256) && scan.rebuilt;
    const hasFreshCp = scan.latest_cp !== null
      && (scan.latest_cp !== prevCp || isRealRebuild)
      && scan.already_marked_cp !== scan.latest_cp;

    if (hasFreshCp) {
      const isStaleFirstRun = !hadState && scan.max_step > scan.latest_cp && scan.max_step - scan.latest_cp > FRESH_CHECKPOINT_MAX_GAP;
      if (!isStaleFirstRun) {
        const ancestors = resolveForkAncestors(fullOpened, nextState.fork_ancestors, { env, roots, deadlineAt });
        if (Date.now() >= deadlineAt) return {};
        nextState.fork_ancestors = ancestors;

        const rehyd = buildLeanRehydration(fullOpened, scan.latest_cp, ancestors, {
          compaction_count: Math.max(1, scan.compaction_count), separateFullSource: fullOpened !== compactOpened, env, roots, deadlineAt,
        });
        if (rehyd?.timed_out || rehyd?.deferred || Date.now() >= deadlineAt) return {};

        if (rehyd) {
          nextState.warned_tier = 0;
          const kb = (rehyd.bytes / 1024).toFixed(1);
          const subtitle = scan.compaction_count >= COMPACTION_NEW_SESSION_THRESHOLD
            ? `第 ${scan.compaction_count} 次压缩已重锚 (step ${scan.latest_cp})`
            : `压缩回水与重锚完成 (step ${scan.latest_cp})`;
          const body = `已回填 ${rehyd.kept}/${rehyd.total} 条压缩前指令（${kb} KB）并注入状态重锚。${buildMultiCompactionNotice(scan.compaction_count)}`;
          nextState.last_notice = {
            kind: 'rehydrate', at: new Date().toISOString(), checkpoint: scan.latest_cp,
            compaction_count: scan.compaction_count, subtitle, body, sweet_spot_stop_sent: true,
          };
          const claim = claimGuardCheckpoint(db, cid, scan.latest_cp, nextState, {
            ...casOpts, allowReset: isRealRebuild || Boolean(prevState?.from_legacy),
          });
          if (!claim.claimed) return {};
          try { notify('agy-context', subtitle, body, env, { transcript_path: compactOpened.path }); } catch { /* notification is best-effort */ }
          return { injectSteps: [{ systemMessage: { systemMessage: rehyd.message } }] };
        }
      }
    }

    const prevWarnedTier = Math.max(
      Number.isInteger(nextState.warned_tier) ? nextState.warned_tier : 0,
      prevState && prevState.compaction_count === 0 && nextState.compaction_count === 0 && Number.isInteger(prevState.warned_tier)
        ? prevState.warned_tier
        : 0,
    );
    nextState.warned_tier = prevWarnedTier;

    let watermarkNotice = null;
    let shouldInjectSweetSpotStop = false;
    if (scan.active_tokens > 0) {
      let matchedTier = null;
      for (const tier of WATERMARK_TIERS) {
        if (scan.active_tokens >= tier.threshold) matchedTier = tier;
      }
      if (matchedTier && matchedTier.tier > prevWarnedTier) {
        nextState.warned_tier = matchedTier.tier;
        const { subtitle, body } = matchedTier.buildNotice(scan.active_tokens, scan.compaction_count);
        watermarkNotice = { subtitle, body };
        shouldInjectSweetSpotStop = !sawCompactionOrStop && prevWarnedTier === 0 && matchedTier.tier >= 1 && nextState.compaction_count === 0;
        nextState.last_notice = {
          kind: 'watermark', at: new Date().toISOString(), tier: matchedTier.tier,
          active_tokens: scan.active_tokens, compaction_count: scan.compaction_count, subtitle, body,
          ...(sawCompactionOrStop || shouldInjectSweetSpotStop ? { sweet_spot_stop_sent: true } : {}),
        };
      }
    }
    if (!watermarkNotice && sawCompactionOrStop && !nextState.last_notice?.sweet_spot_stop_sent) {
      nextState.last_notice = { ...(nextState.last_notice || { kind: 'guard-latch' }), sweet_spot_stop_sent: true };
    }

    if (scan.unchanged && prevState && !prevState.from_legacy && !watermarkNotice) return {};
    const saved = saveGuardState(db, cid, nextState, {
      ...casOpts, allowReset: isRealRebuild || Boolean(prevState?.from_legacy),
    });
    if (saved.saved && watermarkNotice) {
      try { notify('agy-context', watermarkNotice.subtitle, watermarkNotice.body, env, { transcript_path: compactOpened.path }); } catch { /* notification is best-effort */ }
      if (shouldInjectSweetSpotStop) {
        return { injectSteps: [{ systemMessage: { systemMessage: buildSweetSpotStopPrompt(scan.active_tokens) } }] };
      }
    }
    return {};
  } finally {
    closeGuardDbQuietly(db);
    closeOpenedHandles(compactOpened, fullOpened);
  }
}

function isDirectMain() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function readStdinUtf8() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

if (isDirectMain()) {
  try {
    const rawIn = await readStdinUtf8();
    const out = runGuardHook(rawIn, process.env);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  } catch (err) {
    if (process.env.AGY_CONTEXT_DEBUG_HOOK === '1') process.stderr.write(`[guard-cli-err] ${err?.code || ''} ${err?.message || err}\n`);
    process.stdout.write('{}\n');
  }
}

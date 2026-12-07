import { resolveRuntimeConfig } from '../core/config.mjs';
import { fuseWithRrf } from '../search/rank.mjs';
import { resolveSemanticConfig } from './provider.mjs';
import { searchSemanticCandidates } from './vector.mjs';

/**
 * Resolve effective search mode: explicit `mode` wins; when omitted, auto-selects
 * `hybrid` if local semantic embeddings are configured (unless `defaultSearchMode === 'fts'`).
 */
export function resolveEffectiveSearchMode(requestedMode, envOpts = {}) {
  if (requestedMode !== undefined) {
    const semCfg = (requestedMode === 'semantic' || requestedMode === 'hybrid') ? resolveSemanticConfig(envOpts) : null;
    return { mode: requestedMode, modeAuto: false, semCfg, configError: null };
  }

  const runtimeCfg = resolveRuntimeConfig(envOpts);
  if (runtimeCfg.default_search_mode === 'fts') {
    return { mode: 'fts', modeAuto: false, semCfg: null, configError: null };
  }

  try {
    const semCfg = resolveSemanticConfig(envOpts);
    if (semCfg.enabled) {
      return { mode: 'hybrid', modeAuto: true, semCfg, configError: null };
    }
    return { mode: 'fts', modeAuto: false, semCfg: null, configError: null };
  } catch (err) {
    return {
      mode: 'fts',
      modeAuto: false,
      semCfg: null,
      configError: err?.code || 'SEMANTIC_CONFIG_INVALID',
    };
  }
}

/**
 * Run the semantic + RRF fusion leg of hybrid search with fail-visible FTS5 degradation
 * on transient endpoint/network errors (preserving hard EMBEDDING_DIMENSION_MISMATCH errors).
 */
export async function runHybridSemanticPhase(db, executedIds, cfg, ftsCandidates, totalMatches, semCfg, semOpts, envOpts) {
  if (!semCfg?.enabled || executedIds.length === 0 || Date.now() >= cfg.deadlineAt) {
    return {
      candidates: ftsCandidates,
      totalMatches,
      partial: false,
      matchMode: null,
      semanticDegraded: false,
      semanticError: null,
    };
  }

  let sem;
  try {
    sem = await searchSemanticCandidates(
      db,
      executedIds,
      cfg.query,
      { ...semOpts, hybridMode: true, limit: cfg.limit },
      envOpts,
    );
  } catch (err) {
    if (err?.code === 'EMBEDDING_DIMENSION_MISMATCH') throw err;
    return {
      candidates: ftsCandidates,
      totalMatches,
      partial: true,
      matchMode: null,
      semanticDegraded: true,
      semanticError: err?.code || 'EMBEDDING_REQUEST_FAILED',
    };
  }

  const orderedFts = [...ftsCandidates].sort((a, b) => (b.relNorm !== a.relNorm ? b.relNorm - a.relNorm : b.step_index - a.step_index));
  const fused = fuseWithRrf(orderedFts, sem.candidates, 60);
  const timedOut = Boolean(sem.timed_out);
  return {
    candidates: fused,
    totalMatches: Math.max(totalMatches, fused.length),
    partial: Boolean(sem.partial),
    matchMode: sem.candidates.length > 0 ? 'hybrid' : null,
    semanticDegraded: timedOut,
    semanticError: timedOut ? 'EMBEDDING_TIMEOUT' : null,
  };
}

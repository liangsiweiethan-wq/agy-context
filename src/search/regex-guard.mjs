import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads';
import { makeCodedError } from '../core/config.mjs';

const MAX_SAFE_REGEX_LEN = 200;
const MAX_QUANT_BOUND = 100;
const MAX_UNBOUNDED_QUANTS = 4;
const WORKER_BOOT_TIMEOUT_MS = 2000;
const WORKER_REGEX_CHUNK_SIZE = 25;

let cachedRegexWorker = null;
let regexWorkerReady = false;
let pendingWorkerState = null;

function readQuantifier(pattern, pos) {
  if (pos >= pattern.length) return null;
  const ch = pattern[pos];
  if (ch === '*' || ch === '+' || ch === '?') {
    const end = pattern[pos + 1] === '?' ? pos + 2 : pos + 1;
    return { end, min: ch === '+' ? 1 : 0, max: ch === '?' ? 1 : Infinity, unbounded: ch !== '?' };
  }
  if (ch === '{') {
    const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos));
    if (!m) throw makeCodedError('Invalid regex: malformed quantifier', 'INVALID_REGEX');
    const min = Number.parseInt(m[1], 10);
    const max = m[2] === undefined ? min : (m[2] === '' ? Infinity : Number.parseInt(m[2], 10));
    if (min > MAX_QUANT_BOUND || (Number.isFinite(max) && max > MAX_QUANT_BOUND) || max < min) {
      throw makeCodedError('Invalid regex: quantifier bound exceeds safety limit', 'INVALID_REGEX');
    }
    const baseEnd = pos + m[0].length;
    const end = pattern[baseEnd] === '?' ? baseEnd + 1 : baseEnd;
    return { end, min, max, unbounded: max === Infinity };
  }
  return null;
}

function advanceEscape(pattern, slashIdx) {
  const next = pattern[slashIdx + 1];
  if (!next) throw makeCodedError('Invalid regex: trailing escape', 'INVALID_REGEX');
  if ((next === 'p' || next === 'P' || next === 'u') && pattern[slashIdx + 2] === '{') {
    const closeIdx = pattern.indexOf('}', slashIdx + 3);
    if (closeIdx !== -1) return closeIdx + 1;
  }
  if (next === 'x' && /^[0-9a-fA-F]{2}/.test(pattern.slice(slashIdx + 2, slashIdx + 4))) return slashIdx + 4;
  if (next === 'u' && /^[0-9a-fA-F]{4}/.test(pattern.slice(slashIdx + 2, slashIdx + 6))) return slashIdx + 6;
  return slashIdx + 2;
}

/**
 * Slim static regex safety pre-check (~75 lines) rejecting backreferences, lookarounds,
 * nested quantifiers, quantified alternations, and oversized/NUL patterns before Worker execution.
 */
export function compileSafeRegex(pattern) {
  if (typeof pattern !== 'string' || pattern.includes('\0') || pattern.trim().length === 0 || pattern.length > MAX_SAFE_REGEX_LEN) {
    throw makeCodedError('Invalid regex: pattern must be a non-empty string <= 200 chars without NUL', 'INVALID_REGEX');
  }

  const groupStack = [];
  let inClass = false;
  let unboundedCount = 0;

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '\\') {
      const next = pattern[i + 1];
      if (!inClass && next >= '1' && next <= '9') throw makeCodedError('Invalid regex: backreferences are forbidden', 'INVALID_REGEX');
      if (!inClass && next === 'k' && pattern[i + 2] === '<') throw makeCodedError('Invalid regex: named backreferences are forbidden', 'INVALID_REGEX');
      const atomEnd = advanceEscape(pattern, i);
      if (!inClass) {
        const q = readQuantifier(pattern, atomEnd);
        if (q) {
          if (q.unbounded && ++unboundedCount > MAX_UNBOUNDED_QUANTS) throw makeCodedError('Invalid regex: too many unbounded quantifiers', 'INVALID_REGEX');
          if (groupStack.length > 0) groupStack[groupStack.length - 1].hasQuant = true;
          i = q.end - 1;
          continue;
        }
      }
      i = atomEnd - 1;
      continue;
    }

    if (inClass) {
      if (ch === ']') {
        inClass = false;
        const q = readQuantifier(pattern, i + 1);
        if (q) {
          if (q.unbounded && ++unboundedCount > MAX_UNBOUNDED_QUANTS) throw makeCodedError('Invalid regex: too many unbounded quantifiers', 'INVALID_REGEX');
          if (groupStack.length > 0) groupStack[groupStack.length - 1].hasQuant = true;
          i = q.end - 1;
        }
      }
      continue;
    }

    if (ch === '[') {
      inClass = true;
      if (pattern[i + 1] === '^') i += 1;
      if (pattern[i + 1] === ']') {
        throw makeCodedError('Invalid regex: empty character class is forbidden', 'INVALID_REGEX');
      }
      continue;
    }

    if (ch === '(') {
      if (pattern[i + 1] === '?') {
        if (pattern.startsWith('(?=', i) || pattern.startsWith('(?!', i) || pattern.startsWith('(?<=', i) || pattern.startsWith('(?<!', i)) {
          throw makeCodedError('Invalid regex: lookarounds are forbidden', 'INVALID_REGEX');
        }
        const colon = pattern[i + 2] === ':' ? i + 2 : pattern.indexOf('>', i + 2);
        if (pattern[i + 2] === ':' ) i += 2;
        else if (pattern[i + 2] === '<' && colon !== -1) i = colon;
      }
      groupStack.push({ hasQuant: false, hasAlt: false });
      continue;
    }

    if (ch === '|') {
      if (groupStack.length > 0) groupStack[groupStack.length - 1].hasAlt = true;
      continue;
    }

    if (ch === ')') {
      const group = groupStack.pop();
      const q = readQuantifier(pattern, i + 1);
      if (q) {
        if (q.unbounded && ++unboundedCount > MAX_UNBOUNDED_QUANTS) throw makeCodedError('Invalid regex: too many unbounded quantifiers', 'INVALID_REGEX');
        if (group && q.max > 1 && (group.hasQuant || group.hasAlt)) {
          throw makeCodedError('Invalid regex: nested quantifier or quantified alternation', 'INVALID_REGEX');
        }
        if (groupStack.length > 0) {
          groupStack[groupStack.length - 1].hasQuant = true;
          if (group?.hasAlt) groupStack[groupStack.length - 1].hasAlt = true;
        }
        i = q.end - 1;
      } else if (group && groupStack.length > 0) {
        if (group.hasQuant) groupStack[groupStack.length - 1].hasQuant = true;
        if (group.hasAlt) groupStack[groupStack.length - 1].hasAlt = true;
      }
      continue;
    }

    if (ch === '*' || ch === '+' || ch === '?' || ch === '{') {
      throw makeCodedError('Invalid regex: misplaced quantifier', 'INVALID_REGEX');
    }

    const q = readQuantifier(pattern, i + 1);
    if (q) {
      if (q.unbounded && ++unboundedCount > MAX_UNBOUNDED_QUANTS) throw makeCodedError('Invalid regex: too many unbounded quantifiers', 'INVALID_REGEX');
      if (groupStack.length > 0) groupStack[groupStack.length - 1].hasQuant = true;
      i = q.end - 1;
    }
  }

  try {
    return new RegExp(pattern, 'iu');
  } catch (err) {
    throw makeCodedError(`Invalid regex: ${err?.message || 'syntax error'}`, 'INVALID_REGEX');
  }
}

function resetRegexWorkerState(targetWorker = null) {
  if (!targetWorker || cachedRegexWorker === targetWorker) {
    cachedRegexWorker = null;
    regexWorkerReady = false;
  }
  if (!targetWorker || pendingWorkerState?.worker === targetWorker) {
    pendingWorkerState = null;
  }
}

/** Pre-spawn the reusable regex worker thread in the background so boot overlaps I/O. */
export function startRegexWorkerEarly() {
  if ((cachedRegexWorker && regexWorkerReady) || pendingWorkerState) return;
  const bootSab = new SharedArrayBuffer(4);
  const bootCtrl = new Int32Array(bootSab);
  const worker = new Worker(new URL('./regex-worker.mjs', import.meta.url), {
    workerData: { bootSab },
    execArgv: [],
  });
  worker.unref();
  const state = { worker, bootCtrl };
  pendingWorkerState = state;
  const clearAndAbortBoot = () => {
    resetRegexWorkerState(worker);
    if (Atomics.compareExchange(bootCtrl, 0, 0, -1) === 0) Atomics.notify(bootCtrl, 0);
  };
  worker.on('error', clearAndAbortBoot);
  worker.on('exit', clearAndAbortBoot);
}

function ensureRegexWorker(bootWaitMs = WORKER_BOOT_TIMEOUT_MS) {
  if (cachedRegexWorker && regexWorkerReady) return cachedRegexWorker;
  if (Number.isFinite(bootWaitMs) && bootWaitMs <= 0) return null;
  if (!pendingWorkerState) startRegexWorkerEarly();
  const pending = pendingWorkerState;
  if (!pending) return null;

  const waitTimeout = Number.isFinite(bootWaitMs)
    ? Math.max(1, Math.min(WORKER_BOOT_TIMEOUT_MS, Math.ceil(bootWaitMs)))
    : WORKER_BOOT_TIMEOUT_MS;
  const bootResult = Atomics.wait(pending.bootCtrl, 0, 0, waitTimeout);
  if (bootResult === 'timed-out' || Atomics.load(pending.bootCtrl, 0) !== 1) {
    resetRegexWorkerState(pending.worker);
    try { pending.worker.terminate(); } catch { /* ignore */ }
    return null;
  }
  if (pendingWorkerState === pending) pendingWorkerState = null;
  cachedRegexWorker = pending.worker;
  regexWorkerReady = true;
  return pending.worker;
}

function terminateWorkerAndClosePort(worker, port) {
  resetRegexWorkerState(worker);
  try { worker.terminate(); } catch { /* ignore */ }
  if (port) {
    try { port.close(); } catch { /* ignore */ }
  }
}

function runWorkerChunk(pattern, items, deadlineAt) {
  const bootRemainingMs = Number.isFinite(deadlineAt) ? deadlineAt - Date.now() : WORKER_BOOT_TIMEOUT_MS;
  if (bootRemainingMs <= 0) return { timed_out: true, matches: [] };
  const worker = ensureRegexWorker(bootRemainingMs);
  if (!worker) return { timed_out: true, matches: [] };
  if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
    terminateWorkerAndClosePort(worker, null);
    return { timed_out: true, matches: [] };
  }

  const sab = new SharedArrayBuffer(4);
  const ctrl = new Int32Array(sab);
  const { port1, port2 } = new MessageChannel();

  try {
    worker.postMessage({ sab, replyPort: port2, pattern, items }, [port2]);
  } catch (err) {
    try { port2.close(); } catch { /* ignore */ }
    terminateWorkerAndClosePort(worker, port1);
    throw err;
  }

  const waitRemainingMs = Number.isFinite(deadlineAt) ? deadlineAt - Date.now() : 30_000;
  if (waitRemainingMs <= 0 || Atomics.wait(ctrl, 0, 0, Math.max(1, Math.ceil(waitRemainingMs))) === 'timed-out') {
    terminateWorkerAndClosePort(worker, port1);
    return { timed_out: true, matches: [] };
  }

  let received;
  try {
    received = receiveMessageOnPort(port1);
  } finally {
    try { port1.close(); } catch { /* ignore */ }
  }

  if (!received?.message) {
    terminateWorkerAndClosePort(worker, null);
    throw makeCodedError('Regex worker exited unexpectedly', 'REGEX_WORKER_FAILED');
  }
  if (received.message.ok === false) {
    throw makeCodedError(received.message.error || 'Invalid regex execution', 'INVALID_REGEX');
  }
  return { timed_out: false, matches: Array.isArray(received.message.matches) ? received.message.matches : [] };
}

/**
 * Scan candidate rows off-thread in bounded chunks via Worker + SharedArrayBuffer + Atomics.wait(),
 * tracking a single absolute deadlineAt and terminating the worker immediately upon exhaustion.
 */
export function runRegexScanOffThread(rows, pattern, deadlineAt = Infinity) {
  compileSafeRegex(pattern);
  if (!Array.isArray(rows) || rows.length === 0) return { timed_out: false, matches: [] };

  const allMatches = [];
  for (let i = 0; i < rows.length; i += WORKER_REGEX_CHUNK_SIZE) {
    if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
      return { timed_out: true, matches: allMatches };
    }
    const chunkRows = rows.slice(i, i + WORKER_REGEX_CHUNK_SIZE);
    const items = chunkRows.map((r, j) => ({
      step_index: j,
      text: typeof r.text === 'string' ? r.text : '',
    }));
    const res = runWorkerChunk(pattern, items, deadlineAt);
    if (res.timed_out) return { timed_out: true, matches: allMatches };
    for (const m of res.matches) {
      const sourceRow = chunkRows[m.step_index];
      if (!sourceRow) continue;
      allMatches.push({
        ...(sourceRow.id !== undefined ? { id: sourceRow.id } : {}),
        step_index: sourceRow.step_index ?? sourceRow.stepIndex,
        index: m.index,
        match_len: m.match_len,
      });
    }
  }
  return { timed_out: false, matches: allMatches };
}

/** Terminate any cached or booting regex worker thread for clean test teardown. */
export function resetRegexWorkerForTests() {
  const workers = [cachedRegexWorker, pendingWorkerState?.worker].filter(Boolean);
  resetRegexWorkerState(null);
  for (const worker of workers) {
    try { worker.terminate(); } catch { /* ignore */ }
  }
}

export function isRegexWorkerReady() {
  return Boolean(cachedRegexWorker && regexWorkerReady);
}

import { MAX_RESPONSE_BYTES, makeCodedError } from './config.mjs';
import { safePrefixSlice } from './clean.mjs';

const STATIC_TRUNCATED_FALLBACK = '{"ok":true,"truncated":true}';
const TOP_LEVEL_TEXT_KEYS = ['text', 'snippet', 'content', 'summary', 'first_prompt', 'error', 'message'];

function clipChars(str, maxChars) {
  if (typeof str !== 'string') return '';
  if (maxChars <= 0) return '';
  if (str.length <= maxChars) return str;
  if (maxChars <= 3) return safePrefixSlice(str, maxChars);
  return `${safePrefixSlice(str, maxChars - 3)}...`;
}

function fitStringByJsonBytes(fullText, maxBytes, buildJson) {
  if (typeof fullText !== 'string') {
    const emptyJson = buildJson('');
    return Buffer.byteLength(emptyJson, 'utf8') <= maxBytes ? emptyJson : null;
  }
  const fullJson = buildJson(fullText);
  if (Buffer.byteLength(fullJson, 'utf8') <= maxBytes) return fullJson;

  let lo = 0;
  let hi = Math.max(0, fullText.length - 1);
  let bestJson = null;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const trimmed = safePrefixSlice(fullText, mid);
    const candidate = trimmed.length < fullText.length ? `${trimmed}...` : fullText;
    const json = buildJson(candidate);
    if (Buffer.byteLength(json, 'utf8') <= maxBytes) {
      bestJson = json;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return bestJson;
}

function detectListSpec(obj) {
  if (Array.isArray(obj.hits)) return { listKey: 'hits', textKeys: ['snippet', 'text'] };
  if (Array.isArray(obj.steps)) return { listKey: 'steps', textKeys: ['content', 'text'] };
  if (Array.isArray(obj.entries)) return { listKey: 'entries', textKeys: ['summary', 'text'] };
  if (Array.isArray(obj.sessions)) return { listKey: 'sessions', textKeys: ['first_prompt', 'text'] };
  return { listKey: null, textKeys: [] };
}

function pickItemTextKey(item, textKeys) {
  for (const k of textKeys) {
    if (typeof item?.[k] === 'string') return k;
  }
  return textKeys[0] ?? 'text';
}

function capItemArrays(list, field, maxItems, maxChars) {
  for (const item of list) {
    if (Array.isArray(item?.[field]) && item[field].length > 0) {
      item[field] = item[field].slice(0, maxItems).map((v) => clipChars(String(v), maxChars));
    }
  }
}

function capExpandedTerms(obj, maxTerms = 8, maxChars = 48) {
  if (Array.isArray(obj?.expanded_terms) && obj.expanded_terms.length > 0) {
    obj.expanded_terms = obj.expanded_terms.slice(0, maxTerms).map((t) => clipChars(String(t), maxChars));
  }
}

function buildFinalResult(text, payload) {
  return { payload, text, bytes: Buffer.byteLength(text, 'utf8') };
}

/**
 * Fit any response payload within a strict UTF-8 byte cap without producing invalid JSON.
 */
export function fitPayloadToByteLimit(payload, maxBytes = MAX_RESPONSE_BYTES) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 64) {
    throw makeCodedError('maxBytes must be a safe integer >= 64', 'INVALID_ARGUMENT');
  }
  const obj = structuredClone(payload);
  let text = JSON.stringify(obj);
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return buildFinalResult(text, obj);
  }

  obj.truncated = true;
  if (typeof obj.query === 'string' && obj.query.length > 160) {
    obj.query = clipChars(obj.query, 160);
  }

  const fitsBudget = () => Buffer.byteLength(JSON.stringify(obj), 'utf8') <= maxBytes;
  const { listKey, textKeys } = detectListSpec(obj);

  if (!listKey) {
    capExpandedTerms(obj, 6, 40);
    if (fitsBudget()) return buildFinalResult(JSON.stringify(obj), obj);
    if (Array.isArray(obj.expanded_terms)) delete obj.expanded_terms;

    for (const k of TOP_LEVEL_TEXT_KEYS) {
      if (typeof obj[k] === 'string' && !fitsBudget()) {
        const fitted = fitStringByJsonBytes(obj[k], maxBytes, (cand) => {
          obj[k] = cand;
          return JSON.stringify(obj);
        });
        if (fitted !== null) return buildFinalResult(fitted, JSON.parse(fitted));
      }
    }

    const fallback = {
      ok: Boolean(obj.ok),
      ...(Object.hasOwn(obj, 'found') ? { found: Boolean(obj.found) } : {}),
      ...(typeof obj.code === 'string' ? { code: clipChars(obj.code, 48) } : {}),
      truncated: true,
    };
    if (typeof obj.error === 'string') {
      const fittedErr = fitStringByJsonBytes(obj.error, maxBytes, (cand) => {
        fallback.error = cand;
        return JSON.stringify(fallback);
      });
      if (fittedErr !== null) return buildFinalResult(fittedErr, JSON.parse(fittedErr));
    }
    const fbText = JSON.stringify(fallback);
    if (Buffer.byteLength(fbText, 'utf8') <= maxBytes) return buildFinalResult(fbText, fallback);
    return buildFinalResult(STATIC_TRUNCATED_FALLBACK, JSON.parse(STATIC_TRUNCATED_FALLBACK));
  }

  const list = obj[listKey];
  const hasOriginalNextStep = Object.hasOwn(obj, 'next_step');
  const originalNextStep = obj.next_step;
  const itemTextKey = list.map((it) => pickItemTextKey(it, textKeys));
  const origTexts = list.map((it, idx) => (typeof it?.[itemTextKey[idx]] === 'string' ? it[itemTextKey[idx]] : null));
  const origTruncated = list.map((it) => Boolean(it?.truncated));
  const maxTextLen = origTexts.reduce((max, t) => Math.max(max, t ? t.length : 0), 0);

  const applySlicedList = (count) => {
    obj[listKey] = list.slice(0, count);
    if (listKey === 'steps') {
      if (count < list.length && Number.isInteger(list[count]?.step_index)) {
        obj.next_step = list[count].step_index;
      } else if (hasOriginalNextStep) {
        obj.next_step = originalNextStep;
      } else {
        delete obj.next_step;
      }
    }
  };

  const setTextCap = (cap) => {
    const active = obj[listKey];
    for (let i = 0; i < active.length; i += 1) {
      const orig = origTexts[i];
      if (orig === null) continue;
      const k = itemTextKey[i];
      if (orig.length > cap) {
        active[i][k] = clipChars(orig, cap);
        if (listKey === 'steps') active[i].truncated = true;
      } else {
        active[i][k] = orig;
        if (listKey === 'steps') active[i].truncated = origTruncated[i];
      }
    }
  };

  const binarySearchTextCap = (minLen, upperLen) => {
    const hiStart = Math.max(0, upperLen);
    if (hiStart <= minLen) {
      setTextCap(hiStart);
      return fitsBudget();
    }
    setTextCap(minLen);
    if (!fitsBudget()) return false;
    let lo = minLen;
    let hi = hiStart;
    let best = minLen;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      setTextCap(mid);
      if (fitsBudget()) { best = mid; lo = mid + 1; } else { hi = mid - 1; }
    }
    setTextCap(best);
    return true;
  };

  if (listKey === 'sessions') {
    if (!binarySearchTextCap(100, maxTextLen)) {
      capItemArrays(list, 'workspaces', 2, 80);
      if (fitsBudget()) {
        binarySearchTextCap(100, maxTextLen);
      } else if (!binarySearchTextCap(64, 100)) {
        // Keep >= 1 primary workspace per kept session before dropping tail sessions
        capItemArrays(list, 'workspaces', 1, 72);
        if (fitsBudget()) binarySearchTextCap(64, 100);
      }
    }
    if (!fitsBudget() && list.length > 1) {
      let lo = 1;
      let hi = list.length;
      let best = 1;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        applySlicedList(mid);
        if (fitsBudget()) { best = mid; lo = mid + 1; } else { hi = mid - 1; }
      }
      applySlicedList(best);
      if (fitsBudget() && maxTextLen > 64) binarySearchTextCap(64, maxTextLen);
    }
  } else {
    if (!binarySearchTextCap(120, maxTextLen)) {
      capItemArrays(list, 'files', 5, 96);
      capItemArrays(list, 'workspaces', 2, 80);
      capExpandedTerms(obj, 8, 48);
      if (fitsBudget()) {
        binarySearchTextCap(120, maxTextLen);
      } else if (!binarySearchTextCap(48, 120)) {
        for (const it of list) {
          if (Array.isArray(it?.files) && it.files.length > 0) it.files = [];
          if (Array.isArray(it?.workspaces) && it.workspaces.length > 1) it.workspaces = [clipChars(String(it.workspaces[0]), 64)];
        }
        if (Array.isArray(obj.expanded_terms)) delete obj.expanded_terms;
        if (fitsBudget()) {
          binarySearchTextCap(48, 120);
        } else {
          for (const it of list) if (Array.isArray(it?.workspaces)) it.workspaces = [];
          if (fitsBudget()) binarySearchTextCap(48, 120);
        }
      }
    }
    if (!fitsBudget() && list.length > 1) {
      let lo = 1;
      let hi = list.length;
      let best = 1;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        applySlicedList(mid);
        if (fitsBudget()) { best = mid; lo = mid + 1; } else { hi = mid - 1; }
      }
      applySlicedList(best);
      if (fitsBudget() && maxTextLen > 48) binarySearchTextCap(48, maxTextLen);
    }
  }

  if (!fitsBudget() && obj[listKey].length === 1) {
    const item = obj[listKey][0];
    if (Array.isArray(item.files)) item.files = [];
    if (Array.isArray(item.workspaces)) item.workspaces = [];
    if (Array.isArray(obj.expanded_terms)) delete obj.expanded_terms;
    for (const mk of ['source', 'type', 'created_at', 'updated_at', 'started_at']) {
      if (typeof item[mk] === 'string' && item[mk].length > 64) item[mk] = clipChars(item[mk], 64);
    }
    if (typeof item.conversation_id === 'string' && item.conversation_id.length > 128) {
      item.conversation_id = clipChars(item.conversation_id, 128);
    }
    const k = itemTextKey[0];
    const fullItemText = origTexts[0] ?? (typeof item[k] === 'string' ? item[k] : '');
    if (listKey === 'steps') item.truncated = true;
    let fittedJson = fitStringByJsonBytes(fullItemText, maxBytes, (cand) => {
      item[k] = cand;
      return JSON.stringify(obj);
    });
    if (fittedJson === null && typeof obj.query === 'string' && obj.query.length > 32) {
      obj.query = clipChars(obj.query, 32);
      fittedJson = fitStringByJsonBytes(fullItemText, maxBytes, (cand) => {
        item[k] = cand;
        return JSON.stringify(obj);
      });
    }
    if (fittedJson !== null) return buildFinalResult(fittedJson, JSON.parse(fittedJson));
    if (listKey === 'steps') {
      const errPayload = { ok: false, error: 'Step metadata exceeds response byte budget' };
      return buildFinalResult(JSON.stringify(errPayload), errPayload);
    }
    applySlicedList(0);
  }

  text = JSON.stringify(obj);
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return buildFinalResult(text, obj);

  const minimal = {
    ok: Boolean(obj.ok),
    ...(Object.hasOwn(obj, 'found') ? { found: Boolean(obj.found) } : {}),
    truncated: true,
    ...(listKey === 'steps' && Number.isInteger(obj.next_step) ? { next_step: obj.next_step } : {}),
    [listKey]: [],
  };
  const minimalText = JSON.stringify(minimal);
  if (Buffer.byteLength(minimalText, 'utf8') <= maxBytes) return buildFinalResult(minimalText, minimal);
  return buildFinalResult(STATIC_TRUNCATED_FALLBACK, JSON.parse(STATIC_TRUNCATED_FALLBACK));
}

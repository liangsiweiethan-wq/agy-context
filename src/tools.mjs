import { validateConversationId } from './paths.mjs';
import { listRecentSessions } from './sessions.mjs';
import {
  getTranscriptTimeline,
  readTranscriptSteps,
  searchAcrossSessions,
  searchTranscript,
} from './store.mjs';
import { compileSafeRegex } from './tokenizer.mjs';

export const MAX_RESPONSE_BYTES = 4096;

const STATIC_ERROR_FALLBACK = '{"ok":false,"error":"Error response truncated to byte limit"}';
const STATIC_TRUNCATED_FALLBACK = '{"ok":true,"truncated":true}';

const VALID_ROLES = new Set(['all', 'user', 'assistant', 'error', 'tool', 'system']);
const VALID_SORTS = new Set(['hybrid', 'recent', 'relevance']);
const VALID_MODES = new Set(['fts', 'regex']);
const VALID_TIMELINE_KINDS = new Set(['user', 'files', 'all']);

const MAX_QUERY_CHARS = 2000;
const MAX_FILTER_STRING_CHARS = 256;

function makeCodedError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export const TOOL_DEFINITIONS = [
  {
    name: 'transcript_search',
    description:
      'Search a single Antigravity conversation transcript (or recent sessions via conversation_id="*") locally (read-only). Supports FTS5 with explicit uppercase OR, automatic CJK<->EN synonym expansion & relaxation, ReDoS-safe regex mode, and noise filtering. Prefer this after /compact instead of reading raw transcript*.jsonl.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: {
          type: 'string',
          description: 'Target conversation identifier, or "*" to search across recent conversations.',
        },
        query: {
          type: 'string',
          minLength: 1,
          description:
            'Search query (FTS5 keywords/CJK/explicit uppercase OR, or regex pattern when mode="regex").',
        },
        mode: {
          type: 'string',
          enum: ['fts', 'regex'],
          default: 'fts',
          description: 'Search mode: "fts" (default) or ReDoS-safe "regex".',
        },
        expand: {
          type: 'boolean',
          default: true,
          description:
            'Enable automatic bilingual CJK<->EN synonym expansion and query relaxation on 0 hits (FTS mode only).',
        },
        include_system: {
          type: 'boolean',
          default: false,
          description: 'Include boilerplate system, checkpoint, and rehydration noise steps when true.',
        },
        role: {
          type: 'string',
          enum: ['all', 'user', 'assistant', 'error', 'tool', 'system'],
          default: 'all',
          description: 'Filter results by speaker role or step type.',
        },
        after_step: {
          type: 'integer',
          minimum: 0,
          description: 'Inclusive minimum step_index (single conversation only).',
        },
        before_step: {
          type: 'integer',
          minimum: 0,
          description: 'Inclusive maximum step_index (single conversation only).',
        },
        sort: {
          type: 'string',
          enum: ['hybrid', 'recent', 'relevance'],
          default: 'hybrid',
          description: 'Result ordering strategy.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 20,
          default: 8,
          description: 'Maximum number of hits to return (1..20).',
        },
        max_sessions: {
          type: 'integer',
          minimum: 1,
          maximum: 15,
          default: 6,
          description: 'Maximum recent sessions to scan when conversation_id is "*" (1..15).',
        },
        workspace: {
          type: 'string',
          description: 'Filter candidate sessions by workspace substring when conversation_id is "*".',
        },
      },
      required: ['conversation_id', 'query'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'transcript_read_steps',
    description:
      'Read an inclusive step range (start_step..end_step) or contextual window (around_step +/- window) from a single conversation transcript locally (read-only) within a bounded <=4KB response budget, with next_step pagination.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: {
          type: 'string',
          description: 'Target conversation identifier.',
        },
        start_step: {
          type: 'integer',
          minimum: 0,
          description:
            'Inclusive starting step_index (requires end_step; mutually exclusive with around_step/window).',
        },
        end_step: {
          type: 'integer',
          minimum: 0,
          description:
            'Inclusive ending step_index (requires start_step; mutually exclusive with around_step/window).',
        },
        around_step: {
          type: 'integer',
          minimum: 0,
          description:
            'Center step_index for contextual window reading (mutually exclusive with start_step/end_step).',
        },
        window: {
          type: 'integer',
          minimum: 0,
          maximum: 10,
          default: 2,
          description: 'Steps before and after around_step to include (0..10, default 2; requires around_step).',
        },
        max_chars: {
          type: 'integer',
          minimum: 200,
          maximum: 3800,
          default: 3200,
          description: 'Maximum total step content characters (200..3800).',
        },
      },
      required: ['conversation_id'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'transcript_timeline',
    description:
      'List recent high-level timeline entries (user messages, file references, or all steps) for a single conversation transcript locally (read-only) to locate step_index ranges after /compact.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: {
          type: 'string',
          description: 'Target conversation identifier.',
        },
        kind: {
          type: 'string',
          enum: ['user', 'files', 'all'],
          default: 'all',
          description: 'Filter timeline entries by kind.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          default: 20,
          description: 'Maximum number of recent timeline entries (1..50).',
        },
        include_system: {
          type: 'boolean',
          default: false,
          description: 'Include boilerplate system, checkpoint, and rehydration noise steps when true.',
        },
      },
      required: ['conversation_id'],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: 'transcript_list_sessions',
    description:
      'List recent Antigravity conversation sessions locally (read-only) sorted by modification time, with cleaned first_prompt previews, approximate step counts, and detected workspace hints.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 30,
          default: 10,
          description: 'Maximum number of recent sessions to return (1..30).',
        },
        query: {
          type: 'string',
          description:
            'Optional case-insensitive substring filter matching conversation_id, first_prompt, or workspaces.',
        },
        workspace: {
          type: 'string',
          description: 'Optional case-insensitive substring filter matching session workspaces.',
        },
        include_empty: {
          type: 'boolean',
          default: false,
          description: 'Include sessions with zero detected steps and no prompt.',
        },
        include_subagents: {
          type: 'boolean',
          default: false,
          description:
            'Include promptless internal subagent/swarm sessions that start with SYSTEM_MESSAGE when true.',
        },
      },
      required: [],
      additionalProperties: false,
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
];

const ALLOWED_KEYS = {
  transcript_search: new Set([
    'conversation_id',
    'query',
    'mode',
    'expand',
    'include_system',
    'role',
    'after_step',
    'before_step',
    'sort',
    'limit',
    'max_sessions',
    'workspace',
  ]),
  transcript_read_steps: new Set([
    'conversation_id',
    'start_step',
    'end_step',
    'around_step',
    'window',
    'max_chars',
  ]),
  transcript_timeline: new Set([
    'conversation_id',
    'kind',
    'limit',
    'include_system',
  ]),
  transcript_list_sessions: new Set([
    'limit',
    'query',
    'workspace',
    'include_empty',
    'include_subagents',
  ]),
};

function isPlainObject(val) {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isHighSurrogate(code) {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code) {
  return code >= 0xdc00 && code <= 0xdfff;
}

function safeEndBoundary(str, index) {
  let end = Math.max(0, Math.min(str.length, index));
  if (end > 0 && end < str.length && isLowSurrogate(str.charCodeAt(end)) && isHighSurrogate(str.charCodeAt(end - 1))) {
    end -= 1;
  }
  return end;
}

function clipChars(str, maxChars) {
  if (typeof str !== 'string') return '';
  if (maxChars <= 0) return '';
  if (str.length <= maxChars) return str;
  if (maxChars <= 3) {
    return str.slice(0, safeEndBoundary(str, maxChars));
  }
  return `${str.slice(0, safeEndBoundary(str, maxChars - 3))}...`;
}

function sanitizeEcho(value, maxChars = 64) {
  const raw = typeof value === 'string' ? value : String(value ?? '');
  const singleLine = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return clipChars(singleLine, maxChars);
}

function assertAllowedKeys(args, allowedSet) {
  for (const key of Object.keys(args)) {
    if (!allowedSet.has(key)) {
      throw makeCodedError(`Unexpected argument: ${sanitizeEcho(key, 64)}`, 'INVALID_ARGUMENT');
    }
  }
}

/**
 * Binary-search the longest code-point prefix of `fullText` (plus '...' when clipped)
 * such that `buildJsonText(candidate)` fits within `maxBytes` UTF-8 bytes.
 */
function fitStringFieldByJsonBytes(fullText, maxBytes, buildJsonText) {
  if (typeof fullText !== 'string') {
    const emptyJson = buildJsonText('');
    return Buffer.byteLength(emptyJson, 'utf8') <= maxBytes ? emptyJson : null;
  }

  const fullJson = buildJsonText(fullText);
  if (Buffer.byteLength(fullJson, 'utf8') <= maxBytes) {
    return fullJson;
  }

  let lo = 0;
  let hi = Math.max(0, fullText.length - 1);
  let bestJson = null;

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const end = safeEndBoundary(fullText, mid);
    const candidate = end < fullText.length ? `${fullText.slice(0, end)}...` : fullText;
    const json = buildJsonText(candidate);
    if (Buffer.byteLength(json, 'utf8') <= maxBytes) {
      bestJson = json;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return bestJson;
}

function getListFieldAndTextKey(obj) {
  if (Array.isArray(obj.hits)) return { listKey: 'hits', textKey: 'snippet' };
  if (Array.isArray(obj.steps)) return { listKey: 'steps', textKey: 'content' };
  if (Array.isArray(obj.entries)) return { listKey: 'entries', textKey: 'summary' };
  if (Array.isArray(obj.sessions)) return { listKey: 'sessions', textKey: 'first_prompt' };
  return { listKey: null, textKey: null };
}

function capFilesArrays(list, maxFiles = 5, maxPathChars = 96) {
  for (const item of list) {
    if (Array.isArray(item?.files) && item.files.length > 0) {
      item.files = item.files.slice(0, maxFiles).map((f) => clipChars(String(f), maxPathChars));
    }
  }
}

function capWorkspacesArrays(list, maxWorkspaces = 2, maxPathChars = 80) {
  for (const item of list) {
    if (Array.isArray(item?.workspaces) && item.workspaces.length > 0) {
      item.workspaces = item.workspaces
        .slice(0, maxWorkspaces)
        .map((w) => clipChars(String(w), maxPathChars));
    }
  }
}

function capExpandedTerms(obj, maxTerms = 8, maxTermChars = 48) {
  if (Array.isArray(obj?.expanded_terms) && obj.expanded_terms.length > 0) {
    obj.expanded_terms = obj.expanded_terms
      .slice(0, maxTerms)
      .map((term) => clipChars(String(term), maxTermChars));
  }
}

/**
 * Fit a tool response payload within a strict UTF-8 byte limit without ever
 * producing invalid truncated JSON.
 */
export function fitPayloadToByteLimit(payload, maxBytes = MAX_RESPONSE_BYTES) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 128) {
    throw makeCodedError('maxBytes must be a safe integer >= 128', 'INVALID_ARGUMENT');
  }
  const obj = structuredClone(payload);
  let text = JSON.stringify(obj);
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, payload: obj, trimmed: false };
  }

  obj.truncated = true;
  if (typeof obj.query === 'string' && obj.query.length > 160) {
    obj.query = clipChars(obj.query, 160);
  }

  const { listKey, textKey } = getListFieldAndTextKey(obj);
  if (!listKey) {
    if (Array.isArray(obj.expanded_terms)) {
      delete obj.expanded_terms;
    }
    text = JSON.stringify(obj);
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
      return { text, payload: obj, trimmed: true };
    }
    const fallback = {
      ok: Boolean(obj.ok),
      ...(Object.hasOwn(obj, 'found') ? { found: Boolean(obj.found) } : {}),
      truncated: true,
    };
    if (typeof obj.conversationId === 'string') {
      fallback.conversationId = clipChars(obj.conversationId, 64);
    }
    if (typeof obj.reason === 'string') {
      fallback.reason = clipChars(obj.reason, 64);
    }
    const fallbackText = JSON.stringify(fallback);
    if (Buffer.byteLength(fallbackText, 'utf8') <= maxBytes) {
      return { text: fallbackText, payload: fallback, trimmed: true };
    }
    const minimal = { ok: Boolean(obj.ok), truncated: true };
    const minimalText = JSON.stringify(minimal);
    if (Buffer.byteLength(minimalText, 'utf8') <= maxBytes) {
      return { text: minimalText, payload: minimal, trimmed: true };
    }
    return { text: STATIC_TRUNCATED_FALLBACK, payload: JSON.parse(STATIC_TRUNCATED_FALLBACK), trimmed: true };
  }

  const list = obj[listKey];
  const hasOriginalNextStep = Object.hasOwn(obj, 'next_step');
  const originalNextStep = obj.next_step;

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

  const origTexts = list.map((item) => (typeof item?.[textKey] === 'string' ? item[textKey] : null));
  const origTruncated = list.map((item) => Boolean(item?.truncated));
  const maxTextLen = origTexts.reduce((max, t) => Math.max(max, t ? t.length : 0), 0);

  const fitsBudget = () => Buffer.byteLength(JSON.stringify(obj), 'utf8') <= maxBytes;

  const setAllItemsTextMaxLen = (cap) => {
    const activeList = obj[listKey];
    for (let i = 0; i < activeList.length; i += 1) {
      const orig = origTexts[i];
      if (orig === null) continue;
      if (orig.length > cap) {
        activeList[i][textKey] = clipChars(orig, cap);
        if (listKey === 'steps') {
          activeList[i].truncated = true;
        }
      } else {
        activeList[i][textKey] = orig;
        if (listKey === 'steps') {
          activeList[i].truncated = origTruncated[i];
        }
      }
    }
  };

  const binarySearchTextMaxLen = (minLen, upperLen) => {
    const effectiveUpper = Math.max(0, upperLen);
    if (effectiveUpper <= minLen) {
      setAllItemsTextMaxLen(effectiveUpper);
      return fitsBudget();
    }
    setAllItemsTextMaxLen(minLen);
    if (!fitsBudget()) {
      return false;
    }
    let lo = minLen;
    let hi = effectiveUpper;
    let best = minLen;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      setAllItemsTextMaxLen(mid);
      if (fitsBudget()) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    setAllItemsTextMaxLen(best);
    return true;
  };

  if (listKey === 'sessions') {
    // Phase 1: Binary-search first_prompt cap down to 100 chars while keeping workspaces intact.
    if (!binarySearchTextMaxLen(100, maxTextLen)) {
      // Phase 2: Cap workspaces to 2 entries (80 chars) and reclaim text bytes if that fits.
      capWorkspacesArrays(list, 2, 80);
      if (fitsBudget()) {
        binarySearchTextMaxLen(100, maxTextLen);
      } else {
        // Phase 3: Binary-search first_prompt cap from 100 down to 64 chars.
        if (!binarySearchTextMaxLen(64, 100)) {
          // Phase 4: Keep primary workspace (1 entry, 72 chars) on every session before dropping rows.
          capWorkspacesArrays(list, 1, 72);
          if (fitsBudget()) {
            binarySearchTextMaxLen(64, 100);
          }
        }
      }
    }

    // Phase 5: Binary-search longest session prefix keeping primary workspace intact.
    if (!fitsBudget() && list.length > 1) {
      let lo = 1;
      let hi = list.length;
      let best = 1;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        applySlicedList(mid);
        if (fitsBudget()) {
          best = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      applySlicedList(best);
      if (fitsBudget() && maxTextLen > 64) {
        binarySearchTextMaxLen(64, maxTextLen);
      }
    }
  } else {
    // Phase 1: Binary-search item text down to 120 chars before touching secondary arrays.
    if (!binarySearchTextMaxLen(120, maxTextLen)) {
      // Phase 2: Cap files/workspaces arrays and expanded_terms, then reclaim text above 120 if possible.
      capFilesArrays(list, 5, 96);
      capWorkspacesArrays(list, 2, 80);
      capExpandedTerms(obj, 8, 48);
      if (fitsBudget()) {
        binarySearchTextMaxLen(120, maxTextLen);
      } else {
        // Phase 3: Binary-search item text down to 48 chars.
        if (!binarySearchTextMaxLen(48, 120)) {
          // Phase 4: Clear secondary metadata arrays (files, workspaces, expanded_terms) before dropping items.
          for (const item of list) {
            if (Array.isArray(item?.files) && item.files.length > 0) {
              item.files = [];
            }
            if (Array.isArray(item?.workspaces) && item.workspaces.length > 0) {
              item.workspaces = [];
            }
          }
          if (Array.isArray(obj.expanded_terms)) {
            delete obj.expanded_terms;
          }
          if (fitsBudget()) {
            binarySearchTextMaxLen(48, 120);
          }
        }
      }
    }

    // Phase 5: Binary-search longest prefix of items that fits (O(log N)), then reclaim spare text bytes.
    if (!fitsBudget() && list.length > 1) {
      let lo = 1;
      let hi = list.length;
      let best = 1;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        applySlicedList(mid);
        if (fitsBudget()) {
          best = mid;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      applySlicedList(best);
      if (fitsBudget() && maxTextLen > 48) {
        binarySearchTextMaxLen(48, maxTextLen);
      }
    }
  }

  // Phase 6: If a single item still exceeds maxBytes (e.g. multi-byte CJK or escaped JSON), binary-search its text.
  if (!fitsBudget() && obj[listKey].length === 1) {
    const item = obj[listKey][0];
    if (Array.isArray(item.files) && item.files.length > 0) {
      item.files = [];
    }
    if (Array.isArray(item.workspaces) && item.workspaces.length > 0) {
      item.workspaces = [];
    }
    if (Array.isArray(obj.expanded_terms)) {
      delete obj.expanded_terms;
    }
    if (typeof item.source === 'string' && item.source.length > 64) {
      item.source = clipChars(item.source, 64);
    }
    if (typeof item.type === 'string' && item.type.length > 64) {
      item.type = clipChars(item.type, 64);
    }
    if (typeof item.created_at === 'string' && item.created_at.length > 64) {
      item.created_at = clipChars(item.created_at, 64);
    }
    if (typeof item.updated_at === 'string' && item.updated_at.length > 64) {
      item.updated_at = clipChars(item.updated_at, 64);
    }
    if (typeof item.started_at === 'string' && item.started_at.length > 64) {
      item.started_at = clipChars(item.started_at, 64);
    }
    if (typeof item.conversation_id === 'string' && item.conversation_id.length > 128) {
      item.conversation_id = clipChars(item.conversation_id, 128);
    }
    const fullItemText = origTexts[0] ?? (typeof item[textKey] === 'string' ? item[textKey] : '');
    if (listKey === 'steps') {
      item.truncated = true;
    }
    let fittedJson = fitStringFieldByJsonBytes(fullItemText, maxBytes, (candidate) => {
      item[textKey] = candidate;
      return JSON.stringify(obj);
    });
    if (fittedJson === null && typeof obj.query === 'string' && obj.query.length > 32) {
      obj.query = clipChars(obj.query, 32);
      fittedJson = fitStringFieldByJsonBytes(fullItemText, maxBytes, (candidate) => {
        item[textKey] = candidate;
        return JSON.stringify(obj);
      });
    }
    if (fittedJson !== null) {
      return { text: fittedJson, payload: JSON.parse(fittedJson), trimmed: true };
    }
    if (listKey === 'steps') {
      const errPayload = { ok: false, error: 'Step metadata exceeds 4096-byte response budget' };
      const errText = JSON.stringify(errPayload);
      return { text: errText, payload: errPayload, trimmed: true };
    }
    applySlicedList(0);
  }

  text = JSON.stringify(obj);
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, payload: obj, trimmed: true };
  }

  const minimal = {
    ok: Boolean(obj.ok),
    ...(Object.hasOwn(obj, 'found') ? { found: Boolean(obj.found) } : {}),
    truncated: true,
    ...(listKey === 'steps' && Number.isInteger(obj.next_step) ? { next_step: obj.next_step } : {}),
    [listKey]: [],
  };
  const minimalText = JSON.stringify(minimal);
  if (Buffer.byteLength(minimalText, 'utf8') <= maxBytes) {
    return { text: minimalText, payload: minimal, trimmed: true };
  }

  return {
    text: STATIC_TRUNCATED_FALLBACK,
    payload: JSON.parse(STATIC_TRUNCATED_FALLBACK),
    trimmed: true,
  };
}

function makeErrorResult(err) {
  const rawMessage = err instanceof Error ? err.message : String(err);
  const code = err && typeof err === 'object' && typeof err.code === 'string'
    ? sanitizeEcho(err.code, 64)
    : undefined;

  const payload = {
    ok: false,
    error: rawMessage,
    ...(code ? { code } : {}),
  };

  let text = JSON.stringify(payload);
  if (Buffer.byteLength(text, 'utf8') <= MAX_RESPONSE_BYTES) {
    return {
      isError: true,
      content: [{ type: 'text', text }],
    };
  }

  const fitted = fitStringFieldByJsonBytes(rawMessage, MAX_RESPONSE_BYTES, (candidate) => {
    payload.error = candidate;
    return JSON.stringify(payload);
  });

  if (fitted !== null) {
    return {
      isError: true,
      content: [{ type: 'text', text: fitted }],
    };
  }

  const withoutCode = { ok: false, error: '' };
  const fittedNoCode = fitStringFieldByJsonBytes(rawMessage, MAX_RESPONSE_BYTES, (candidate) => {
    withoutCode.error = candidate;
    return JSON.stringify(withoutCode);
  });

  return {
    isError: true,
    content: [{ type: 'text', text: fittedNoCode ?? STATIC_ERROR_FALLBACK }],
  };
}

function validateFilterString(value, fieldName, maxChars = MAX_FILTER_STRING_CHARS) {
  if (typeof value !== 'string') {
    throw makeCodedError(`${fieldName} must be a string`, 'INVALID_ARGUMENT');
  }
  if (value.includes('\0')) {
    throw makeCodedError(`${fieldName} must not contain NUL bytes`, 'INVALID_ARGUMENT');
  }
  if (value.length > maxChars) {
    throw makeCodedError(`${fieldName} must be at most ${maxChars} characters`, 'INVALID_ARGUMENT');
  }
  return value;
}

function validateAndRunSearch(args, opts) {
  assertAllowedKeys(args, ALLOWED_KEYS.transcript_search);

  // Sentinel "*" is accepted ONLY here to dispatch to cross-session search;
  // validateConversationId('*') in paths.mjs remains strict and throws INVALID_CONVERSATION_ID.
  const isCrossSession = args.conversation_id === '*';
  const conversationId = isCrossSession ? '*' : validateConversationId(args.conversation_id);

  const mode = args.mode === undefined ? 'fts' : args.mode;
  if (typeof mode !== 'string' || !VALID_MODES.has(mode)) {
    throw makeCodedError(`mode must be one of: ${Array.from(VALID_MODES).join(', ')}`, 'INVALID_ARGUMENT');
  }

  if (mode === 'regex') {
    if (typeof args.query !== 'string' || args.query.trim().length === 0) {
      throw makeCodedError('Invalid regex: pattern must be a non-empty string', 'INVALID_REGEX');
    }
    compileSafeRegex(args.query);
  } else {
    if (typeof args.query !== 'string' || args.query.trim().length === 0) {
      throw makeCodedError('query must be a non-empty string', 'INVALID_ARGUMENT');
    }
    if (args.query.includes('\0')) {
      throw makeCodedError('query must not contain NUL bytes', 'INVALID_ARGUMENT');
    }
    if (args.query.length > MAX_QUERY_CHARS) {
      throw makeCodedError(`query must be at most ${MAX_QUERY_CHARS} characters`, 'INVALID_ARGUMENT');
    }
  }

  if (args.expand !== undefined && typeof args.expand !== 'boolean') {
    throw makeCodedError('expand must be a boolean', 'INVALID_ARGUMENT');
  }
  const expand = args.expand === undefined ? true : args.expand;

  if (args.include_system !== undefined && typeof args.include_system !== 'boolean') {
    throw makeCodedError('include_system must be a boolean', 'INVALID_ARGUMENT');
  }
  const includeSystem = args.include_system === undefined ? false : args.include_system;

  const role = args.role === undefined ? 'all' : args.role;
  if (typeof role !== 'string' || !VALID_ROLES.has(role)) {
    throw makeCodedError(`role must be one of: ${Array.from(VALID_ROLES).join(', ')}`, 'INVALID_ARGUMENT');
  }

  const sort = args.sort === undefined ? 'hybrid' : args.sort;
  if (typeof sort !== 'string' || !VALID_SORTS.has(sort)) {
    throw makeCodedError(`sort must be one of: ${Array.from(VALID_SORTS).join(', ')}`, 'INVALID_ARGUMENT');
  }

  const limit = args.limit === undefined ? 8 : args.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
    throw makeCodedError('limit must be an integer between 1 and 20', 'INVALID_ARGUMENT');
  }

  if (isCrossSession) {
    if (args.after_step !== undefined || args.before_step !== undefined) {
      throw makeCodedError(
        'after_step and before_step are not supported when conversation_id is "*"',
        'INVALID_ARGUMENT',
      );
    }

    const maxSessions = args.max_sessions === undefined ? 6 : args.max_sessions;
    if (!Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 15) {
      throw makeCodedError('max_sessions must be an integer between 1 and 15', 'INVALID_ARGUMENT');
    }

    if (args.workspace !== undefined) {
      validateFilterString(args.workspace, 'workspace', MAX_FILTER_STRING_CHARS);
    }

    return searchAcrossSessions(
      args.query,
      {
        mode,
        expand,
        include_system: includeSystem,
        role,
        sort,
        limit,
        max_sessions: maxSessions,
        ...(args.workspace !== undefined ? { workspace: args.workspace } : {}),
      },
      opts,
    );
  }

  if (args.max_sessions !== undefined || args.workspace !== undefined) {
    throw makeCodedError(
      'max_sessions and workspace are only supported when conversation_id is "*"',
      'INVALID_ARGUMENT',
    );
  }

  if (args.after_step !== undefined && (!Number.isSafeInteger(args.after_step) || args.after_step < 0)) {
    throw makeCodedError('after_step must be a non-negative safe integer', 'INVALID_ARGUMENT');
  }
  if (args.before_step !== undefined && (!Number.isSafeInteger(args.before_step) || args.before_step < 0)) {
    throw makeCodedError('before_step must be a non-negative safe integer', 'INVALID_ARGUMENT');
  }
  if (
    args.after_step !== undefined &&
    args.before_step !== undefined &&
    args.after_step > args.before_step
  ) {
    throw makeCodedError('after_step must be <= before_step', 'INVALID_ARGUMENT');
  }

  return searchTranscript(
    conversationId,
    args.query,
    {
      mode,
      expand,
      include_system: includeSystem,
      role,
      after_step: args.after_step,
      before_step: args.before_step,
      sort,
      limit,
    },
    opts,
  );
}

function validateAndRunReadSteps(args, opts) {
  assertAllowedKeys(args, ALLOWED_KEYS.transcript_read_steps);
  const conversationId = validateConversationId(args.conversation_id);

  const hasRange = args.start_step !== undefined || args.end_step !== undefined;
  const hasAround = args.around_step !== undefined || args.window !== undefined;

  if (hasRange && hasAround) {
    throw makeCodedError(
      'start_step/end_step and around_step/window are mutually exclusive',
      'INVALID_ARGUMENT',
    );
  }
  if (!hasRange && !hasAround) {
    throw makeCodedError(
      'Must provide either start_step and end_step, or around_step',
      'INVALID_ARGUMENT',
    );
  }

  const maxChars = args.max_chars === undefined ? 3200 : args.max_chars;
  if (!Number.isInteger(maxChars) || maxChars < 200 || maxChars > 3800) {
    throw makeCodedError('max_chars must be an integer between 200 and 3800', 'INVALID_ARGUMENT');
  }

  if (hasRange) {
    if (!Number.isSafeInteger(args.start_step) || args.start_step < 0) {
      throw makeCodedError('start_step must be a non-negative safe integer', 'INVALID_ARGUMENT');
    }
    if (!Number.isSafeInteger(args.end_step) || args.end_step < 0) {
      throw makeCodedError('end_step must be a non-negative safe integer', 'INVALID_ARGUMENT');
    }
    if (args.start_step > args.end_step) {
      throw makeCodedError('start_step must be <= end_step', 'INVALID_ARGUMENT');
    }

    return readTranscriptSteps(
      conversationId,
      args.start_step,
      args.end_step,
      { max_chars: maxChars },
      opts,
    );
  }

  if (!Number.isSafeInteger(args.around_step) || args.around_step < 0) {
    throw makeCodedError('around_step must be a non-negative safe integer', 'INVALID_ARGUMENT');
  }

  const windowSize = args.window === undefined ? 2 : args.window;
  if (!Number.isSafeInteger(windowSize) || windowSize < 0 || windowSize > 10) {
    throw makeCodedError('window must be an integer between 0 and 10', 'INVALID_ARGUMENT');
  }
  if (!Number.isSafeInteger(args.around_step + windowSize)) {
    throw makeCodedError('around_step + window exceeds MAX_SAFE_INTEGER', 'INVALID_ARGUMENT');
  }

  return readTranscriptSteps(
    conversationId,
    null,
    null,
    { around_step: args.around_step, window: windowSize, max_chars: maxChars },
    opts,
  );
}

function validateAndRunTimeline(args, opts) {
  assertAllowedKeys(args, ALLOWED_KEYS.transcript_timeline);
  const conversationId = validateConversationId(args.conversation_id);

  const kind = args.kind === undefined ? 'all' : args.kind;
  if (typeof kind !== 'string' || !VALID_TIMELINE_KINDS.has(kind)) {
    throw makeCodedError(
      `kind must be one of: ${Array.from(VALID_TIMELINE_KINDS).join(', ')}`,
      'INVALID_ARGUMENT',
    );
  }

  const limit = args.limit === undefined ? 20 : args.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw makeCodedError('limit must be an integer between 1 and 50', 'INVALID_ARGUMENT');
  }

  if (args.include_system !== undefined && typeof args.include_system !== 'boolean') {
    throw makeCodedError('include_system must be a boolean', 'INVALID_ARGUMENT');
  }
  const includeSystem = args.include_system === undefined ? false : args.include_system;

  return getTranscriptTimeline(conversationId, { kind, limit, include_system: includeSystem }, opts);
}

function validateAndRunListSessions(args, opts) {
  assertAllowedKeys(args, ALLOWED_KEYS.transcript_list_sessions);

  const limit = args.limit === undefined ? 10 : args.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 30) {
    throw makeCodedError('limit must be an integer between 1 and 30', 'INVALID_ARGUMENT');
  }

  if (args.query !== undefined) {
    validateFilterString(args.query, 'query', MAX_FILTER_STRING_CHARS);
  }
  if (args.workspace !== undefined) {
    validateFilterString(args.workspace, 'workspace', MAX_FILTER_STRING_CHARS);
  }

  if (args.include_empty !== undefined && typeof args.include_empty !== 'boolean') {
    throw makeCodedError('include_empty must be a boolean', 'INVALID_ARGUMENT');
  }
  const includeEmpty = args.include_empty === undefined ? false : args.include_empty;

  if (args.include_subagents !== undefined && typeof args.include_subagents !== 'boolean') {
    throw makeCodedError('include_subagents must be a boolean', 'INVALID_ARGUMENT');
  }
  const includeSubagents = args.include_subagents === undefined ? false : args.include_subagents;

  return listRecentSessions(
    {
      limit,
      ...(args.query !== undefined ? { query: args.query } : {}),
      ...(args.workspace !== undefined ? { workspace: args.workspace } : {}),
      include_empty: includeEmpty,
      include_subagents: includeSubagents,
    },
    opts,
  );
}

/**
 * Validate arguments, execute one of the 4 read-only transcript tools, and
 * enforce the hard <= 4096 UTF-8 bytes response budget.
 */
export function executeToolCall(name, rawArgs, opts = {}) {
  try {
    if (typeof name !== 'string' || name.length === 0) {
      throw makeCodedError('Tool name must be a non-empty string', 'INVALID_ARGUMENT');
    }
    if (!isPlainObject(rawArgs)) {
      throw makeCodedError('Tool arguments must be a plain JSON object', 'INVALID_ARGUMENT');
    }

    let result;
    switch (name) {
      case 'transcript_search':
        result = validateAndRunSearch(rawArgs, opts);
        break;
      case 'transcript_read_steps':
        result = validateAndRunReadSteps(rawArgs, opts);
        break;
      case 'transcript_timeline':
        result = validateAndRunTimeline(rawArgs, opts);
        break;
      case 'transcript_list_sessions':
        result = validateAndRunListSessions(rawArgs, opts);
        break;
      default:
        throw makeCodedError(`Unknown tool: ${sanitizeEcho(name, 64)}`, 'UNKNOWN_TOOL');
    }

    const fitted = fitPayloadToByteLimit(result, MAX_RESPONSE_BYTES);
    return {
      isError: fitted.payload?.ok === false,
      content: [{ type: 'text', text: fitted.text }],
    };
  } catch (err) {
    return makeErrorResult(err);
  }
}

import { validateConversationId } from './paths.mjs';
import {
  getTranscriptTimeline,
  readTranscriptSteps,
  searchTranscript,
} from './store.mjs';

export const MAX_RESPONSE_BYTES = 4096;

const STATIC_ERROR_FALLBACK = '{"ok":false,"error":"Error response truncated to byte limit"}';
const STATIC_TRUNCATED_FALLBACK = '{"ok":true,"truncated":true}';

const VALID_ROLES = new Set(['all', 'user', 'assistant', 'error', 'tool', 'system']);
const VALID_SORTS = new Set(['hybrid', 'recent', 'relevance']);
const VALID_TIMELINE_KINDS = new Set(['user', 'files', 'all']);

export const TOOL_DEFINITIONS = [
  {
    name: 'transcript_search',
    description:
      'Search a single Antigravity conversation transcript locally (read-only) by keywords, code identifiers, error codes, file paths, or CJK phrases. Prefer this after /compact instead of reading raw transcript*.jsonl.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: {
          type: 'string',
          description: 'Target conversation identifier.',
        },
        query: {
          type: 'string',
          minLength: 1,
          description: 'Search query supporting English/code tokens and CJK terms.',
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
          description: 'Inclusive minimum step_index.',
        },
        before_step: {
          type: 'integer',
          minimum: 0,
          description: 'Inclusive maximum step_index.',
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
      'Read an inclusive range of steps from a single conversation transcript locally (read-only) within a bounded <=4KB response budget, with next_step pagination.',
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
          description: 'Inclusive starting step_index.',
        },
        end_step: {
          type: 'integer',
          minimum: 0,
          description: 'Inclusive ending step_index.',
        },
        max_chars: {
          type: 'integer',
          minimum: 200,
          maximum: 3800,
          default: 3200,
          description: 'Maximum total step content characters (200..3800).',
        },
      },
      required: ['conversation_id', 'start_step', 'end_step'],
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
];

const ALLOWED_KEYS = {
  transcript_search: new Set([
    'conversation_id',
    'query',
    'role',
    'after_step',
    'before_step',
    'sort',
    'limit',
  ]),
  transcript_read_steps: new Set([
    'conversation_id',
    'start_step',
    'end_step',
    'max_chars',
  ]),
  transcript_timeline: new Set([
    'conversation_id',
    'kind',
    'limit',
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
      throw new Error(`Unexpected argument: ${sanitizeEcho(key, 64)}`);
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
  return { listKey: null, textKey: null };
}

function shrinkItemsTextToMaxLen(list, textKey, listKey, maxLen) {
  for (const item of list) {
    if (typeof item?.[textKey] === 'string' && item[textKey].length > maxLen) {
      item[textKey] = clipChars(item[textKey], maxLen);
      if (listKey === 'steps') {
        item.truncated = true;
      }
    }
  }
}

function capFilesArrays(list, maxFiles = 5, maxPathChars = 96) {
  for (const item of list) {
    if (Array.isArray(item?.files) && item.files.length > 0) {
      item.files = item.files.slice(0, maxFiles).map((f) => clipChars(String(f), maxPathChars));
    }
  }
}

/**
 * Fit a tool response payload within a strict UTF-8 byte limit without ever
 * producing invalid truncated JSON.
 */
export function fitPayloadToByteLimit(payload, maxBytes = MAX_RESPONSE_BYTES) {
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
    text = JSON.stringify(obj);
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
      return { text, payload: obj, trimmed: true };
    }
    const fallback = {
      ok: Boolean(obj.ok),
      found: Boolean(obj.found),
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

  let maxTextLen = list.reduce(
    (max, item) => Math.max(max, typeof item?.[textKey] === 'string' ? item[textKey].length : 0),
    0
  );

  // Phase 1: Gently shrink text fields down to 120 chars before touching files.
  while (Buffer.byteLength(JSON.stringify(obj), 'utf8') > maxBytes && maxTextLen > 120) {
    maxTextLen = Math.max(120, Math.floor(maxTextLen * 0.65));
    shrinkItemsTextToMaxLen(list, textKey, listKey, maxTextLen);
  }

  // Phase 2: Cap large files arrays (max 5 paths) before shrinking text below 120 chars.
  if (Buffer.byteLength(JSON.stringify(obj), 'utf8') > maxBytes) {
    capFilesArrays(list, 5, 96);
  }

  // Phase 3: Shrink text fields further from 120 down to 48 chars if still over limit.
  while (Buffer.byteLength(JSON.stringify(obj), 'utf8') > maxBytes && maxTextLen > 48) {
    maxTextLen = Math.max(48, Math.floor(maxTextLen * 0.65));
    shrinkItemsTextToMaxLen(list, textKey, listKey, maxTextLen);
  }

  // Phase 4: Clear files arrays if still over limit.
  if (Buffer.byteLength(JSON.stringify(obj), 'utf8') > maxBytes) {
    for (const item of list) {
      if (Array.isArray(item?.files) && item.files.length > 0) {
        item.files = [];
      }
    }
  }

  // Phase 5: Binary-search the longest prefix of items that fits (O(log N)).
  if (Buffer.byteLength(JSON.stringify(obj), 'utf8') > maxBytes && list.length > 1) {
    let lo = 1;
    let hi = list.length;
    let best = 1;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      applySlicedList(mid);
      if (Buffer.byteLength(JSON.stringify(obj), 'utf8') <= maxBytes) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    applySlicedList(best);
  }

  // Phase 6: If a single item still exceeds maxBytes (e.g. multi-byte CJK or escaped JSON), binary-search its text.
  if (Buffer.byteLength(JSON.stringify(obj), 'utf8') > maxBytes && obj[listKey].length === 1) {
    const item = obj[listKey][0];
    if (Array.isArray(item.files) && item.files.length > 0) {
      item.files = [];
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
    const fullItemText = typeof item[textKey] === 'string' ? item[textKey] : '';
    if (listKey === 'steps') {
      item.truncated = true;
    }
    const fittedJson = fitStringFieldByJsonBytes(fullItemText, maxBytes, (candidate) => {
      item[textKey] = candidate;
      return JSON.stringify(obj);
    });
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
    found: Boolean(obj.found),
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

function validateAndRunSearch(args, opts) {
  assertAllowedKeys(args, ALLOWED_KEYS.transcript_search);
  const conversationId = validateConversationId(args.conversation_id);

  if (typeof args.query !== 'string' || args.query.trim().length === 0) {
    throw new Error('query must be a non-empty string');
  }
  if (args.query.includes('\0')) {
    throw new Error('query must not contain NUL bytes');
  }
  if (args.query.length > 2000) {
    throw new Error('query must be at most 2000 characters');
  }

  const role = args.role === undefined ? 'all' : args.role;
  if (typeof role !== 'string' || !VALID_ROLES.has(role)) {
    throw new Error(`role must be one of: ${Array.from(VALID_ROLES).join(', ')}`);
  }

  const sort = args.sort === undefined ? 'hybrid' : args.sort;
  if (typeof sort !== 'string' || !VALID_SORTS.has(sort)) {
    throw new Error(`sort must be one of: ${Array.from(VALID_SORTS).join(', ')}`);
  }

  if (args.after_step !== undefined && (!Number.isInteger(args.after_step) || args.after_step < 0)) {
    throw new Error('after_step must be a non-negative integer');
  }
  if (args.before_step !== undefined && (!Number.isInteger(args.before_step) || args.before_step < 0)) {
    throw new Error('before_step must be a non-negative integer');
  }
  if (
    args.after_step !== undefined &&
    args.before_step !== undefined &&
    args.after_step > args.before_step
  ) {
    throw new Error('after_step must be <= before_step');
  }

  const limit = args.limit === undefined ? 8 : args.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
    throw new Error('limit must be an integer between 1 and 20');
  }

  return searchTranscript(
    conversationId,
    args.query,
    {
      role,
      after_step: args.after_step,
      before_step: args.before_step,
      sort,
      limit,
    },
    opts
  );
}

function validateAndRunReadSteps(args, opts) {
  assertAllowedKeys(args, ALLOWED_KEYS.transcript_read_steps);
  const conversationId = validateConversationId(args.conversation_id);

  if (!Number.isInteger(args.start_step) || args.start_step < 0) {
    throw new Error('start_step must be a non-negative integer');
  }
  if (!Number.isInteger(args.end_step) || args.end_step < 0) {
    throw new Error('end_step must be a non-negative integer');
  }
  if (args.start_step > args.end_step) {
    throw new Error('start_step must be <= end_step');
  }

  const maxChars = args.max_chars === undefined ? 3200 : args.max_chars;
  if (!Number.isInteger(maxChars) || maxChars < 200 || maxChars > 3800) {
    throw new Error('max_chars must be an integer between 200 and 3800');
  }

  return readTranscriptSteps(
    conversationId,
    args.start_step,
    args.end_step,
    { max_chars: maxChars },
    opts
  );
}

function validateAndRunTimeline(args, opts) {
  assertAllowedKeys(args, ALLOWED_KEYS.transcript_timeline);
  const conversationId = validateConversationId(args.conversation_id);

  const kind = args.kind === undefined ? 'all' : args.kind;
  if (typeof kind !== 'string' || !VALID_TIMELINE_KINDS.has(kind)) {
    throw new Error(`kind must be one of: ${Array.from(VALID_TIMELINE_KINDS).join(', ')}`);
  }

  const limit = args.limit === undefined ? 20 : args.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new Error('limit must be an integer between 1 and 50');
  }

  return getTranscriptTimeline(conversationId, { kind, limit }, opts);
}

/**
 * Validate arguments, execute one of the 3 read-only transcript tools, and
 * enforce the hard <= 4096 UTF-8 bytes response budget.
 */
export function executeToolCall(name, rawArgs, opts = {}) {
  try {
    if (typeof name !== 'string' || name.length === 0) {
      throw new Error('Tool name must be a non-empty string');
    }
    if (!isPlainObject(rawArgs)) {
      throw new Error('Tool arguments must be a plain JSON object');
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
      default:
        throw new Error(`Unknown tool: ${sanitizeEcho(name, 64)}`);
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

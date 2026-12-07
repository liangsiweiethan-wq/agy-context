import { homedir, tmpdir } from 'node:os';
import { fitPayloadToByteLimit } from '../core/budget.mjs';
import { MAX_RESPONSE_BYTES, VALID_MODES, VALID_ROLES, VALID_SORTS, VALID_SOURCES, VALID_TIMELINE_KINDS, isPlainObject, makeCodedError } from '../core/config.mjs';
import { validateConversationId } from '../core/paths.mjs';
import { listSessions } from '../index/catalog.mjs';
import { searchTranscripts } from '../search/fts.mjs';
import { getTranscriptTimeline, readTranscriptSteps } from '../search/read.mjs';
import { compileSafeRegex } from '../search/regex-guard.mjs';
import { resolveSemanticConfig } from '../semantic/provider.mjs';

const MAX_QUERY_CHARS = 2000;
const MAX_FILTER_CHARS = 256;
const READONLY = Object.freeze({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
const SOURCE_PROP = { type: 'string', enum: ['all', 'desktop', 'cli'], default: 'all', description: 'Brain root source filter.' };
const ROLE_PROP = { type: 'string', enum: ['all', 'user', 'assistant', 'error', 'tool', 'system'], default: 'all', description: 'Filter by speaker/step role.' };

export const TOOL_DEFINITIONS = [
  {
    name: 'ctx_sessions',
    description: 'List Desktop and CLI Antigravity sessions (read-only) sorted by recency, with cleaned first_prompt previews, step counts, and workspace hints.',
    inputSchema: {
      type: 'object',
      properties: {
        source: SOURCE_PROP,
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 15, description: 'Max sessions to return (1..50).' },
        query: { type: 'string', description: 'Case-insensitive substring matching conversation_id, first_prompt, or workspaces.' },
        workspace: { type: 'string', description: 'Case-insensitive substring matching session workspaces.' },
        since: { type: 'string', description: 'Optional lower bound ISO-8601 timestamp, epoch ms, or relative duration (e.g. "7d", "24h", "30m").' },
        exclude_conversation_id: { type: 'string', description: 'Optional conversation_id to exclude (e.g. current session).' },
        include_empty: { type: 'boolean', default: false, description: 'Include empty sessions with zero steps and no prompt.' },
        include_subagents: { type: 'boolean', default: false, description: 'Include promptless subagent/swarm sessions.' },
      },
      required: [],
      additionalProperties: false,
    },
    annotations: READONLY,
  },
  {
    name: 'ctx_search',
    description: 'Search one session, batched conversation_ids, or recent sessions ("*") using FTS5 (CJK<->EN synonyms), ReDoS-safe regex, optional local semantic vectors, or hybrid RRF. Prefer this over reading raw transcript*.jsonl.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: { type: 'string', description: 'Target conversation_id, or "*" for recent cross-session search.' },
        conversation_ids: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 15, description: 'Batch 1..15 conversation IDs (mutually exclusive with conversation_id).' },
        query: { type: 'string', minLength: 1, description: 'Search query (FTS5/semantic text, or regex when mode="regex").' },
        mode: { type: 'string', enum: ['fts', 'regex', 'semantic', 'hybrid'], description: 'Search strategy (defaults to "hybrid" when local embeddings are configured, else "fts").' },
        expand: { type: 'boolean', default: true, description: 'Enable CJK<->EN synonym expansion and relaxation (FTS).' },
        include_system: { type: 'boolean', default: false, description: 'Include system, checkpoint, and rehydrate noise steps.' },
        role: ROLE_PROP,
        after_step: { type: 'integer', minimum: 0, description: 'Inclusive minimum step_index (single conversation only).' },
        before_step: { type: 'integer', minimum: 0, description: 'Inclusive maximum step_index (single conversation only).' },
        sort: { type: 'string', enum: ['hybrid', 'recent', 'relevance'], default: 'hybrid', description: 'Result ordering.' },
        limit: { type: 'integer', minimum: 1, maximum: 20, default: 8, description: 'Maximum hits (1..20).' },
        max_sessions: { type: 'integer', minimum: 1, maximum: 15, default: 6, description: 'Max recent sessions when conversation_id="*".' },
        workspace: { type: 'string', description: 'Workspace substring filter when conversation_id="*".' },
        source: SOURCE_PROP,
        exclude_conversation_id: { type: 'string', description: 'Conversation ID to exclude when conversation_id="*".' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: READONLY,
  },
  {
    name: 'ctx_read',
    description: 'Read conversation steps within <=4096B using ONE selection mode: start_step+end_step, around_step+window, steps[], or batch ranges[].',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: { type: 'string', description: 'Target conversation identifier.' },
        start_step: { type: 'integer', minimum: 0, description: 'Inclusive start step_index (pairs with end_step).' },
        end_step: { type: 'integer', minimum: 0, description: 'Inclusive end step_index (pairs with start_step).' },
        around_step: { type: 'integer', minimum: 0, description: 'Focal step_index for window read.' },
        window: { type: 'integer', minimum: 0, maximum: 10, default: 2, description: 'Context steps around around_step (0..10).' },
        steps: { type: 'array', items: { type: 'integer', minimum: 0 }, minItems: 1, maxItems: 20, description: '1..20 specific step_index values.' },
        ranges: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: { type: 'object', properties: { start_step: { type: 'integer', minimum: 0 }, end_step: { type: 'integer', minimum: 0 } }, required: ['start_step', 'end_step'], additionalProperties: false },
          description: 'Batch 1..10 {start_step, end_step} ranges in one call.',
        },
        role: ROLE_PROP,
        include_system: { type: 'boolean', description: 'Include system/noise steps (defaults false when role="all").' },
        clean_user: { type: 'boolean', default: true, description: 'Strip outer XML boilerplate from user turns.' },
        max_chars: { type: 'integer', minimum: 200, maximum: 3800, default: 3200, description: 'Total content character cap (200..3800).' },
        source: SOURCE_PROP,
      },
      required: ['conversation_id'],
      additionalProperties: false,
    },
    annotations: READONLY,
  },
  {
    name: 'ctx_timeline',
    description: 'List recent timeline entries (all, user, files, or compaction checkpoints) for a conversation within <=4096B.',
    inputSchema: {
      type: 'object',
      properties: {
        conversation_id: { type: 'string', description: 'Target conversation identifier.' },
        kind: { type: 'string', enum: ['all', 'user', 'files', 'checkpoints'], default: 'all', description: 'Timeline entry filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: 'Maximum entries (1..50).' },
        after_step: { type: 'integer', minimum: 0, description: 'Inclusive minimum step_index (single conversation only).' },
        before_step: { type: 'integer', minimum: 0, description: 'Inclusive maximum step_index (single conversation only).' },
        include_system: { type: 'boolean', default: false, description: 'Include system and noise steps.' },
        source: SOURCE_PROP,
      },
      required: ['conversation_id'],
      additionalProperties: false,
    },
    annotations: READONLY,
  },
];

const ALLOWED_KEYS = Object.fromEntries(TOOL_DEFINITIONS.map(t => [t.name, new Set(Object.keys(t.inputSchema.properties))]));

/** Build runtime tool definitions, setting `openWorldHint: true` on `ctx_search` when remote HTTPS embeddings are enabled. */
export function buildToolDefinitions(opts = {}) {
  let searchOpenWorld = false;
  try {
    const semCfg = resolveSemanticConfig(opts);
    searchOpenWorld = Boolean(semCfg?.enabled && semCfg.allow_remote && !semCfg.is_loopback);
  } catch { /* default closed on invalid/unconfigured endpoint */ }
  return TOOL_DEFINITIONS.map(t => (t.name === 'ctx_search' ? { ...t, annotations: { ...READONLY, openWorldHint: searchOpenWorld } } : t));
}

export function sanitizeIdentifierEcho(raw, allowedPrefixChars = false) {
  if (typeof raw !== 'string') return '[redacted]';
  if (!raw || raw.includes('..') || /[\s\\~:'"`\u0000-\u001f\u007f]/.test(raw)) return '[redacted]';
  if (/^[a-z][a-z0-9_.-]{0,63}$/.test(raw)) return raw;
  if (allowedPrefixChars === true && /^[a-z]+\/[a-z][a-z0-9_.-]{0,40}$/.test(raw)) return raw;
  if (allowedPrefixChars instanceof RegExp && allowedPrefixChars.test(raw)) return raw;
  return '[redacted]';
}
const withSource = (args, opts) => (args.source !== undefined ? { ...opts, source: assertEnum(args.source, 'source', VALID_SOURCES, 'all') } : opts);

function assertAllowedKeys(args, allowed) {
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) throw makeCodedError(`Unexpected argument: ${sanitizeIdentifierEcho(key)}`, 'INVALID_ARGUMENT');
  }
}

function assertString(val, name, maxChars = MAX_FILTER_CHARS) {
  if (typeof val !== 'string') throw makeCodedError(`${name} must be a string`, 'INVALID_ARGUMENT');
  if (val.includes('\0')) throw makeCodedError(`${name} must not contain NUL bytes`, 'INVALID_ARGUMENT');
  if (val.length > maxChars) throw makeCodedError(`${name} must be at most ${maxChars} characters`, 'INVALID_ARGUMENT');
  return val;
}

function assertBool(val, name, def) {
  if (val === undefined) return def;
  if (typeof val !== 'boolean') throw makeCodedError(`${name} must be a boolean`, 'INVALID_ARGUMENT');
  return val;
}

function assertIntRange(val, name, min, max, def) {
  const num = val === undefined ? def : val;
  if (!Number.isSafeInteger(num) || num < min || num > max) throw makeCodedError(`${name} must be an integer between ${min} and ${max}`, 'INVALID_ARGUMENT');
  return num;
}

function assertEnum(val, name, allowedSet, def) {
  const str = val === undefined ? def : val;
  if (typeof str !== 'string' || !allowedSet.has(str)) throw makeCodedError(`${name} must be one of: ${Array.from(allowedSet).join(', ')}`, 'INVALID_ARGUMENT');
  return str;
}

function assertNonNegInt(val, name) {
  if (!Number.isSafeInteger(val) || val < 0) throw makeCodedError(`${name} must be a non-negative safe integer`, 'INVALID_ARGUMENT');
  return val;
}

function assertStepBounds(afterStep, beforeStep) {
  if (afterStep !== undefined) assertNonNegInt(afterStep, 'after_step');
  if (beforeStep !== undefined) assertNonNegInt(beforeStep, 'before_step');
  if (afterStep !== undefined && beforeStep !== undefined && afterStep > beforeStep) throw makeCodedError('after_step must be <= before_step', 'INVALID_ARGUMENT');
}

function validateAndRunSessions(args, opts) {
  assertAllowedKeys(args, ALLOWED_KEYS.ctx_sessions);
  return listSessions({
    source: assertEnum(args.source, 'source', VALID_SOURCES, 'all'),
    limit: assertIntRange(args.limit, 'limit', 1, 50, 15),
    ...(args.query !== undefined ? { query: assertString(args.query, 'query') } : {}),
    ...(args.workspace !== undefined ? { workspace: assertString(args.workspace, 'workspace') } : {}),
    ...(args.since !== undefined ? { since: assertString(args.since, 'since', 64) } : {}),
    ...(args.exclude_conversation_id !== undefined ? { exclude_conversation_id: validateConversationId(args.exclude_conversation_id) } : {}),
    include_empty: assertBool(args.include_empty, 'include_empty', false),
    include_subagents: assertBool(args.include_subagents, 'include_subagents', false),
  }, opts);
}

function validateSearchTarget(args) {
  const hasSingle = args.conversation_id !== undefined;
  const hasList = args.conversation_ids !== undefined;
  if (hasSingle === hasList) throw makeCodedError('Provide exactly one of conversation_id or conversation_ids', 'INVALID_ARGUMENT');
  const source = assertEnum(args.source, 'source', VALID_SOURCES, 'all');

  if (hasSingle && args.conversation_id === '*') {
    if (args.after_step !== undefined || args.before_step !== undefined) throw makeCodedError('after_step and before_step are not supported with conversation_id="*"', 'INVALID_ARGUMENT');
    return {
      conversation_id: '*',
      source,
      max_sessions: assertIntRange(args.max_sessions, 'max_sessions', 1, 15, 6),
      ...(args.workspace !== undefined ? { workspace: assertString(args.workspace, 'workspace') } : {}),
      ...(args.exclude_conversation_id !== undefined ? { exclude_conversation_id: validateConversationId(args.exclude_conversation_id) } : {}),
    };
  }
  if (args.max_sessions !== undefined || args.workspace !== undefined || args.exclude_conversation_id !== undefined) throw makeCodedError('max_sessions, workspace, and exclude_conversation_id require conversation_id="*"', 'INVALID_ARGUMENT');
  if (hasSingle) {
    assertStepBounds(args.after_step, args.before_step);
    return { conversation_id: validateConversationId(args.conversation_id), ...(args.after_step !== undefined ? { after_step: args.after_step } : {}), ...(args.before_step !== undefined ? { before_step: args.before_step } : {}) };
  }
  if (args.after_step !== undefined || args.before_step !== undefined) throw makeCodedError('after_step and before_step are only supported for a single conversation_id', 'INVALID_ARGUMENT');
  if (!Array.isArray(args.conversation_ids) || args.conversation_ids.length < 1 || args.conversation_ids.length > 15) throw makeCodedError('conversation_ids must be an array of 1 to 15 conversation IDs', 'INVALID_ARGUMENT');
  return { conversation_ids: args.conversation_ids.map(id => validateConversationId(id)) };
}

async function validateAndRunSearch(args, opts) {
  assertAllowedKeys(args, ALLOWED_KEYS.ctx_search);
  const targetParams = validateSearchTarget(args);
  const hasMode = args.mode !== undefined;
  const mode = hasMode ? assertEnum(args.mode, 'mode', VALID_MODES, 'fts') : undefined;
  if (typeof args.query !== 'string' || args.query.trim().length === 0) throw makeCodedError(mode === 'regex' ? 'Invalid regex: pattern must be a non-empty string' : 'query must be a non-empty string', mode === 'regex' ? 'INVALID_REGEX' : 'INVALID_ARGUMENT');
  if (mode === 'regex') compileSafeRegex(args.query);
  else assertString(args.query, 'query', MAX_QUERY_CHARS);

  return searchTranscripts({
    ...targetParams,
    query: args.query,
    ...(hasMode ? { mode } : {}),
    expand: assertBool(args.expand, 'expand', true),
    include_system: assertBool(args.include_system, 'include_system', false),
    role: assertEnum(args.role, 'role', VALID_ROLES, 'all'),
    sort: assertEnum(args.sort, 'sort', VALID_SORTS, 'hybrid'),
    limit: assertIntRange(args.limit, 'limit', 1, 20, 8),
    ...(opts.deadline_ms !== undefined ? { deadline_ms: opts.deadline_ms } : {}),
  }, withSource(args, opts));
}

function validateAndRunRead(args, opts) {
  assertAllowedKeys(args, ALLOWED_KEYS.ctx_read);
  const conversationId = validateConversationId(args.conversation_id);
  const hasRange = args.start_step !== undefined || args.end_step !== undefined;
  const hasAround = args.around_step !== undefined || args.window !== undefined;
  const hasSteps = args.steps !== undefined;
  const hasRanges = args.ranges !== undefined;
  if ([hasRange, hasAround, hasSteps, hasRanges].filter(Boolean).length !== 1) throw makeCodedError('Provide strictly one selection mode: start_step+end_step, around_step+window, steps, or ranges', 'INVALID_ARGUMENT');
  const callOpts = withSource(args, opts);
  const base = {
    conversation_id: conversationId,
    role: assertEnum(args.role, 'role', VALID_ROLES, 'all'),
    ...(args.include_system !== undefined ? { include_system: assertBool(args.include_system, 'include_system', false) } : {}),
    clean_user: assertBool(args.clean_user, 'clean_user', true),
    max_chars: assertIntRange(args.max_chars, 'max_chars', 200, 3800, 3200),
  };
  if (hasRange) {
    const startStep = assertNonNegInt(args.start_step, 'start_step');
    const endStep = assertNonNegInt(args.end_step, 'end_step');
    if (startStep > endStep) throw makeCodedError('start_step must be <= end_step', 'INVALID_ARGUMENT');
    return readTranscriptSteps({ ...base, start_step: startStep, end_step: endStep }, callOpts);
  }
  if (hasAround) {
    const aroundStep = assertNonNegInt(args.around_step, 'around_step');
    const window = assertIntRange(args.window, 'window', 0, 10, 2);
    if (!Number.isSafeInteger(aroundStep + window)) throw makeCodedError('around_step + window exceeds MAX_SAFE_INTEGER', 'INVALID_ARGUMENT');
    return readTranscriptSteps({ ...base, around_step: aroundStep, window }, callOpts);
  }
  if (hasSteps) {
    if (!Array.isArray(args.steps) || args.steps.length < 1 || args.steps.length > 20 || args.steps.some(s => !Number.isSafeInteger(s) || s < 0)) {
      throw makeCodedError('steps must be an array of 1 to 20 non-negative safe integers', 'INVALID_ARGUMENT');
    }
    return readTranscriptSteps({ ...base, steps: args.steps }, callOpts);
  }
  if (!Array.isArray(args.ranges) || args.ranges.length < 1 || args.ranges.length > 10) {
    throw makeCodedError('ranges must be an array of 1 to 10 {start_step, end_step} objects', 'INVALID_ARGUMENT');
  }
  for (const r of args.ranges) {
    if (!isPlainObject(r)) throw makeCodedError('Each range entry must be an object', 'INVALID_ARGUMENT');
    assertAllowedKeys(r, new Set(['start_step', 'end_step']));
    const s = assertNonNegInt(r.start_step, 'ranges[].start_step');
    const e = assertNonNegInt(r.end_step, 'ranges[].end_step');
    if (s > e) throw makeCodedError('Each range requires start_step <= end_step', 'INVALID_ARGUMENT');
  }
  return readTranscriptSteps({ ...base, ranges: args.ranges }, callOpts);
}

function validateAndRunTimeline(args, opts) {
  assertAllowedKeys(args, ALLOWED_KEYS.ctx_timeline);
  const conversationId = validateConversationId(args.conversation_id);
  assertStepBounds(args.after_step, args.before_step);
  const callOpts = withSource(args, opts);
  return getTranscriptTimeline({
    conversation_id: conversationId,
    kind: assertEnum(args.kind, 'kind', VALID_TIMELINE_KINDS, 'all'),
    limit: assertIntRange(args.limit, 'limit', 1, 50, 20),
    include_system: assertBool(args.include_system, 'include_system', false),
    ...(args.after_step !== undefined ? { after_step: args.after_step } : {}),
    ...(args.before_step !== undefined ? { before_step: args.before_step } : {}),
  }, callOpts);
}

function sanitizeUrlToken(raw) {
  try {
    const u = new URL(raw);
    if (!u.username && !u.password && !u.search && !u.hash) return raw;
    return `${u.protocol}//${u.host}${u.pathname}${u.search ? '?[redacted]' : ''}`;
  } catch { return '[url]'; }
}

function sanitizeUrlMatch(raw, urls) {
  let core = raw, tail = '';
  for (;;) {
    if (/[.,;:]$/.test(core)) { tail = core.slice(-1) + tail; core = core.slice(0, -1); continue; }
    if (core.endsWith(')') && (core.match(/\)/g)?.length ?? 0) > (core.match(/\(/g)?.length ?? 0)) { tail = ')' + tail; core = core.slice(0, -1); continue; }
    if (core.endsWith(']') && (core.match(/\]/g)?.length ?? 0) > (core.match(/\[/g)?.length ?? 0)) { tail = ']' + tail; core = core.slice(0, -1); continue; }
    break;
  }
  return `\u0000U${urls.push(sanitizeUrlToken(core)) - 1}\u0000${tail}`;
}

export function sanitizeErrorMessage(msg) {
  let text = String(msg ?? 'Unknown error').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim();
  const urls = [];
  text = text.replace(/\bhttps?:\/\/[^\s'"`<>]+/gi, m => sanitizeUrlMatch(m, urls));
  text = text.replace(/\bfile:\/\/(?:localhost)?(?:\/(?=[A-Za-z]:)|(?=[/~]))/gi, '');
  const tokC = `[^\\s\\u0000\\\\/'"\`:;,()<>|\\[\\]]`;
  const tok = `${tokC}+`;
  const seg = `${tokC}(?:[^\\r\\n\\u0000\\\\/'"\`:;,()<>|\\[\\]]*${tokC})?`;
  const bnd = `(?=$|\\s|['"\`;:,()\\[\\]<>|])`;
  const extStop = `(?:(?:https?:|SQLITE_[A-Z0-9_]+)\\S*|(?:please|retry|because|since|rejected|blocked|denied)${bnd}|->)`;
  const proseStrong = `(?:${extStop}|(?:see|visit|check|verify|when|while|if|then|failed|fail|fails|error|not|no|is|are|was|were|be|been|being|has|have|had|can|cannot|could|must|should|would|may|might|does|did|do|but|inside|outside|missing|found|exists|exist|opened|open|closed|close|timed|exceeded|locked|unlocked|corrupt|corrupted|invalid|unknown|unexpected|required|absent)${bnd})`;
  const extBnd = `(?=$|[\\r\\n\\s'"\`;:,()\\[\\]<>|])`;
  const extTail = `(?:${tokC}+\\.[A-Za-z0-9]{1,8}${extBnd}|(?:${tok}(?:[ \\t]+(?!${extStop})${tok}){0,10}[ \\t]+${tokC}+\\.[A-Za-z0-9]{1,8}${extBnd}))`;
  const rawTail = `${tok}(?:(?:[ \\t]+(?!${proseStrong})${tok}){1,7}(?=$|[\\r\\n'"\`;:,()\\[\\]<>|]|[ \\t]+(?:${proseStrong}|\\u0000|\\[)))?`;
  const trail = `(?:${extTail}|${rawTail})?`;
  const osRoots = 'Users|home|Volumes|private|var|tmp|etc|opt|usr|srv|mnt|Library|System|Applications|root';
  text = text.replace(/(['"`])(?:[A-Za-z]:(?:\\+|\/+)|\\\\(?:[?.]|[A-Za-z0-9_.-]+)|\/\/[A-Za-z0-9_.-]+(?:\/|$)|~(?:[A-Za-z_][A-Za-z0-9_.-]*(?:\\+|\/+)?|(?:\\+|\/+))?|(?:\.\.?(?:\\+|\/+))+(?:\.\.)?|\/(?![/*]))(?:(?!\1)[^\r\n])*\1/g, (_, q) => `${q}[path]${q}`);
  const bases = [homedir(), tmpdir(), process.cwd()].map(d => (d ? d.replace(/[\\/]+$/, '') : '')).filter(d => d.length > 1 && !/^[A-Za-z]:$/.test(d)).sort((a, b) => b.length - a.length);
  for (const norm of bases) {
    for (const v of new Set([norm, norm.replace(/\\/g, '/')])) {
      const esc = v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      text = text.replace(new RegExp(`(?<![A-Za-z0-9_~\\]])${esc}(?:(?:[\\\\/]+${seg})*[\\\\/]+${trail}|(?=$|[\\s'"\`:;,()<>|\\]]))`, process.platform === 'win32' ? 'gi' : 'g'), '[path]');
    }
  }
  text = text.replace(new RegExp(`(?<![A-Za-z0-9_\\-\\]])(?:[A-Za-z]:(?:\\\\+|\\/+)|\\\\\\\\(?:[?.](?:\\\\+|\\/+)(?:UNC(?:\\\\+|\\/+)|[A-Za-z]:(?:\\\\+|\\/+))?|[A-Za-z0-9_.-]+(?:\\\\+|\\/+))|\\/\\/[A-Za-z0-9_.-]+(?:\\\\+|\\/+))(?:${seg}(?:\\\\+|\\/+))*${trail}`, 'g'), '[path]');
  text = text.replace(new RegExp(`(?<![A-Za-z0-9_~.\\/\\-\\]])\\/(?:${osRoots})(?:\\/${seg})*\\/${trail}`, 'g'), '[path]');
  text = text.replace(new RegExp(`(?<![A-Za-z0-9_~.\\/\\-\\]])~(?:[A-Za-z_][A-Za-z0-9_.-]*(?:(?:[\\\\/]+${seg})*[\\\\/]+${trail})?|(?:[\\\\/]+${seg})*[\\\\/]+${trail})`, 'g'), '[path]');
  text = text.replace(new RegExp(`(?<![A-Za-z0-9_~.\\\\/\\-\\]])(?:${tok}[\\\\/])*(?:\\.\\.?(?:\\\\+|\\/+))+(?:${seg}(?:\\\\+|\\/+))*(?:${trail}|\\.\\.)?`, 'g'), '[path]');
  text = text.replace(new RegExp(`(?<![A-Za-z0-9_~.\\/\\-\\]])\\/(?![/*])(?:(?:${tok}\\/)+${trail}|${tok})`, 'g'), '[path]');
  text = text.replace(/\u0000U(\d+)\u0000/g, (_, i) => urls[Number(i)]);
  return text || 'Unknown error';
}

function makeErrorResult(err) {
  const rawMessage = sanitizeErrorMessage(err instanceof Error ? err.message : String(err));
  const rawCode = err && typeof err === 'object' && typeof err.code === 'string' ? err.code : undefined;
  const code = rawCode === undefined ? undefined : (/^[A-Za-z0-9_.-]{1,64}$/.test(rawCode) && !rawCode.includes('..') ? rawCode : '[redacted]');
  const fitted = fitPayloadToByteLimit({ ok: false, error: rawMessage, ...(code ? { code } : {}) }, MAX_RESPONSE_BYTES);
  return { isError: true, content: [{ type: 'text', text: fitted.text }] };
}

export async function executeToolCall(name, rawArgs, opts = {}) {
  try {
    if (typeof name !== 'string' || name.length === 0) throw makeCodedError('Tool name must be a non-empty string', 'INVALID_ARGUMENT');
    if (!isPlainObject(rawArgs)) throw makeCodedError('Tool arguments must be a plain JSON object', 'INVALID_ARGUMENT');

    let result;
    switch (name) {
      case 'ctx_sessions': result = validateAndRunSessions(rawArgs, opts); break;
      case 'ctx_search': result = await validateAndRunSearch(rawArgs, opts); break;
      case 'ctx_read': result = validateAndRunRead(rawArgs, opts); break;
      case 'ctx_timeline': result = validateAndRunTimeline(rawArgs, opts); break;
      default: throw makeCodedError(`Unknown tool: ${sanitizeIdentifierEcho(name)}`, 'UNKNOWN_TOOL');
    }
    const fitted = fitPayloadToByteLimit(result, MAX_RESPONSE_BYTES);
    return { isError: fitted.payload?.ok === false, content: [{ type: 'text', text: fitted.text }] };
  } catch (err) {
    return makeErrorResult(err);
  }
}

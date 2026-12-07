import fs from 'node:fs';
import path from 'node:path';
import { cleanUserPromptText, extractWorkspacesFromRecords, isBareHomeDir } from '../core/clean.mjs';
import { openTranscriptFileSafe, resolveBrainRoots, resolveLocalReanchorPath, validateConversationId } from '../core/paths.mjs';
import { lookupForkParentFromCatalog } from '../index/catalog.mjs';
import { closeDbQuietly, openIndexDbReadOnly } from '../index/db.mjs';
import { COMPACTION_NEW_SESSION_THRESHOLD } from './notify.mjs';
import { LEGACY_MARKER_PREFIX, MARKER_PREFIX, scanTranscript, streamJsonlFdLines } from './state.mjs';

export { LEGACY_MARKER_PREFIX, MARKER_PREFIX, scanTranscript };
export const MAX_INJECT_BYTES = 12_000;
export const FRESH_CHECKPOINT_MAX_GAP = 8;
export const POST_COMPACT_REANCHOR_HEADING = '## 5. Post-Compact State Anchor';
export const DEFAULT_REANCHOR_NOTE =
  'Compaction folded earlier history only; active workspace rules, user constraints, and pending deliverables remain in effect. Continue seamlessly without repeating the summary.';

const MAX_DISPLAY_PATH_CHARS = 260;
const WRITE_TOOLS = new Set(['edit_file', 'write_file', 'write_to_file', 'replace_file_content', 'multi_replace_file_content']);
const SKIP_SUBS = ['/.system_generated/', '/.git/', '/node_modules/', '/__pycache__/', '/tmp/'];
const SKIP_SYS = ['/usr/', '/bin/', '/sbin/', '/etc/', '/proc/', '/sys/', '/dev/', '/var/', '/tmp/', '/System/', '/Library/', '/opt/'];
const MISSING_CODES = new Set(['ENOENT', 'ENOTDIR', 'BRAIN_DIR_MISSING', 'CONVERSATION_NOT_FOUND', 'LOGS_DIR_MISSING', 'TRANSCRIPT_NOT_FOUND']);
const SKIP_ANCESTOR_CODES = new Set([...MISSING_CODES, 'EACCES', 'EPERM', 'INVALID_CONVERSATION_ID', 'INVALID_TRANSCRIPT_FILE', 'INVALID_TRANSCRIPT_DIR', 'SYMLINK_NOT_ALLOWED', 'PATH_TRAVERSAL_REJECTED', 'CONVERSATION_MISMATCH']);
const remMs = (deadlineAt) => (Number.isFinite(deadlineAt) ? Math.max(0, deadlineAt - Date.now()) : Infinity);
const isBareCompact = (txt) => /^\/compact\s*$/i.test(txt.trim());
const isEligiblePath = (p) => typeof p === 'string' && path.isAbsolute(p) && !SKIP_SUBS.some((s) => p.replace(/\\/g, '/').includes(s));
const formatEntryLoc = (segPath, lineNo, stepIdx) => { const p = sanitizeDisplayPath(segPath); return p ? `${p} line ${lineNo} (step ${stepIdx})` : `step ${stepIdx}`; };
const normWs = (arr) => (Array.isArray(arr) ? arr : []).map((w) => (typeof w === 'string' ? w.replace(/\\/g, '/').replace(/\/+$/, '') : '')).filter((w) => w && !isBareHomeDir(w));
const isSameOrSubWs = (a, b) => { const [x, y] = process.platform === 'win32' ? [a.toLowerCase(), b.toLowerCase()] : [a, b]; return x === y || (x !== '/' && y.startsWith(`${x}/`)) || (y !== '/' && x.startsWith(`${y}/`)); };
const workspacesCompatible = (wsA, wsB) => !wsA?.length || !wsB?.length || wsA.some((a) => wsB.some((b) => isSameOrSubWs(a, b)));

/** Sanitize transcript-derived file paths before injecting into systemMessage markdown. */
export function sanitizeDisplayPath(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const s = rawPath.replace(/\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g, '').replace(/[\r\n\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\ufeff\u{e0000}-\u{e007f}`]+/gu, '').trim();
  if (!s || s.length <= MAX_DISPLAY_PATH_CHARS) return s;
  let end = MAX_DISPLAY_PATH_CHARS - 3;
  return `${s.slice(0, s.charCodeAt(end - 1) >= 0xd800 && s.charCodeAt(end - 1) <= 0xdbff ? end - 1 : end)}...`;
}

const unwrapArg = (val) => {
  if (typeof val !== 'string') return val;
  const t = val.trim();
  if ((t[0] === '"' && t.at(-1) === '"') || (t[0] === '[' && t.at(-1) === ']') || (t[0] === '{' && t.at(-1) === '}')) { try { return JSON.parse(t); } catch { return val; } }
  return val;
};

/** Load `<dataDir>/reanchor.local.md` safely via O_NOFOLLOW + fstat identity check, else DEFAULT_REANCHOR_NOTE. */
export function loadLocalReanchorNote(envOpts = {}) {
  let fd = null;
  try {
    const localPath = resolveLocalReanchorPath(envOpts), dirSt = fs.lstatSync(path.dirname(localPath)), st = fs.lstatSync(localPath, { bigint: true });
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory() || st.isSymbolicLink() || !st.isFile() || st.size <= 0n || st.size > 2048n) return DEFAULT_REANCHOR_NOTE;
    if (typeof process.getuid === 'function' && st.uid !== BigInt(process.getuid())) return DEFAULT_REANCHOR_NOTE;
    fd = fs.openSync(localPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const fst = fs.fstatSync(fd, { bigint: true });
    if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino || fst.size <= 0n || fst.size > 2048n) return DEFAULT_REANCHOR_NOTE;
    if (process.platform === 'win32') { const p = fs.lstatSync(localPath, { bigint: true }); if (p.isSymbolicLink() || !p.isFile() || p.dev !== fst.dev || p.ino !== fst.ino) return DEFAULT_REANCHOR_NOTE; }
    const buf = Buffer.allocUnsafe(2049); let total = 0;
    while (total < buf.length) { const n = fs.readSync(fd, buf, total, buf.length - total, total); if (n <= 0) break; total += n; }
    return total > 0 && total <= 2048 ? (buf.subarray(0, total).toString('utf8').trim() || DEFAULT_REANCHOR_NOTE) : DEFAULT_REANCHOR_NOTE;
  } catch { return DEFAULT_REANCHOR_NOTE; } finally { if (fd !== null) try { fs.closeSync(fd); } catch { /* ignore */ } }
}

function isLowInfoShortTurn(txt) {
  if (/[A-Za-z0-9/]/.test(txt)) return false;
  let n = 0; for (const ch of txt) if (!/[\s\p{P}\p{S}\p{C}]/u.test(ch) && ++n > 4) return false; return n <= 4;
}

const foldUserPaste = (txt, segPath, lineNo, stepIdx) => (txt.length <= 500 || txt.length - 360 <= 80
  ? txt : `${txt.slice(0, 220)}\n  ...[folded ${txt.length - 360} chars; see ${formatEntryLoc(segPath, lineNo, stepIdx)}]...\n${txt.slice(-140)}`);

const compactEarlyEntry = (txt, segPath, lineNo, stepIdx) => { const c = txt.replace(/\s+/g, ' ').trim(); return c.length <= 160 ? c : `${c.slice(0, 160)} ...[see ${formatEntryLoc(segPath, lineNo, stepIdx)}]`; };

export function inferCidFromTranscriptPath(tpath) {
  const p = tpath.split(path.sep);
  return p.length >= 4 && p.at(-2) === 'logs' && p.at(-3) === '.system_generated' ? (p.at(-4) || 'unknown') : (path.basename(path.dirname(tpath)) || 'unknown');
}

function readFirstStepInfoFromFd(fd, fileSize, withWs = false) {
  let first = null; const recs = [];
  streamJsonlFdLines(fd, 0, Math.min(withWs ? 65_536 : 16_384, Number(fileSize)), { onLine(obj, lineNo) {
    if (withWs) recs.push(obj);
    if (!first && typeof obj.step_index === 'number') {
      const ts = obj.created_at ? Date.parse(obj.created_at) : NaN;
      first = { step: obj.step_index, epoch_ms: Number.isFinite(ts) ? ts : null };
      if (!withWs) return false;
    }
    return lineNo < 12;
  } });
  if (first && withWs) first.workspaces = normWs(extractWorkspacesFromRecords(recs, { max: 5 }));
  return first;
}

function findStepEpochInFd(fd, fileSize, targetStep, deadlineAt, withWs = false) {
  let [maxStep, epochMs] = [-1, null]; const [headRecs, tailRecs] = [[], []];
  const res = streamJsonlFdLines(fd, 0, Number(fileSize), { deadlineAt, onLine(obj) {
    const s = Number(obj.step_index ?? -1);
    if (s > maxStep) maxStep = s;
    if (s === targetStep) { const ts = obj.created_at ? Date.parse(obj.created_at) : NaN; epochMs = Number.isFinite(ts) ? ts : null; }
    if (withWs) {
      if (headRecs.length < 8) headRecs.push(obj);
      else if (Array.isArray(obj.tool_calls) || (s >= targetStep - 4 && s <= targetStep)) { tailRecs.push(obj); if (tailRecs.length > 8) tailRecs.shift(); }
    }
  } });
  if (res.timed_out || maxStep < targetStep || epochMs === null) return null;
  return withWs ? { maxStep, epochMs, workspaces: normWs(extractWorkspacesFromRecords([...headRecs, ...tailRecs], { max: 5 })) } : { maxStep, epochMs };
}

function openCandidateTranscript(logsDir, cid, root, deadlineAt) {
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    if (Date.now() >= deadlineAt) return null;
    try { return openTranscriptFileSafe(path.join(logsDir, name), { expectedConversationId: cid, roots: [root], deadlineMs: remMs(deadlineAt) }); }
    catch (err) { if (err?.code === 'TIMED_OUT') return null; if (!SKIP_ANCESTOR_CODES.has(err?.code)) throw err; }
  }
  return null;
}

function verifyForkCandidateFd(fd, stat, targetStep, hopEpoch, childWorkspaces, deadlineAt) {
  const candFirst = readFirstStepInfoFromFd(fd, stat.size);
  if (!candFirst || candFirst.step < 0 || candFirst.step > targetStep) return null;
  const hit = findStepEpochInFd(fd, stat.size, targetStep, deadlineAt, true);
  if (!hit || (hopEpoch !== null && hit.epochMs > hopEpoch + 5_000) || !workspacesCompatible(childWorkspaces, hit.workspaces)) return null;
  return { candFirst, hit };
}

function verifyAncestorList(list, roots, deadlineAt, childStep = null, childEpoch = null, childWorkspaces = [], childCid = null) {
  if (!Array.isArray(list) || list.length === 0) return false;
  let [hopStep, hopEpoch, hopWs] = [childStep, childEpoch, childWorkspaces]; const seen = new Set(childCid ? [childCid] : []);
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const seg = list[i], maxStep = Number(seg?.max_step), minStep = Number(seg?.min_step);
    if (!seg?.path || !Number.isInteger(maxStep) || !Number.isInteger(minStep) || minStep < 0 || minStep > maxStep) return false;
    if (seen.has(seg.cid) || (hopStep !== null && maxStep !== hopStep - 1) || Date.now() >= deadlineAt) return false;
    seen.add(seg.cid);
    let o = null;
    try {
      o = openTranscriptFileSafe(seg.path, { expectedConversationId: seg.cid, roots, deadlineMs: remMs(deadlineAt) });
      const res = verifyForkCandidateFd(o.fd, o.stat, maxStep, hopEpoch, hopWs, deadlineAt);
      if (!res || minStep !== res.candFirst.step) return false;
      hopStep = res.candFirst.step;
      if (Number.isFinite(res.candFirst.epoch_ms)) hopEpoch = res.candFirst.epoch_ms;
      if (hopWs.length === 0 && res.hit.workspaces.length > 0) hopWs = res.hit.workspaces;
    } catch (err) { if (err?.code === 'TIMED_OUT' || SKIP_ANCESTOR_CODES.has(err?.code)) return false; throw err; }
    finally { if (o) try { fs.closeSync(o.fd); } catch { /* ignore */ } }
  }
  return true;
}

function pickBestForkParent(roots, needPrev, childEpoch, visited, deadlineAt, childWorkspaces = []) {
  let best = null;
  for (const root of roots) {
    let entries = [];
    try { const st = fs.lstatSync(root.dir); if (st.isSymbolicLink() || !st.isDirectory()) continue; entries = fs.readdirSync(root.dir, { withFileTypes: true }); }
    catch (err) { if (MISSING_CODES.has(err?.code) || err?.code === 'EACCES' || err?.code === 'EPERM') continue; throw err; }
    for (const ent of entries) {
      if (Date.now() >= deadlineAt) break;
      if (ent.isSymbolicLink() || !ent.isDirectory() || visited.has(ent.name)) continue;
      try { validateConversationId(ent.name); } catch { continue; }
      const opened = openCandidateTranscript(path.join(root.dir, ent.name, '.system_generated', 'logs'), ent.name, root, deadlineAt);
      if (!opened) continue;
      try {
        const res = verifyForkCandidateFd(opened.fd, opened.stat, needPrev, childEpoch, childWorkspaces, deadlineAt);
        if (!res) continue;
        const score = (res.hit.maxStep === needPrev ? 1 : 0) * 1e12 - (childEpoch !== null ? Math.max(0, childEpoch - res.hit.epochMs) : 1e12);
        if (!best || score > best.score) best = { score, cid: ent.name, path: opened.path, min_step: res.candFirst.step, max_step: needPrev, firstEpoch: res.candFirst.epoch_ms, workspaces: res.hit.workspaces };
      } finally { try { fs.closeSync(opened.fd); } catch { /* ignore */ } }
    }
  }
  return best;
}

/** Resolve fork ancestors via read-only index.sqlite catalog or verified root scan under `deadlineAt`. */
export function resolveForkAncestors(fullSource, cachedAncestors = null, opts = {}) {
  const deadlineAt = Number.isFinite(opts?.deadlineAt) ? opts.deadlineAt : Date.now() + 1_200;
  const roots = Array.isArray(opts?.roots) ? opts.roots : resolveBrainRoots(opts);
  if (Date.now() >= deadlineAt) return [];

  let [first, curCid] = [null, typeof fullSource === 'string' ? null : fullSource.conversation_id];
  if (typeof fullSource === 'string') {
    try {
      const o = openTranscriptFileSafe(fullSource, { roots, deadlineMs: remMs(deadlineAt) });
      try { curCid = o.conversation_id; first = readFirstStepInfoFromFd(o.fd, o.stat.size, true); } finally { fs.closeSync(o.fd); }
    } catch (err) { if (MISSING_CODES.has(err?.code) || err?.code === 'TIMED_OUT') return []; throw err; }
  } else first = readFirstStepInfoFromFd(fullSource.fd, fullSource.stat.size, true);
  if (!first || first.step <= 0 || Date.now() >= deadlineAt) return [];
  if (verifyAncestorList(cachedAncestors, roots, deadlineAt, first.step, first.epoch_ms, first.workspaces, curCid)) return cachedAncestors;

  let indexHandle = null;
  try {
    indexHandle = openIndexDbReadOnly(opts);
    const indexDb = indexHandle?.db ?? indexHandle;
    const fromCatalog = indexDb ? lookupForkParentFromCatalog(indexDb, curCid, first.step, first.epoch_ms, roots, { ...opts, childWorkspaces: first.workspaces }) : null;
    if (verifyAncestorList(fromCatalog, roots, deadlineAt, first.step, first.epoch_ms, first.workspaces, curCid)) return fromCatalog;
  } catch (err) { if (err?.code === 'TIMED_OUT') return []; /* non-fatal index DB fallback */ } finally { closeDbQuietly(indexHandle?.db ?? indexHandle); }

  const forkDeadline = Math.min(deadlineAt, Date.now() + 1_200), [ancestorsRev, visited] = [[], new Set([curCid])];
  let [childStep, childEpoch, hopWs] = [first.step, first.epoch_ms, first.workspaces];
  for (let hop = 0; hop < 4 && Date.now() < forkDeadline && childStep > 0; hop += 1) {
    const best = pickBestForkParent(roots, childStep - 1, childEpoch, visited, forkDeadline, hopWs);
    if (!best) break;
    ancestorsRev.push({ cid: best.cid, path: best.path, min_step: best.min_step, max_step: best.max_step });
    visited.add(best.cid);
    childStep = best.min_step;
    if (Number.isFinite(best.firstEpoch)) childEpoch = best.firstEpoch;
    if (hopWs.length === 0 && best.workspaces.length > 0) hopWs = best.workspaces;
  }
  return ancestorsRev.reverse();
}

function extractApplyEditsPaths(cwdRaw, editsRaw) {
  const [cwd, edits] = [unwrapArg(cwdRaw), unwrapArg(editsRaw)];
  const resolveEditPath = (rawPath) => {
    if (typeof rawPath !== 'string' || !rawPath) return '';
    if (rawPath.startsWith('/') || rawPath.startsWith('\\') || /^[A-Za-z]:[/\\]/.test(rawPath) || path.isAbsolute(rawPath)) return rawPath;
    if (typeof cwd !== 'string' || !cwd) return '';
    return cwd.startsWith('/') && !cwd.startsWith('//') ? path.posix.resolve(cwd, rawPath.replace(/\\/g, '/')) : path.resolve(cwd, rawPath);
  };
  return Array.isArray(edits) ? edits.map((ed) => resolveEditPath(ed?.path)).filter(isEligiblePath) : [];
}

function extractModifiedPaths(tc) {
  const [name, args] = [tc?.name || '', tc?.args || {}];
  if (WRITE_TOOLS.has(name)) { const v = ['Path', 'TargetFile', 'AbsolutePath', 'File'].map((k) => unwrapArg(args[k])).find(isEligiblePath); return v ? [v] : []; }
  if (name === 'mcp_agy-fast_fast_apply_edits') return extractApplyEditsPaths(args.cwd, args.edits);
  const parsed = name === 'call_mcp_tool' && unwrapArg(args.ServerName) === 'agy-fast_fast' && unwrapArg(args.ToolName) === 'apply_edits' ? unwrapArg(args.Arguments) : null;
  return parsed && typeof parsed === 'object' ? extractApplyEditsPaths(parsed.cwd, parsed.edits) : [];
}

function findGitRoot(curDir, cache) {
  let [root, walk] = [null, curDir]; const visited = [];
  for (let i = 0; i < 6; i += 1, walk = path.dirname(walk)) {
    if (cache.has(walk)) { root = cache.get(walk); break; }
    visited.push(walk);
    try { if (fs.existsSync(path.join(walk, '.git'))) { root = walk; break; } } catch { break; }
    if (path.dirname(walk) === walk) break;
  }
  for (const v of visited) cache.set(v, root);
  return root;
}

function findRepoRuleFiles(pathTouch, deadlineAt) {
  const deadline = Math.min(deadlineAt, Date.now() + 1_000), dirLatest = new Map(), [dirToRoot, rootRules, repoRules] = [new Map(), new Map(), new Map()];
  for (const [raw, stepIdx] of Object.entries(pathTouch)) {
    if (!isEligiblePath(raw) || SKIP_SYS.some((p) => raw.startsWith(p))) continue;
    const norm = raw.replace(/[/\\]+$/, ''), base = path.basename(norm), dir = base.includes('.') && !base.startsWith('.') ? path.dirname(norm) : norm;
    if (dir && dir !== '/' && stepIdx > (dirLatest.get(dir) ?? -1)) dirLatest.set(dir, stepIdx);
  }
  for (const [curDir, stepIdx] of [...dirLatest.entries()].sort((a, b) => b[1] - a[1])) {
    if (Date.now() >= deadline || repoRules.size >= 8) break;
    const root = findGitRoot(curDir, dirToRoot);
    if (!root) continue;
    if (!rootRules.has(root)) rootRules.set(root, ['AGENTS.md', 'GEMINI.md'].map((n) => path.join(root, n)).filter((p) => { try { return fs.statSync(p).isFile(); } catch { return false; } }));
    for (const rp of rootRules.get(root)) if (stepIdx > (repoRules.get(rp) ?? -1)) repoRules.set(rp, stepIdx);
  }
  return [...repoRules.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([p]) => sanitizeDisplayPath(p)).filter(Boolean);
}

function capLinesToBudget(lines, maxChars, keepHead) {
  const block = lines.join('\n');
  if (block.length <= maxChars || lines.length <= 6) return block;
  const head = lines.slice(0, keepHead).join('\n'), tail = [];
  for (let i = lines.length - 1, used = head.length + 64; i >= keepHead && used + lines[i].length + 1 <= maxChars; i -= 1) { tail.push(lines[i]); used += lines[i].length + 1; }
  return `${head}\n- [... ${lines.length - keepHead - tail.length} middle requests omitted for budget ...]\n${tail.reverse().join('\n')}`;
}

const fmtEntry = (e, fn) => `- [#${e.origIdx} @ step ${e.step}${e.isAncestor ? ' | heuristic pre-branch' : ''}]: ${fn(e.text, e.segPath, e.lineNo, e.step)}`;

function appendRecentEntries(lines, list, keepFirst) {
  let kept = 0;
  for (let i = 0; i < list.length; i += 1) {
    if (!((keepFirst ? i > 0 : list.length > 10) && i < list.length - 10 && isLowInfoShortTurn(list[i].text))) { kept += 1; lines.push(fmtEntry(list[i], foldUserPaste)); }
  }
  return kept;
}

function fitUserTimeline(entries, maxChars, prevCpStep = -1) {
  const indexed = entries.map((e, i) => ({ ...e, origIdx: i + 1 })), lines = [];
  if (prevCpStep < 0) { const kept = appendRecentEntries(lines, indexed, true); return { kept, total: entries.length, block: capLinesToBudget(lines, maxChars, 3) }; }
  const [earlier, recent] = [indexed.filter((e) => e.step <= prevCpStep), indexed.filter((e) => e.step > prevCpStep)];
  let kept = 0;
  if (earlier.length <= 4) {
    const fn = recent.length >= 3 ? compactEarlyEntry : foldUserPaste;
    for (const e of earlier) if (!(e.origIdx > 1 && recent.length >= 3 && isLowInfoShortTurn(e.text))) { kept += 1; lines.push(fmtEntry(e, fn)); }
  } else {
    const [h, rest] = [earlier[0], earlier.slice(1)], subst = rest.filter((e) => !isLowInfoShortTurn(e.text));
    const bridge = (subst.length > 0 ? subst : rest).slice(-(recent.length >= 3 ? 2 : Math.min(4, earlier.length - 1))), omitted = Math.max(0, earlier.length - 1 - bridge.length);
    kept += 1 + bridge.length; lines.push(fmtEntry(h, compactEarlyEntry));
    if (omitted > 0) lines.push(`- [... ${omitted} earlier pre-checkpoint requests archived; see transcript_full.jsonl ...]`);
    for (const b of bridge) lines.push(fmtEntry(b, compactEarlyEntry));
  }
  kept += appendRecentEntries(lines, recent, false);
  return { kept, total: entries.length, block: capLinesToBudget(lines, maxChars, 2) };
}

export function truncateUtf8PreservingTail(prefix, reanchorSection, maxBytes = MAX_INJECT_BYTES) {
  const tail = `\n...[truncated to 12KB byte cap]\n\n${reanchorSection}`, maxPrefixBytes = Math.max(0, maxBytes - Buffer.byteLength(tail, 'utf8'));
  let [lo, hi] = [0, prefix.length];
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (Buffer.byteLength(prefix.slice(0, mid), 'utf8') <= maxPrefixBytes) lo = mid; else hi = mid - 1; }
  return `${prefix.slice(0, lo > 0 && lo < prefix.length && prefix.charCodeAt(lo - 1) >= 0xd800 && prefix.charCodeAt(lo - 1) <= 0xdbff ? lo - 1 : lo)}${tail}`;
}

function collectSegmentTimeline(segments, fullSource, isPathInput, targetCp, roots, deadlineAt) {
  const [userEntries, modifiedTouch, touchedPaths, transcriptPaths] = [[], {}, {}, []], bump = (m, p, s) => { if (s > (m[p] ?? -1)) m[p] = s; };
  let [prevCpStep, ownMaxStep, timedOut] = [-1, -1, false];
  for (const seg of segments) {
    if (Date.now() >= deadlineAt) { timedOut = true; break; }
    let opened = null;
    try {
      opened = (seg.own && !isPathInput) ? fullSource : openTranscriptFileSafe(seg.path, { expectedConversationId: seg.cid, roots, deadlineMs: remMs(deadlineAt) });
      const firstInfo = readFirstStepInfoFromFd(opened.fd, opened.stat.size);
      if (seg.own && firstInfo && Number.isInteger(firstInfo.step) && firstInfo.step > ownMaxStep) ownMaxStep = firstInfo.step;
      const minStep = seg.own ? (firstInfo ? firstInfo.step : 0) : (firstInfo ? firstInfo.step : Number(seg.min_step)), maxStep = Math.min(Number(seg.max_step), targetCp - 1);
      if (minStep > maxStep) continue;
      const safeSegPath = sanitizeDisplayPath(opened.path);
      if (safeSegPath && !transcriptPaths.includes(safeSegPath)) transcriptPaths.push(safeSegPath);
      const res = streamJsonlFdLines(opened.fd, 0, Number(opened.stat.size), { deadlineAt, onLine(obj, lineNo) {
        const stepIdx = Number(obj.step_index ?? -1);
        if (seg.own && Number.isInteger(stepIdx) && stepIdx > ownMaxStep) ownMaxStep = stepIdx;
        if (stepIdx < minStep || stepIdx > maxStep) return;
        if (obj.type === 'CHECKPOINT' && stepIdx > prevCpStep) prevCpStep = stepIdx;
        else if (obj.type === 'USER_INPUT') {
          const txt = cleanUserPromptText([obj.content, obj.text, obj.message].find((v) => typeof v === 'string' && v) || '');
          if (txt && !isBareCompact(txt)) userEntries.push({ step: stepIdx, text: txt, segPath: opened.path, lineNo, isAncestor: !seg.own });
        } else if (obj.type === 'PLANNER_RESPONSE' && Array.isArray(obj.tool_calls)) for (const tc of obj.tool_calls) {
          for (const mp of extractModifiedPaths(tc)) { bump(modifiedTouch, mp, stepIdx); bump(touchedPaths, mp, stepIdx); }
          const rp = unwrapArg(tc?.args?.Path || tc?.args?.AbsolutePath || '');
          if (isEligiblePath(rp)) bump(touchedPaths, rp, stepIdx);
        }
      } });
      if (res.timed_out) { timedOut = true; break; }
    } catch (err) {
      if (err?.code === 'TIMED_OUT') { timedOut = true; break; }
      if (!(MISSING_CODES.has(err?.code) || (!seg.own && SKIP_ANCESTOR_CODES.has(err?.code)))) throw err;
    } finally { if (opened && (!seg.own || isPathInput) && opened.fd !== undefined) try { fs.closeSync(opened.fd); } catch { /* ignore */ } }
  }
  return { userEntries, modifiedTouch, touchedPaths, transcriptPaths, prevCpStep, ownMaxStep, timedOut };
}

/** Build lean <=12KB post-compaction rehydration message via verified fds under `deadlineAt`. */
export function buildLeanRehydration(fullSource, targetCp, ancestors = [], opts = {}) {
  const deadlineAt = Number.isFinite(opts?.deadlineAt) ? opts.deadlineAt : Infinity;
  if (Date.now() >= deadlineAt) return { timed_out: true };
  const roots = Array.isArray(opts?.roots) ? opts.roots : resolveBrainRoots(opts), rawCount = opts?.compaction_count ?? opts?.compactionCount;
  const compactionCount = Math.max(1, Number.isInteger(rawCount) ? rawCount : 1), maxBytes = Number.isInteger(opts?.maxInjectBytes) && opts.maxInjectBytes > 512 ? opts.maxInjectBytes : MAX_INJECT_BYTES;
  const isPathInput = typeof fullSource === 'string', selfPath = isPathInput ? fullSource : fullSource.path, selfCid = isPathInput ? inferCidFromTranscriptPath(selfPath) : fullSource.conversation_id;
  const segs = [...ancestors.map((a) => ({ ...a, own: false })), { cid: selfCid, path: selfPath, min_step: 0, max_step: targetCp - 1, own: true }];
  const { userEntries, modifiedTouch, touchedPaths, transcriptPaths, prevCpStep, ownMaxStep, timedOut } = collectSegmentTimeline(segs, fullSource, isPathInput, targetCp, roots, deadlineAt);
  if (timedOut || Date.now() >= deadlineAt) return { timed_out: true };
  if (opts?.separateFullSource && ownMaxStep < targetCp) return { deferred: true, reason: 'SOURCE_LAGGING', timed_out: false };
  if (userEntries.length === 0) return null;
  const modifiedPaths = Object.entries(modifiedTouch).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([p]) => sanitizeDisplayPath(p)).filter(Boolean);
  const repoRules = findRepoRuleFiles(touchedPaths, deadlineAt), reanchorSection = `${POST_COMPACT_REANCHOR_HEADING}\n${loadLocalReanchorNote(opts)}`;
  const sec = (title, items) => (items.length > 0 ? [`${title}\n${items.map((p) => `- \`${p}\``).join('\n')}`] : []);
  const staticSections = [...sec('## 2. Recently Modified Workspace Files (Paths Only)', modifiedPaths), ...sec('## 3. Touched Repo Rule Files (Paths Only)', repoRules), ...sec('## 4. Raw Transcript Logs\nPrefer `agy-context` (`ctx_sessions` / `ctx_search` / `ctx_read` / `ctx_timeline`) over reading raw `transcript*.jsonl` directly.', transcriptPaths)];
  const hasAnc = userEntries.some((e) => e.isAncestor);
  const headerLines = [
    `${MARKER_PREFIX} | checkpoint=${targetCp} | compactions=${compactionCount}]`,
    'The harness just compacted earlier history into `<CONTEXT_SUMMARY>`, which only lists up to 10 recent user requests.',
    ...(compactionCount >= COMPACTION_NEW_SESSION_THRESHOLD ? [`> **Multi-Compaction Alert**: This session has compacted **${compactionCount}** times (>= ${COMPACTION_NEW_SESSION_THRESHOLD}). After completing the current reply, proactively advise the user to persist key conclusions/progress to workspace files and start a fresh session to avoid context dilution.`] : []),
    `Trust the verbatim ${hasAnc ? 'own-session ' : ''}user request timeline below${hasAnc ? ' (excluding heuristic pre-branch candidates)' : ''} over \`<CONTEXT_SUMMARY>\` if anything conflicts. File contents are NOT dumped here; read them on demand.`,
  ];
  const sec1Note = hasAnc ? '\n_Note: Entries tagged `heuristic pre-branch` are unverified SQL/scan candidates._' : '';
  let [budget, prefix, msg, timelineMeta] = [8_000, '', '', { kept: userEntries.length, total: userEntries.length }];
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const { block, kept, total } = fitUserTimeline(userEntries, budget, prevCpStep); timelineMeta = { kept, total };
    prefix = [...headerLines, `## 1. Pre-Compaction User Request Timeline (${kept}/${total} kept)${sec1Note}\n${block}`, ...staticSections].join('\n\n');
    msg = `${prefix}\n\n${reanchorSection}`;
    if (Buffer.byteLength(msg, 'utf8') <= maxBytes) break;
    budget = Math.max(1_500, Math.floor(budget * 0.6));
  }
  if (Buffer.byteLength(msg, 'utf8') > maxBytes) msg = truncateUtf8PreservingTail(prefix, reanchorSection, maxBytes);
  return { message: msg, bytes: Buffer.byteLength(msg, 'utf8'), kept: timelineMeta.kept, total: timelineMeta.total, timed_out: false };
}

#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectEmbeddingStats, warmupEmbeddings } from '../src/semantic/warmup.mjs';

function printHelp() {
  process.stdout.write([
    'agy-context warmup-embeddings — pre-embed recent transcripts into step_embeddings',
    '',
    'Usage: node scripts/warmup-embeddings.mjs [options]',
    '  --recent <N>          Embed N most recent main sessions (default: 30)',
    '  --all                 Target all main sessions (subject to --max-steps)',
    '  --conversation-id ID  Target one specific conversation_id',
    '  --include-tools       Also embed GENERIC tool-output steps (default: core turns only)',
    '  --batch-size <N>      Batch size per API call, 1..32 (default: 16)',
    '  --max-steps <N>       Max uncached steps per run (default: 4000)',
    '  --delay-ms <N>        Delay between batches in ms (default: 150)',
    '  --retry <N>           Max retries on HTTP 429/5xx/timeout (default: 3)',
    '  --prune-stale-dims    Delete cached vectors whose dims != configured dimensions',
    '  --prune-other-models  Delete cached vectors belonging to other models',
    '  --dry-run             Show pending counts without calling the embedding endpoint',
    '  --stats               Print current index/vector coverage stats and exit',
    '  --help, -h            Show this help',
    '',
  ].join('\n'));
}

function readNextInt(argv, idx, flag) {
  const val = argv[idx + 1];
  if (val === undefined || !/^\d+$/.test(val)) throw new Error(`${flag} requires a non-negative integer`);
  return Number(val);
}

export function parseArgs(argv) {
  const opts = { recent: 30, all: false, includeTools: false, dryRun: false, stats: false, pruneStaleDims: false, pruneOtherModels: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--all') opts.all = true;
    else if (a === '--include-tools') opts.includeTools = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--stats') opts.stats = true;
    else if (a === '--prune-stale-dims') opts.pruneStaleDims = true;
    else if (a === '--prune-other-models') opts.pruneOtherModels = true;
    else if (a === '--recent') { opts.recent = readNextInt(argv, i, a); i += 1; }
    else if (a === '--batch-size') { opts.batchSize = readNextInt(argv, i, a); i += 1; }
    else if (a === '--max-steps') { opts.maxSteps = readNextInt(argv, i, a); i += 1; }
    else if (a === '--delay-ms') { opts.delayMs = readNextInt(argv, i, a); i += 1; }
    else if (a === '--retry') { opts.maxRetries = readNextInt(argv, i, a); i += 1; }
    else if (a === '--conversation-id') { opts.conversationId = argv[++i]; if (!opts.conversationId) throw new Error('--conversation-id requires a value'); }
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try { return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (isMainModule()) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) { printHelp(); process.exit(0); }
    if (opts.stats) {
      const stats = inspectEmbeddingStats();
      process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
      process.exit(stats.ok ? 0 : 1);
    }
    const res = await warmupEmbeddings(opts);
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    process.exit(res.ok ? 0 : 1);
  } catch (err) {
    process.stderr.write(`Warmup failed: ${err?.message || err}\n`);
    process.exit(1);
  }
}

import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function makeTempDir(t, prefix = 'agy-ctx-tmp-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

export function makeSandbox(t, prefix = 'agy-ctx-', onCleanup = null) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const brainDir = join(root, 'brain');
  const dataDir = join(root, 'plugin_data');
  mkdirSync(brainDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  t.after(() => {
    onCleanup?.();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, brainDir, dataDir, envOpts: { brainDir, dataDir } };
}

export function makeDualSandbox(t, prefix = 'agy-ctx-dual-') {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const desktopRoot = join(root, 'desktop-brain');
  const cliRoot = join(root, 'cli-brain');
  const dataDir = join(root, 'plugin_data');
  mkdirSync(desktopRoot, { recursive: true });
  mkdirSync(cliRoot, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const brainRoots = [
    { kind: 'desktop', dir: desktopRoot },
    { kind: 'cli', dir: cliRoot },
  ];
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
  });
  return { root, desktopRoot, cliRoot, dataDir, brainRoots, envOpts: { brainRoots, dataDir } };
}

export function writeTranscriptFile(brainDir, convId, filename, records, mtimeSec = null) {
  const logsDir = join(brainDir, convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const filePath = join(logsDir, filename);
  const body = Array.isArray(records)
    ? `${records.map(r => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')}\n`
    : records;
  writeFileSync(filePath, body, 'utf8');
  if (mtimeSec !== null) {
    utimesSync(filePath, mtimeSec, mtimeSec);
  }
  return filePath;
}

export function writeTranscript(brainDir, convId, records, mtimeSec = null) {
  return writeTranscriptFile(brainDir, convId, 'transcript_full.jsonl', records, mtimeSec);
}

export function writeJsonl(filePath, rows) {
  mkdirSync(join(filePath, '..'), { recursive: true });
  writeFileSync(filePath, `${rows.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

export function appendJsonl(filePath, rows) {
  appendFileSync(filePath, `${rows.map(r => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

export function trySymlink(target, linkPath, type) {
  try {
    symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (process.platform === 'win32' && err && (err.code === 'EPERM' || err.code === 'EACCES')) {
      return false;
    }
    throw err;
  }
}

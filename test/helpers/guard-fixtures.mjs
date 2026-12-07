import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  closeGuardDbQuietly,
  getGuardState,
  openGuardDb,
} from '../../src/guard/state.mjs';

export const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
export const GUARD_CLI_PATH = join(REPO_ROOT, 'src', 'guard', 'cli.mjs');

export function assertNoMetadata(out) {
  for (const step of out?.injectSteps || []) {
    assert.equal(step?.systemMessage?.metadata, undefined);
    assert.equal(Object.hasOwn(step?.systemMessage || {}, 'metadata'), false);
  }
}

export function createNotifySpy() {
  const notices = [];
  return {
    notices,
    deps: {
      notify(title, subtitle, body, _env, opts) {
        notices.push({ title, subtitle, body, opts });
        return true;
      },
    },
  };
}

export function readPersistedGuardState(dataDir, cid) {
  const db = openGuardDb({ dataDir });
  try {
    return getGuardState(db, cid, { dataDir });
  } finally {
    closeGuardDbQuietly(db);
  }
}

export function spawnGuardCliAsync(input, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [GUARD_CLI_PATH], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      });
    });
    child.stdin.end(input);
  });
}

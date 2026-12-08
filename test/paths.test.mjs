import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import { PLUGIN_ID } from '../src/core/config.mjs';
import {
  CONVERSATION_ID_RE,
  assertDataOutsideBrainDirs,
  ensurePrivateDataDir,
  openTranscriptFileSafe,
  openTranscriptReadOnly,
  pathsOverlap,
  resolveBrainRoots,
  resolveDataDir,
  resolveGuardDbPath,
  resolveIndexDbPath,
  resolveLocalReanchorPath,
  resolveTranscriptSource,
  validateConversationId,
} from '../src/core/paths.mjs';
import { closeDbQuietly, openIndexDb } from '../src/index/db.mjs';
import { makeSandbox, trySymlink, writeTranscriptFile } from './helpers/sandbox.mjs';

describe('paths containment & permission contracts', () => {
  it('validates conversation_id strictly against traversal, reserved names, and unsafe characters', () => {
    assert.equal(CONVERSATION_ID_RE.test('conv-test-001'), true);
    assert.equal(validateConversationId('conv_01.valid-id'), 'conv_01.valid-id');

    const invalidIds = [
      '*', '../etc', 'a/b', 'a\\b', '..', '%2e%2e', '.hidden', 'abc.',
      'CON', 'NUL', 'PRN', 'AUX', 'COM1', 'LPT1.txt',
      'conv\0id', 'conv:1', '', '   ', 'conv with space', 'a'.repeat(129),
      123, null, undefined,
    ];
    for (const bad of invalidIds) {
      assert.throws(
        () => validateConversationId(bad),
        err => err && err.code === 'INVALID_CONVERSATION_ID',
        `Expected INVALID_CONVERSATION_ID for ${JSON.stringify(bad)}`,
      );
    }
  });

  it('resolves desktop+cli dual brain roots and isolated data/db/reanchor paths', (t) => {
    const { root } = makeSandbox(t, 'agy-ctx-paths-');
    const customHome = join(root, 'home');
    const explicitData = join(root, 'explicit-data');
    const pluginDataEnv = join(root, 'plugin-data-env');
    const appDataEnv = join(root, 'app-data');
    const customBrain = join(root, 'custom-brain');

    const defaultRoots = resolveBrainRoots({ home: customHome, env: {} });
    assert.deepEqual(defaultRoots, [
      { kind: 'desktop', dir: join(customHome, '.gemini', 'antigravity', 'brain') },
      { kind: 'cli', dir: join(customHome, '.gemini', 'antigravity-cli', 'brain') },
    ]);

    const appDataRoots = resolveBrainRoots({
      home: customHome,
      env: { ANTIGRAVITY_APP_DATA_DIR: appDataEnv },
    });
    assert.equal(appDataRoots.some(r => r.dir === join(appDataEnv, 'brain')), true);

    const siblingAppDataRoots = resolveBrainRoots({
      home: customHome,
      env: { ANTIGRAVITY_APP_DATA_DIR: join(customHome, '.gemini', 'antigravity-cli') },
    });
    assert.deepEqual(siblingAppDataRoots, [
      { kind: 'desktop', dir: join(customHome, '.gemini', 'antigravity', 'brain') },
      { kind: 'cli', dir: join(customHome, '.gemini', 'antigravity-cli', 'brain') },
    ]);
    assert.equal(
      resolveDataDir({
        home: customHome,
        env: { ANTIGRAVITY_APP_DATA_DIR: join(customHome, '.gemini', 'antigravity-cli') },
      }),
      join(customHome, '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID),
    );

    const envBrainRoots = resolveBrainRoots({
      home: customHome,
      env: { AGY_CONTEXT_BRAIN_DIR: customBrain },
    });
    assert.deepEqual(envBrainRoots, [{ kind: 'custom', dir: customBrain }]);

    assert.equal(
      resolveDataDir({
        home: customHome,
        env: { PLUGIN_DATA: '${PLUGIN_DATA}', AGY_CONTEXT_DATA_DIR: '' },
      }),
      join(customHome, '.gemini', 'antigravity', 'plugin_data', PLUGIN_ID),
    );
    assert.equal(
      resolveDataDir({ home: customHome, env: { PLUGIN_DATA: pluginDataEnv } }),
      pluginDataEnv,
    );
    assert.equal(
      resolveDataDir({ dataDir: explicitData, env: { AGY_CONTEXT_DATA_DIR: pluginDataEnv } }),
      explicitData,
    );

    assert.equal(resolveIndexDbPath({ dataDir: explicitData }), join(explicitData, 'index.sqlite'));
    assert.equal(resolveGuardDbPath({ dataDir: explicitData }), join(explicitData, 'guard.sqlite'));
    assert.equal(resolveLocalReanchorPath({ dataDir: explicitData }), join(explicitData, 'reanchor.local.md'));
  });

  it('prefers desktop over cli and transcript_full.jsonl over transcript.jsonl while supporting source filters', (t) => {
    const { root } = makeSandbox(t, 'agy-ctx-paths-');
    const desktopRoot = join(root, 'desktop-brain');
    const cliRoot = join(root, 'cli-brain');
    mkdirSync(desktopRoot, { recursive: true });
    mkdirSync(cliRoot, { recursive: true });

    const brainRoots = [
      { kind: 'desktop', dir: desktopRoot },
      { kind: 'cli', dir: cliRoot },
    ];

    writeTranscriptFile(desktopRoot, 'dual-conv', 'transcript.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', content: 'desktop compact' },
    ]);
    writeTranscriptFile(desktopRoot, 'dual-conv', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', content: 'desktop full' },
    ]);
    writeTranscriptFile(cliRoot, 'dual-conv', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', content: 'cli full' },
    ]);
    writeTranscriptFile(cliRoot, 'cli-only', 'transcript.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', content: 'cli only' },
    ]);

    const preferred = resolveTranscriptSource('dual-conv', { brainRoots });
    assert.equal(preferred.source_root, 'desktop');
    assert.equal(preferred.filename, 'transcript_full.jsonl');

    const cliFiltered = resolveTranscriptSource('dual-conv', { brainRoots, source: 'cli' });
    assert.equal(cliFiltered.source_root, 'cli');
    assert.equal(cliFiltered.filename, 'transcript_full.jsonl');

    const cliOnly = resolveTranscriptSource('cli-only', { brainRoots });
    assert.equal(cliOnly.source_root, 'cli');
    assert.equal(cliOnly.filename, 'transcript.jsonl');
  });

  it('blocks symlinks, FIFOs, and data/brain directory overlap including case-insensitive APFS aliases', (t) => {
    const { root, brainDir } = makeSandbox(t, 'agy-ctx-paths-');
    const outsideDir = join(root, 'outside');
    const outsideLogs = join(outsideDir, '.system_generated', 'logs');
    mkdirSync(outsideLogs, { recursive: true });
    const outsideTranscript = join(outsideLogs, 'transcript_full.jsonl');
    writeFileSync(
      outsideTranscript,
      `${JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', content: 'OUTSIDE_SECRET' })}\n`,
      'utf8',
    );

    const symConvLink = join(brainDir, 'conv-sym-dir');
    if (!trySymlink(outsideDir, symConvLink, 'dir')) {
      t.skip('OS does not permit unprivileged symlink creation');
      return;
    }

    assert.throws(
      () => resolveTranscriptSource('conv-sym-dir', { brainDir }),
      err => err && err.code === 'SYMLINK_NOT_ALLOWED',
    );

    const realLogs = join(brainDir, 'conv-sym-file', '.system_generated', 'logs');
    mkdirSync(realLogs, { recursive: true });
    const symFileLink = join(realLogs, 'transcript_full.jsonl');
    if (!trySymlink(outsideTranscript, symFileLink, 'file')) {
      t.skip('OS does not permit unprivileged file symlink creation');
      return;
    }

    assert.throws(
      () => resolveTranscriptSource('conv-sym-file', { brainDir }),
      err => err && err.code === 'SYMLINK_NOT_ALLOWED',
    );

    const validFile = writeTranscriptFile(brainDir, 'conv-safe-open', 'transcript.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', content: 'safe open' },
    ]);
    const safeOpened = openTranscriptFileSafe(validFile, {
      roots: [{ kind: 'custom', dir: brainDir }],
      expectedConversationId: 'conv-safe-open',
    });
    try {
      assert.equal(safeOpened.found, true);
      assert.equal(safeOpened.conversation_id, 'conv-safe-open');
    } finally {
      closeSync(safeOpened.fd);
    }

    assert.throws(
      () => openTranscriptFileSafe(outsideTranscript, { roots: [{ kind: 'custom', dir: brainDir }] }),
      err => err && err.code === 'PATH_TRAVERSAL_REJECTED',
    );
    assert.throws(
      () => openTranscriptFileSafe(validFile, {
        roots: [{ kind: 'custom', dir: brainDir }],
        expectedConversationId: 'other-conv',
      }),
      err => err && err.code === 'CONVERSATION_MISMATCH',
    );
    assert.throws(
      () => openTranscriptFileSafe(symFileLink, { roots: [{ kind: 'custom', dir: brainDir }] }),
      err => err && err.code === 'SYMLINK_NOT_ALLOWED',
    );

    const symDataLink = join(root, 'sym-data');
    if (trySymlink(outsideDir, symDataLink, 'dir')) {
      assert.throws(
        () => ensurePrivateDataDir({ dataDir: symDataLink }),
        err => err && err.code === 'SYMLINK_NOT_ALLOWED',
      );
    }

    assert.throws(
      () => assertDataOutsideBrainDirs(join(brainDir, 'nested-data'), [{ kind: 'custom', dir: brainDir }]),
      err => err && err.code === 'CACHE_BRAIN_OVERLAP',
    );
    assert.throws(
      () => assertDataOutsideBrainDirs(brainDir, [{ kind: 'custom', dir: brainDir }]),
      err => err && err.code === 'CACHE_BRAIN_OVERLAP',
    );

    const mixedBrain = join(dirname(brainDir), 'CaseAliasBrain');
    mkdirSync(mixedBrain, { recursive: true });
    const aliasProbe = join(dirname(brainDir), 'casealiasbrain');
    if (existsSync(aliasProbe)) {
      assert.throws(
        () => assertDataOutsideBrainDirs(join(aliasProbe, 'plugin_data'), [{ kind: 'custom', dir: mixedBrain }]),
        err => err && err.code === 'CACHE_BRAIN_OVERLAP',
      );
    }

    if (process.platform !== 'win32') {
      const fifoLogs = join(brainDir, 'conv-fifo', '.system_generated', 'logs');
      mkdirSync(fifoLogs, { recursive: true });
      const fifoPath = join(fifoLogs, 'transcript_full.jsonl');
      execFileSync('mkfifo', [fifoPath]);
      assert.throws(
        () => {
          const opened = openTranscriptReadOnly('conv-fifo', { brainDir });
          closeSync(opened.fd);
        },
        err => err && err.code === 'INVALID_TRANSCRIPT_FILE',
      );
    }
  });

  it('enforces 0o700 on dataDir and 0o600 on index.sqlite files on POSIX', (t) => {
    if (process.platform === 'win32') {
      t.skip('POSIX file mode bits are not enforced on win32');
      return;
    }

    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-paths-');
    const privateData = ensurePrivateDataDir({ dataDir });
    assert.equal(statSync(privateData).mode & 0o777, 0o700);

    const opened = openIndexDb({ brainDir, dataDir });
    try {
      assert.equal(statSync(opened.db_path).mode & 0o777, 0o600);
      for (const sidecar of [`${opened.db_path}-wal`, `${opened.db_path}-shm`]) {
        if (existsSync(sidecar)) {
          assert.equal(statSync(sidecar).mode & 0o777, 0o600);
        }
      }
    } finally {
      closeDbQuietly(opened.db);
    }
  });

  it('distinguishes sibling directories in pathsOverlap while catching equal and nested paths', (t) => {
    const { brainDir, dataDir } = makeSandbox(t, 'agy-ctx-overlap-');
    assert.equal(pathsOverlap(dataDir, brainDir), false);
    assert.equal(pathsOverlap(brainDir, brainDir), true);
    assert.equal(pathsOverlap(join(brainDir, 'nested'), brainDir), true);
  });
});

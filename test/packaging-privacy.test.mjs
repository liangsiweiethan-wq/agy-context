import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, it } from 'node:test';

import { PLUGIN_ID } from '../src/core/config.mjs';
import { installPlugin } from '../scripts/install.mjs';
import { runPrivacyScan } from '../scripts/privacy-scan.mjs';
import { REPO_ROOT } from './helpers/mcp-client.mjs';
import { makeTempDir } from './helpers/sandbox.mjs';

describe('packaging privacy-scan & artifact rejection contracts', () => {
  it('runPrivacyScan passes on repo root and detects personal re-anchor strings, paths, secrets, and real UUIDs', (t) => {
    const clean = runPrivacyScan({ repoRoot: REPO_ROOT });
    assert.equal(clean.status, 'PASS', JSON.stringify(clean.findings, null, 2));
    assert.equal(clean.findingCount, 0);

    const sandbox = makeTempDir(t, 'agy-ctx-priv-');
    const dirtyRepo = join(sandbox, 'dirty-repo');
    mkdirSync(join(dirtyRepo, 'src'), { recursive: true });
    cpSync(join(REPO_ROOT, 'plugin.json'), join(dirtyRepo, 'plugin.json'));
    cpSync(join(REPO_ROOT, 'mcp_config.json'), join(dirtyRepo, 'mcp_config.json'));

    const leakUserPath = ['', 'Users', 'someone', 'secret'].join('/');
    const leakTerm = ['design', 'grill'].join('-');
    const leakUuid = ['0d450d66', 'ec19', '4787', '9fc8', '77bc5108d612'].join('-');
    writeFileSync(
      join(dirtyRepo, 'src', 'leak.mjs'),
      `export const x = "${leakUserPath} ${leakTerm} ${leakUuid}";\n`,
      'utf8',
    );

    const dirtyReport = runPrivacyScan({ repoRoot: dirtyRepo });
    assert.equal(dirtyReport.status, 'FAIL');
    assert.ok(dirtyReport.findings.some(f => f.rule === 'hardcoded-user-path'));
    assert.ok(dirtyReport.findings.some(f => f.rule === 'personal-reanchor-leak'));
    assert.ok(dirtyReport.findings.some(f => f.rule === 'real-uuid'));

    mkdirSync(join(dirtyRepo, '.git'), { recursive: true });
    writeFileSync(join(dirtyRepo, '.git', 'HEAD'), 'corrupt-head\n', 'utf8');
    const brokenGitReport = runPrivacyScan({ repoRoot: dirtyRepo });
    assert.equal(brokenGitReport.status, 'FAIL');
    assert.ok(brokenGitReport.findings.some(f => f.rule === 'git-ls-files-failed'));
  });

  it('rejects SQLite .corrupt-*, .quarantine.lock, rollback journals, and inspects git-tracked ignored/staged files', (t) => {
    const root = makeTempDir(t, 'agy-ctx-r22-priv-');

    for (const artifactName of [
      'index.sqlite.corrupt-1234', 'index.sqlite.quarantine.lock', 'index.sqlite-journal',
      'index.sqlite-journal.corrupt-123', 'extra.db-journal', 'extra.db-wal', 'extra.db-shm',
      'backup.db.bak', 'cache.sqlite.bak', 'legacy.sqlite3', 'store.db3', 'dump.jsonl.bak',
    ]) {
      const dirtyRepo = join(root, `dirty-${artifactName.replace(/[^a-z0-9]/gi, '_')}`);
      cpSync(REPO_ROOT, dirtyRepo, {
        recursive: true,
        filter: src => !['.git', 'node_modules', 'test', '.github'].includes(basename(src)),
      });
      writeFileSync(join(dirtyRepo, 'src', artifactName), Buffer.from('SQLite\x00binary-journal-bytes', 'utf8'));
      const scanRes = runPrivacyScan({ repoRoot: dirtyRepo });
      assert.equal(scanRes.status, 'FAIL', artifactName);
      assert.ok(scanRes.findings.some(f => f.rule === 'transcript-artifact' && f.file.endsWith(artifactName)), artifactName);
      assert.throws(
        () => installPlugin({ repoRoot: dirtyRepo, targetDir: join(root, `dirty-out-${artifactName.replace(/[^a-z0-9]/gi, '_')}`, PLUGIN_ID), env: {} }),
        /non-runtime file|Unsupported/i,
        artifactName,
      );
    }

    const gitTrackedRepo = join(root, 'git-tracked-ignored-repo');
    cpSync(REPO_ROOT, gitTrackedRepo, {
      recursive: true,
      filter: src => !['.git', 'node_modules', 'test', '.github'].includes(basename(src)),
    });
    const fakeSec = ['sk', '1234567890abcdef1234'].join('-');
    mkdirSync(join(gitTrackedRepo, 'tmp'), { recursive: true });
    mkdirSync(join(gitTrackedRepo, 'node_modules', 'pkg'), { recursive: true });
    writeFileSync(join(gitTrackedRepo, 'tmp', 'tracked-secret.txt'), `token=${fakeSec}\n`, 'utf8');
    writeFileSync(join(gitTrackedRepo, 'tmp', 'untracked-ignore.txt'), `ignored=${fakeSec}\n`, 'utf8');
    writeFileSync(join(gitTrackedRepo, 'tmp', 'tracked.sqlite'), 'not-real', 'utf8');
    writeFileSync(join(gitTrackedRepo, 'tmp', 'staged.db.bak'), 'not-real-bak', 'utf8');
    try { symlinkSync('untracked-ignore.txt', join(gitTrackedRepo, 'tmp', 'untracked-link')); } catch { /* skip if symlink unsupported */ }
    writeFileSync(join(gitTrackedRepo, 'node_modules', 'pkg', 'leaked.txt'), `nm=${fakeSec}\n`, 'utf8');
    writeFileSync(join(gitTrackedRepo, 'staged-clean.txt'), `staged=${fakeSec}\n`, 'utf8');
    execFileSync('git', ['init'], { cwd: gitTrackedRepo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: gitTrackedRepo, stdio: 'pipe' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: gitTrackedRepo, stdio: 'pipe' });
    execFileSync('git', ['add', '-f', 'tmp/tracked-secret.txt', 'tmp/tracked.sqlite', 'tmp/staged.db.bak', 'node_modules/pkg/leaked.txt', 'staged-clean.txt'], { cwd: gitTrackedRepo, stdio: 'pipe' });
    writeFileSync(join(gitTrackedRepo, 'staged-clean.txt'), 'clean working copy\n', 'utf8');
    const trackedIgnoredScan = runPrivacyScan({ repoRoot: gitTrackedRepo });
    assert.equal(trackedIgnoredScan.status, 'FAIL');
    assert.ok(trackedIgnoredScan.findings.some(f => f.rule === 'secret-token' && f.file === 'tmp/tracked-secret.txt'));
    assert.ok(trackedIgnoredScan.findings.some(f => f.rule === 'tracked-artifact' && f.file === 'tmp/tracked.sqlite'));
    assert.ok(trackedIgnoredScan.findings.some(f => f.rule === 'tracked-artifact' && f.file === 'tmp/staged.db.bak'));
    assert.ok(trackedIgnoredScan.findings.some(f => f.rule === 'secret-token' && f.file === 'node_modules/pkg/leaked.txt'));
    assert.ok(trackedIgnoredScan.findings.some(f => f.rule === 'secret-token' && f.file === 'staged-clean.txt'));
    assert.equal(trackedIgnoredScan.findings.some(f => f.file === 'tmp/untracked-ignore.txt'), false);
    assert.equal(trackedIgnoredScan.findings.some(f => f.file === 'tmp/untracked-link'), false);
  });

  it('enforces R25 UTF-16 privacy scan and R26 canonical artifact name rejection', (t) => {
    const root = makeTempDir(t, 'agy-ctx-r25-pkg-');
    const fakeSec = ['sk', '1234567890abcdef1234'].join('-');
    const utf16Repo = join(root, 'utf16-and-mcp-repo');
    cpSync(REPO_ROOT, utf16Repo, {
      recursive: true,
      filter: src => !['.git', 'node_modules', 'test', '.github'].includes(basename(src)),
    });
    const lePayload = Buffer.from(`token=${fakeSec}\n`, 'utf16le');
    writeFileSync(join(utf16Repo, 'utf16le-bom.md'), Buffer.concat([Buffer.from([0xff, 0xfe]), lePayload]));
    const bePayload = Buffer.from(lePayload);
    bePayload.swap16();
    writeFileSync(join(utf16Repo, 'utf16be-bom.md'), Buffer.concat([Buffer.from([0xfe, 0xff]), bePayload]));
    writeFileSync(join(utf16Repo, 'utf16le-nobom.txt'), lePayload);
    writeFileSync(join(utf16Repo, 'bomless-utf16-cjk.md'), Buffer.from('测试配置密钥片段测试数据测试中文编码校验', 'utf16le'));
    writeFileSync(join(utf16Repo, 'bad-nul.md'), Buffer.from('corrupt\0text\n', 'utf8'));
    writeFileSync(join(utf16Repo, 'notes.db.md'), '# Clean database documentation\n', 'utf8');

    const utf16Scan = runPrivacyScan({ repoRoot: utf16Repo });
    assert.equal(utf16Scan.status, 'FAIL');
    assert.ok(utf16Scan.findings.some(f => f.rule === 'secret-token' && f.file === 'utf16le-bom.md'));
    assert.ok(utf16Scan.findings.some(f => f.rule === 'secret-token' && f.file === 'utf16be-bom.md'));
    assert.ok(utf16Scan.findings.some(f => f.rule === 'secret-token' && f.file === 'utf16le-nobom.txt'));
    assert.ok(utf16Scan.findings.some(f => f.rule === 'unexpected-binary-text' && f.file === 'bomless-utf16-cjk.md'));
    assert.ok(utf16Scan.findings.some(f => f.rule === 'unexpected-binary-text' && f.file === 'bad-nul.md'));
    assert.equal(utf16Scan.findings.some(f => f.file === 'notes.db.md'), false);

    for (const badName of ['transcript_full.jsonl.txt', 'transcript.jsonl.md', 'cache.sqlite.txt', 'dump.db.txt']) {
      const slug = badName.replace(/[^a-z0-9]/gi, '_');
      const badNameRepo = join(root, `r26-badname-${slug}`);
      cpSync(REPO_ROOT, badNameRepo, { recursive: true, filter: src => !['.git', 'node_modules', 'test', '.github'].includes(basename(src)) });
      writeFileSync(join(badNameRepo, 'src', badName), 'clean text payload\n', 'utf8');
      const scanRes = runPrivacyScan({ repoRoot: badNameRepo });
      assert.equal(scanRes.status, 'FAIL');
      assert.ok(scanRes.findings.some(f => f.rule === 'transcript-artifact' && f.file === `src/${badName}`));
      assert.throws(() => installPlugin({
        repoRoot: badNameRepo,
        targetDir: join(root, `r26-target-${slug}`),
        dataDir: join(root, `r26-data-${slug}`),
      }), /Refusing non-runtime file/);
    }

    const giRepo = join(root, 'r26-gitignore-repo');
    cpSync(REPO_ROOT, giRepo, { recursive: true, filter: src => !['.git', 'node_modules', 'test', '.github'].includes(basename(src)) });
    execFileSync('git', ['init'], { cwd: giRepo, stdio: 'pipe' });
    for (const ignoredName of ['notes.sqlite3', 'store.db3', 'backup.db.bak', 'dump.jsonl.bak']) {
      const chk = spawnSync('git', ['check-ignore', '--no-index', '-q', ignoredName], { cwd: giRepo });
      assert.equal(chk.status, 0, `Expected ${ignoredName} to be gitignored`);
    }
    assert.equal(spawnSync('git', ['check-ignore', '--no-index', '-q', 'notes.db.md'], { cwd: giRepo }).status, 1);
  });
});

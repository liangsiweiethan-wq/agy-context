import assert from 'node:assert/strict';
import { rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { listSessions, refreshSessionCatalog } from '../src/index/catalog.mjs';
import { closeDbQuietly, openIndexDb } from '../src/index/db.mjs';
import { syncConversationSteps } from '../src/index/sync.mjs';
import { searchTranscripts } from '../src/search/fts.mjs';
import { makeDualSandbox, writeTranscriptFile } from './helpers/sandbox.mjs';

describe('catalog discovery, subagent filtering & preferred-root isolation', () => {
  it('indexes >500 Desktop+CLI sessions without truncation, skips unchanged mtime/size, and cleans removed sessions', (t) => {
    const { desktopRoot, cliRoot, envOpts } = makeDualSandbox(t, 'agy-ctx-catsync-');
    const baseSec = 1_764_600_000;

    for (let i = 0; i < 310; i += 1) {
      writeTranscriptFile(
        desktopRoot,
        `desk-${String(i).padStart(4, '0')}`,
        'transcript_full.jsonl',
        [
          {
            step_index: 0,
            source: 'USER',
            type: 'USER_INPUT',
            created_at: '2026-12-01T10:00:00Z',
            content: `<USER_REQUEST>\nDesktop task ${i}\n</USER_REQUEST>`,
          },
        ],
        baseSec + i,
      );
    }
    for (let i = 0; i < 250; i += 1) {
      writeTranscriptFile(
        cliRoot,
        `cli-${String(i).padStart(4, '0')}`,
        'transcript.jsonl',
        [
          {
            step_index: 0,
            source: 'USER',
            type: 'USER_INPUT',
            created_at: '2026-12-01T11:00:00Z',
            content: `<USER_REQUEST>\nCLI task ${i}\n</USER_REQUEST>`,
          },
        ],
        baseSec + 500 + i,
      );
    }

    const { db } = openIndexDb(envOpts);
    try {
      const first = refreshSessionCatalog(db, envOpts);
      assert.equal(first.total_scanned, 560);
      assert.equal(first.added, 560);
      assert.equal(first.removed, 0);

      const second = refreshSessionCatalog(db, envOpts);
      assert.equal(second.total_scanned, 560);
      assert.equal(second.added, 0);
      assert.equal(second.updated, 0);
      assert.equal(second.removed, 0);

      syncConversationSteps(db, 'desk-0000', envOpts);
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE conversation_id = ?').get('desk-0000').cnt, 1);
      rmSync(join(desktopRoot, 'desk-0000'), { recursive: true, force: true });

      const third = refreshSessionCatalog(db, envOpts);
      assert.equal(third.removed, 1);
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM sessions WHERE conversation_id = ?').get('desk-0000').cnt, 0);
      assert.equal(db.prepare('SELECT COUNT(*) AS cnt FROM steps WHERE conversation_id = ?').get('desk-0000').cnt, 0);
    } finally {
      closeDbQuietly(db);
    }

    const cliList = listSessions({ source: 'cli', limit: 50, query: 'cli-0249' }, envOpts);
    assert.equal(cliList.ok, true);
    assert.equal(cliList.sessions.length, 1);
    assert.equal(cliList.sessions[0].conversation_id, 'cli-0249');
    assert.equal(cliList.sessions[0].source_root, 'cli');

    const earliestDesk = listSessions({ source: 'desktop', query: 'desk-0001' }, envOpts);
    assert.equal(earliestDesk.sessions.length, 1);
    assert.equal(earliestDesk.sessions[0].conversation_id, 'desk-0001');
  });

  it('filters promptless subagents by default while keeping long-banner sessions with user turns', (t) => {
    const { desktopRoot, envOpts } = makeDualSandbox(t, 'agy-ctx-subagent-');

    writeTranscriptFile(desktopRoot, 'conv-user-normal', 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: 'Normal user prompt' },
    ]);

    writeTranscriptFile(desktopRoot, 'conv-subagent-only', 'transcript_full.jsonl', [
      { step_index: 0, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', created_at: '2026-12-01T10:01:00Z', content: 'Worker boot prompt' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:05Z', content: 'Worker done' },
    ]);

    const bigHeadWithUser = [
      ...Array.from({ length: 12 }, (_, idx) => ({
        step_index: idx,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        created_at: '2026-12-01T10:02:00Z',
        content: `System banner ${idx} ${'x'.repeat(6500)}`,
      })),
      {
        step_index: 12,
        source: 'USER',
        type: 'USER_INPUT',
        created_at: '2026-12-01T10:02:10Z',
        content: '<USER_REQUEST>\nReal user turn in middle\n</USER_REQUEST>',
      },
      ...Array.from({ length: 5 }, (_, idx) => ({
        step_index: 13 + idx,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-01T10:02:20Z',
        content: `Tail planner response ${idx} ${'y'.repeat(4000)}`,
      })),
    ];
    writeTranscriptFile(desktopRoot, 'conv-middle-user', 'transcript_full.jsonl', bigHeadWithUser);

    const hidden = listSessions({ limit: 20 }, envOpts);
    const hiddenIds = hidden.sessions.map(s => s.conversation_id);
    assert.ok(hiddenIds.includes('conv-user-normal'));
    assert.ok(hiddenIds.includes('conv-middle-user'));
    assert.equal(hiddenIds.includes('conv-subagent-only'), false);

    const shown = listSessions({ limit: 20, include_subagents: true }, envOpts);
    const subRow = shown.sessions.find(s => s.conversation_id === 'conv-subagent-only');
    assert.ok(subRow);
    assert.equal(subRow.is_subagent, true);
  });

  it('preserves rows on ENOENT/partial scans, protects preferred desktop root, and scopes explicit source="cli"', (t) => {
    const { desktopRoot, cliRoot, envOpts } = makeDualSandbox(t, 'agy-ctx-cat-guard-');
    const { db } = openIndexDb(envOpts);
    try {
      writeTranscriptFile(cliRoot, 'cli-keep', 'transcript.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T11:00:00Z', content: 'Keep across missing cli root' },
      ]);
      const fullCat = refreshSessionCatalog(db, envOpts);
      assert.equal(fullCat.partial, false);
      assert.ok(db.prepare('SELECT conversation_id FROM sessions WHERE conversation_id = ?').get('cli-keep'));

      rmSync(cliRoot, { recursive: true, force: true });
      refreshSessionCatalog(db, envOpts);
      assert.ok(db.prepare('SELECT conversation_id FROM sessions WHERE conversation_id = ?').get('cli-keep'));

      writeTranscriptFile(cliRoot, 'cli-new-partial', 'transcript.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T12:00:00Z', content: 'Should wait for full scan' },
      ]);
      const partialCat = refreshSessionCatalog(db, { ...envOpts, deadlineAt: 0 });
      assert.equal(partialCat.partial, true);
      assert.ok(db.prepare('SELECT conversation_id FROM sessions WHERE conversation_id = ?').get('cli-keep'));
      assert.equal(db.prepare('SELECT conversation_id FROM sessions WHERE conversation_id = ?').get('cli-new-partial'), undefined);

      const finalCat = refreshSessionCatalog(db, envOpts);
      assert.equal(finalCat.partial, false);
      assert.ok(db.prepare('SELECT conversation_id FROM sessions WHERE conversation_id = ?').get('cli-new-partial'));

      writeTranscriptFile(desktopRoot, 'shared-r5-scope', 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>\nDesktop cached prompt\n</USER_REQUEST>' },
      ]);
      writeTranscriptFile(cliRoot, 'shared-r5-scope', 'transcript.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T11:00:00Z', content: '<USER_REQUEST>\nCLI scoped prompt\n</USER_REQUEST>' },
      ]);
      const listAll1 = listSessions({ source: 'all' }, envOpts);
      assert.equal(listAll1.sessions.find(s => s.conversation_id === 'shared-r5-scope')?.source_root, 'desktop');

      const listCli = listSessions({ source: 'cli' }, envOpts);
      const cliHit = listCli.sessions.find(s => s.conversation_id === 'shared-r5-scope');
      assert.equal(cliHit?.source_root, 'cli');
      assert.ok(cliHit?.first_prompt.includes('CLI scoped prompt'));

      const listAll2 = listSessions({ source: 'all' }, envOpts);
      assert.equal(listAll2.sessions.find(s => s.conversation_id === 'shared-r5-scope')?.source_root, 'desktop');

      writeTranscriptFile(desktopRoot, 'shared-pref', 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: '<USER_REQUEST>\nDesktop authoritative\n</USER_REQUEST>' },
      ]);
      writeTranscriptFile(cliRoot, 'shared-pref', 'transcript.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T09:00:00Z', content: '<USER_REQUEST>\nCLI lower priority\n</USER_REQUEST>' },
      ]);
      refreshSessionCatalog(db, envOpts);
      syncConversationSteps(db, 'shared-pref', envOpts);
      assert.equal(db.prepare('SELECT source_root FROM sessions WHERE conversation_id = ?').get('shared-pref').source_root, 'desktop');

      rmSync(desktopRoot, { recursive: true, force: true });
      refreshSessionCatalog(db, envOpts);
      const preservedRow = db.prepare('SELECT source_root, first_prompt FROM sessions WHERE conversation_id = ?').get('shared-pref');
      assert.equal(preservedRow.source_root, 'desktop');
      assert.ok(preservedRow.first_prompt.includes('Desktop authoritative'));
      const preservedStep = db.prepare('SELECT raw_text FROM steps WHERE conversation_id = ? AND step_index = 0').get('shared-pref');
      assert.ok(preservedStep.raw_text.includes('Desktop authoritative'));
    } finally {
      closeDbQuietly(db);
    }
  });

  it('enforces grow-rewrite reset, deadline budget, and catalog-first mtime-preserving rewrite refresh', async (t) => {
    const { desktopRoot, envOpts } = makeDualSandbox(t, 'agy-ctx-cat-r25-');
    const fixedSec = 1_764_700_000;

    const { db } = openIndexDb(envOpts);
    try {
      const rwCid = 'r25-grow-rewrite-cat';
      const rwPath = writeTranscriptFile(desktopRoot, rwCid, 'transcript_full.jsonl', [
        { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T08:00:00Z', content: '<USER_REQUEST>\nOld prompt alpha /opt/old-work/stale-repo\n</USER_REQUEST>' },
      ], fixedSec + 10);
      syncConversationSteps(db, rwCid, envOpts);
      writeFileSync(rwPath, [
        JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-02T08:00:00Z', content: `<USER_REQUEST>\nFresh prompt beta /opt/new-work/fresh-repo ${'Z'.repeat(160)}\n</USER_REQUEST>` }),
      ].join('\n') + '\n', 'utf8');
      refreshSessionCatalog(db, envOpts);
      const sessRow = db.prepare('SELECT first_prompt, workspaces_json, indexed_steps FROM sessions WHERE conversation_id = ?').get(rwCid);
      assert.equal(sessRow.indexed_steps, 0);
      assert.ok(sessRow.first_prompt.includes('Fresh prompt beta'));
      assert.equal(sessRow.first_prompt.includes('Old prompt alpha'), false);
      assert.equal(sessRow.workspaces_json.includes('stale-repo'), false);
    } finally {
      closeDbQuietly(db);
    }

    const timedSessions = listSessions({}, { ...envOpts, deadlineAt: 0 });
    assert.equal(timedSessions.ok, true);
    assert.equal(timedSessions.partial, true);

    const catCid = 'r26-cat-same-size-mtime';
    const catPath = writeTranscriptFile(desktopRoot, catCid, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T08:00:00Z', content: '<USER_REQUEST>\nCatAlphaPrompt /opt/r26-old-ws/projA/app.mjs\n</USER_REQUEST>' },
    ], fixedSec);
    assert.ok(listSessions({}, envOpts).sessions.find(s => s.conversation_id === catCid));
    const stCat = statSync(catPath);
    writeTranscriptFile(desktopRoot, catCid, 'transcript_full.jsonl', [
      { step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T08:00:00Z', content: '<USER_REQUEST>\nCatOmegaPrompt /opt/r26-new-ws/projA/app.mjs\n</USER_REQUEST>' },
    ], fixedSec);
    utimesSync(catPath, stCat.atime, stCat.mtime);
    assert.equal(statSync(catPath).size, stCat.size);

    const refreshedCat = listSessions({}, envOpts).sessions.find(s => s.conversation_id === catCid);
    assert.ok(refreshedCat.first_prompt.includes('CatOmegaPrompt'));
    assert.equal(refreshedCat.workspaces.some(w => w.includes('r26-new-ws')), true);
    assert.equal(refreshedCat.workspaces.some(w => w.includes('r26-old-ws')), false);

    const oldWsSearch = await searchTranscripts({ conversation_id: '*', workspace: 'r26-old-ws', query: 'CatOmegaPrompt' }, envOpts);
    assert.equal(oldWsSearch.hits.length, 0);
    const newWsSearch = await searchTranscripts({ conversation_id: '*', workspace: 'r26-new-ws', query: 'CatOmegaPrompt' }, envOpts);
    assert.equal(newWsSearch.hits.length, 1);
  });
});

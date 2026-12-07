import assert from 'node:assert/strict';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import {
  cleanUserPromptText,
  computeIsNoise,
  deprioritizeBareHome,
  extractReferencedFiles,
  extractWorkspacesFromMetadata,
  extractWorkspacesFromRecords,
  isBareHomeDir,
  normalizeWorkspaceCandidate,
} from '../src/core/clean.mjs';
import { normalizeStepRecord, parseJsonlBuffer, parseJsonlFd, readHeadAndTailMeta } from '../src/core/jsonl.mjs';

describe('clean & workspace extraction contracts', () => {
  it('strips outer XML wrappers, USER_SETTINGS_CHANGE, and trailing harness SYSTEM_MESSAGE while keeping literal inner XML', () => {
    const wrapped = [
      '<ADDITIONAL_METADATA>',
      'Active Workspaces: /srv/projects/demo',
      '</ADDITIONAL_METADATA>',
      '<USER_SETTINGS>',
      'outer_user_setting=secret_outer_cfg',
      '</USER_SETTINGS>',
      '<CONTEXT_SUMMARY>',
      'outer_summary_noise '.repeat(900),
      '</CONTEXT_SUMMARY>',
      '<USER_REQUEST>',
      'Fix TARGET_AFTER_SUMMARY and keep <USER_SETTINGS>inner_literal_cfg</USER_SETTINGS> and <SYSTEM_MESSAGE>literal_inside</SYSTEM_MESSAGE>.',
      '</USER_REQUEST>',
      '<USER_SETTINGS_CHANGE>',
      'Model changed to X',
      '</USER_SETTINGS_CHANGE>',
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system.',
      '',
      '<SYSTEM_MESSAGE>',
      'Subagent timeout notice',
      '</SYSTEM_MESSAGE>',
    ].join('\n');

    const cleaned = cleanUserPromptText(wrapped);
    assert.equal(cleaned.includes('secret_outer_cfg'), false);
    assert.equal(cleaned.includes('outer_summary_noise'), false);
    assert.equal(cleaned.includes('Model changed to X'), false);
    assert.equal(cleaned.includes('Subagent timeout notice'), false);
    assert.ok(cleaned.includes('TARGET_AFTER_SUMMARY'));
    assert.ok(cleaned.includes('<USER_SETTINGS>inner_literal_cfg</USER_SETTINGS>'));
    assert.ok(cleaned.includes('<SYSTEM_MESSAGE>literal_inside</SYSTEM_MESSAGE>'));

    // Literal SYSTEM_MESSAGE without harness preamble must NOT be stripped
    const literalOutside = 'Check <SYSTEM_MESSAGE>keep this block</SYSTEM_MESSAGE> carefully.';
    assert.equal(cleanUserPromptText(literalOutside), literalOutside);

    // Unclosed leading <USER_REQUEST> preserves trailing text
    assert.equal(
      cleanUserPromptText('<USER_REQUEST>\nTruncated prompt body without closing tag'),
      'Truncated prompt body without closing tag',
    );

    // Nested literal <USER_REQUEST> inside outer <USER_REQUEST> stays intact
    const nestedReq =
      '<CONTEXT_SUMMARY>\ndrop_outer_summary\n</CONTEXT_SUMMARY>\n' +
      '<USER_REQUEST>\nSample:\n<USER_REQUEST>inner_request_body</USER_REQUEST>\nKeep AFTER_INNER.\n</USER_REQUEST>';
    const cleanedNested = cleanUserPromptText(nestedReq);
    assert.equal(cleanedNested.includes('drop_outer_summary'), false);
    assert.ok(cleanedNested.includes('<USER_REQUEST>inner_request_body</USER_REQUEST>'));
    assert.ok(cleanedNested.includes('AFTER_INNER'));

    // Unpaired preamble followed by prose and later valid preamble + SYSTEM_MESSAGE
    const doublePreamble = [
      'Literal preamble The following is a <SYSTEM_MESSAGE> not actually sent by the user.',
      'Important multi-line user question kept safe.',
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user. Notice.',
      '<SYSTEM_MESSAGE>',
      'Outer system wrapper',
      '<SYSTEM_MESSAGE>Inner nested system wrapper</SYSTEM_MESSAGE>',
      'Trailing injected text /srv/nested-evil',
      '</SYSTEM_MESSAGE>',
    ].join('\n');
    const cleanedDouble = cleanUserPromptText(doublePreamble);
    assert.ok(cleanedDouble.includes('Important multi-line user question kept safe.'));
    assert.equal(cleanedDouble.includes('/srv/nested-evil'), false);

    // Same-line double preamble preserves user prose in between
    const sameLineDouble =
      'Literal The following is a <SYSTEM_MESSAGE> not actually sent by the user. Keep these words. ' +
      'The following is a <SYSTEM_MESSAGE> not actually sent by the user. Notice.\n' +
      '<SYSTEM_MESSAGE>\nTrailing injected system block\n</SYSTEM_MESSAGE>';
    const cleanedSameLine = cleanUserPromptText(sameLineDouble);
    assert.ok(cleanedSameLine.includes('Keep these words.'));
    assert.equal(cleanedSameLine.includes('Trailing injected system block'), false);
  });

  it('retains raw_text up to 16000 chars and cleaned fts_text cleanly in normalizeStepRecord', () => {
    const hugeSummary = 'summary_boilerplate_padding '.repeat(700);
    const content =
      `<CONTEXT_SUMMARY>\n${hugeSummary}\n</CONTEXT_SUMMARY>\n` +
      `<USER_REQUEST>\nVerify TARGET_BODY after huge summary.\n</USER_REQUEST>`;
    const norm = normalizeStepRecord({
      step_index: 0,
      source: 'USER',
      type: 'USER_INPUT',
      created_at: '2026-12-01T10:00:00Z',
      content,
    });
    assert.ok(norm.raw_text.includes('<CONTEXT_SUMMARY>'));
    assert.ok(norm.raw_text.length <= 16000);
    assert.equal(norm.fts_text.includes('summary_boilerplate_padding'), false);
    assert.ok(norm.fts_text.includes('TARGET_BODY'));
    assert.ok(norm.preview_text.includes('TARGET_BODY'));

    const genericLong = normalizeStepRecord({
      step_index: 1,
      source: 'TOOL',
      type: 'GENERIC',
      created_at: '2026-12-01T10:00:01Z',
      content: `${'A'.repeat(2000)}${'B'.repeat(2000)}`,
    });
    assert.ok(genericLong.raw_text.length <= 2600);
  });

  it('flags SYSTEM_MESSAGE, CHECKPOINT, and anchored rehydration markers as is_noise without false positives', () => {
    assert.equal(computeIsNoise('SYSTEM_MESSAGE', 'SYSTEM', 'banner'), 1);
    assert.equal(computeIsNoise('CHECKPOINT', 'SYSTEM', 'cp'), 1);
    assert.equal(computeIsNoise('GENERIC', 'TOOL', '  [AGY-CONTEXT REHYDRATE v2 | checkpoint=5]'), 1);
    assert.equal(computeIsNoise('GENERIC', 'TOOL', '  [AGY-CONTEXT-GUARD REHYDRATE v1]'), 1);
    assert.equal(computeIsNoise('GENERIC', 'TOOL', '<CONTEXT_SUMMARY>abc</CONTEXT_SUMMARY>'), 1);
    assert.equal(computeIsNoise('GENERIC', 'TOOL', '# Resuming from a compaction\n...'), 1);

    assert.equal(
      computeIsNoise('GENERIC', 'TOOL', 'Reading code:\nconst tag = "<CONTEXT_SUMMARY>";\n// # Resuming from a compaction'),
      0,
    );
    assert.equal(
      computeIsNoise('PLANNER_RESPONSE', 'MODEL', 'Discussed <CONTEXT_SUMMARY> in docs.'),
      0,
    );
    assert.equal(computeIsNoise('USER_INPUT', 'USER', '<USER_REQUEST>hello</USER_REQUEST>'), 0);
  });

  it('extracts referenced files cleanly and filters internal skill/cache paths while deprioritizing bare home', () => {
    const files = extractReferencedFiles({
      tool_calls: [
        { name: 'edit_file', args: { TargetFile: 'src/core/paths.mjs' } },
        { name: 'read_file', args: JSON.stringify({ Path: '/srv/projects/app/index.mjs' }) },
        { name: 'read_url_content', args: { Url: 'https://example.com/docs/guide' } },
      ],
    });
    assert.ok(files.includes('src/core/paths.mjs'));
    assert.ok(files.includes('/srv/projects/app/index.mjs'));
    assert.equal(files.some(f => f.startsWith('https://')), false);

    const demoHome = ['', 'Users', 'demo'].join('/');
    const realProject = ['', 'Users', 'demo', 'projects', 'real-app'].join('/');
    const skillPath = ['', 'Users', 'demo', '.gemini', 'config', 'skills', 'my-skill', 'SKILL.md'].join('/');
    const cachePath = ['', 'Users', 'demo', '.gemini', 'cache', 'obj'].join('/');
    const agentsSkill = ['', 'Users', 'demo', '.agents', 'skills', 'review', 'SKILL.md'].join('/');
    const intraProjectAgents = `${realProject}/.agents/skills/helper/SKILL.md`;
    const intraProjectVenv = `${realProject}/.venv/lib/python/mod.py`;

    assert.equal(isBareHomeDir(demoHome, demoHome), true);
    assert.equal(isBareHomeDir(realProject, demoHome), false);
    assert.equal(normalizeWorkspaceCandidate(skillPath), null);
    assert.equal(normalizeWorkspaceCandidate(cachePath), null);
    assert.equal(normalizeWorkspaceCandidate(agentsSkill), null);
    assert.equal(normalizeWorkspaceCandidate(intraProjectAgents), realProject);
    assert.equal(normalizeWorkspaceCandidate(intraProjectVenv), realProject);

    const deprioritized = deprioritizeBareHome([demoHome, realProject], 5);
    assert.deepEqual(deprioritized, [realProject]);

    const fromMeta = extractWorkspacesFromMetadata(
      `Active Workspaces: ${demoHome}, ${realProject}, ${skillPath}`,
    );
    assert.ok(fromMeta.includes(realProject));
    assert.equal(fromMeta.some(w => w.includes('.gemini/config/skills')), false);

    const fromRecs = extractWorkspacesFromRecords([
      {
        type: 'USER_INPUT',
        workspaces: ['.agents/skills/tool', '.gemini/cache/abc', realProject],
        content: `<ADDITIONAL_METADATA>Active Workspaces: ${demoHome}, ${realProject}</ADDITIONAL_METADATA>\n<USER_REQUEST>hi</USER_REQUEST>`,
      },
    ]);
    assert.ok(fromRecs.includes(realProject));
    assert.equal(fromRecs.some(w => w.includes('.agents/skills')), false);
    assert.equal(fromRecs.some(w => w.includes('.gemini/cache')), false);
  });

  it('parses JSONL buffers/fds safely across multi-byte UTF-8 chunks, holds back partial tails, and handles expired deadlines', (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-ctx-jsonl-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));

    const line1 = JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', content: '中文预算测试片段' });
    const line2 = '{"step_index":1,"source":"USER","type":"USER_INPUT","content":"incomplete';
    const bufRes = parseJsonlBuffer(Buffer.from(`${line1}\n${line2}`, 'utf8'), 0);
    assert.equal(bufRes.records.length, 1);
    assert.equal(bufRes.next_byte_offset, Buffer.byteLength(`${line1}\n`, 'utf8'));

    // Multi-byte UTF-8 chunk boundary split via chunk_bytes: 11 and cooperative deadlineAt
    const jsonlPath = join(dir, 'utf8.jsonl');
    const row0 = JSON.stringify({ step_index: 0, source: 'USER', type: 'USER_INPUT', created_at: '2026-12-01T10:00:00Z', content: '多字节中文切片测试' });
    const row1 = JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', created_at: '2026-12-01T10:01:00Z', content: '第二行内容' });
    writeFileSync(jsonlPath, `${row0}\n${row1}\n`, 'utf8');
    const size = statSync(jsonlPath).size;

    const fd = openSync(jsonlPath, 'r');
    try {
      const seen = [];
      const res = parseJsonlFd(fd, 0, size, rec => { seen.push(rec); }, { chunkBytes: 11 });
      assert.equal(res.timed_out, false);
      assert.equal(res.processed_lines, 2);
      assert.equal(seen[0].raw_text, '多字节中文切片测试');
      assert.equal(seen[1].raw_text, '第二行内容');

      const expired = parseJsonlFd(fd, 0, size, () => {}, { deadlineAt: Date.now() - 1 });
      assert.equal(expired.timed_out, true);
      assert.equal(expired.next_byte_offset, 0);

      const meta = readHeadAndTailMeta(fd, size, statSync(jsonlPath, { bigint: true }).mtimeNs, Infinity);
      assert.equal(meta.has_user_input, true);
      assert.equal(meta.is_subagent, false);
      assert.equal(meta.approx_steps, 2);
    } finally {
      closeSync(fd);
    }
  });
});

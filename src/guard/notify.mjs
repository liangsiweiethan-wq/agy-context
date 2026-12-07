import { spawn } from 'node:child_process';

export const COMPACTION_NEW_SESSION_THRESHOLD = 2;

export function buildMultiCompactionNotice(compactionCount) {
  if (compactionCount < COMPACTION_NEW_SESSION_THRESHOLD) return '';
  return ` 本会话已连续压缩 ${compactionCount} 次，建议先落盘进度后新开会话，避免上下文持续稀释。`;
}

export function buildSweetSpotStopPrompt(activeTokens) {
  const k = Math.max(150, Math.round((Number(activeTokens) || 150_000) / 1000));
  return [
    `[AGY-CONTEXT WATERMARK | active_tokens=~${k}k | compactions=0]`,
    '当前上下文已进入 150k+ 缓存甜点区边界。为锁住前缀缓存命中率并防止长对话劣化：请收尾当前最小动作，在当前回复中汇总进度/改动路径/验证结果与待办（仅当当前任务允许写入时落盘）并停手，建议用户新开会话或执行 `/compact 保留当前目标、关键约束、已改文件路径与待办`（本提示仅在首次跨过 150k 且未压缩前触发一次）。',
  ].join('\n');
}

export const WATERMARK_TIERS = [
  {
    tier: 1,
    threshold: 150_000,
    buildNotice: (tokens, compactionCount = 0) => ({
      subtitle: `上下文水位 ${Math.round(tokens / 1000)}k (150k 档)`,
      body: `已超过 150k 缓存稳定甜点区，长任务建议阶段性落盘文档。${buildMultiCompactionNotice(compactionCount)}`,
    }),
  },
  {
    tier: 2,
    threshold: 280_000,
    buildNotice: (tokens, compactionCount = 0) => ({
      subtitle: `上下文水位 ${Math.round(tokens / 1000)}k (280k 档)`,
      body: `已进入高缓存失配区，建议先落盘进度后新开窗口，或主动执行 /compact。${buildMultiCompactionNotice(compactionCount)}`,
    }),
  },
  {
    tier: 3,
    threshold: 400_000,
    buildNotice: (tokens, compactionCount = 0) => ({
      subtitle: `上下文水位 ${Math.round(tokens / 1000)}k (400k 档)`,
      body: `逼近 ~512k 自动压缩阈值，强烈建议立即 /compact 或落盘后新开会话。${buildMultiCompactionNotice(compactionCount)}`,
    }),
  },
];

/**
 * Send a non-blocking macOS desktop notification via detached osascript.
 * Suppressed off-macOS, in tests, for antigravity-cli sessions, or when AGY_CONTEXT_NO_NOTIFY=1.
 */
export function sendDesktopNotice(title, subtitle, body, env = process.env, opts = {}) {
  try {
    if (process.platform !== 'darwin') return false;
    const activeEnv = env && typeof env === 'object' ? env : process.env;
    if (activeEnv.AGY_CONTEXT_NO_NOTIFY === '1' || Boolean(activeEnv.NODE_TEST_CONTEXT)) {
      return false;
    }
    const transcriptPath =
      typeof opts?.transcript_path === 'string'
        ? opts.transcript_path
        : typeof opts?.transcriptPath === 'string'
          ? opts.transcriptPath
          : '';
    if (/[\\/]antigravity-cli[\\/]/i.test(transcriptPath)) {
      return false;
    }

    const spawnFn = typeof opts?.spawnImpl === 'function' ? opts.spawnImpl : spawn;
    const child = spawnFn(
      '/usr/bin/osascript',
      [
        '-e',
        'on run {t, s, m}',
        '-e',
        'display notification m with title t subtitle s',
        '-e',
        'end run',
        '--',
        String(title || 'agy-context'),
        String(subtitle || ''),
        String(body || ''),
      ],
      { detached: true, stdio: 'ignore' },
    );
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

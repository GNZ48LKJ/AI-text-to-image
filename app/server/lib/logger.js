/**
 * 结构化 JSON 日志：一行一条，带 request_id，便于对接任意日志采集。
 * 不记录提示词正文、图片内容、密钥。
 */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

export function createLogger(level = 'info', base = {}) {
  const min = LEVELS[level] ?? LEVELS.info;

  const emit = (lvl, msg, extra) => {
    if ((LEVELS[lvl] ?? 20) < min) return;
    const rec = { ts: new Date().toISOString(), level: lvl, msg, ...base };
    if (extra && typeof extra === 'object') {
      for (const [k, v] of Object.entries(extra)) {
        if (v === undefined) continue;
        rec[k] = v instanceof Error ? { name: v.name, message: v.message } : v;
      }
    }
    process.stdout.write(`${JSON.stringify(rec)}\n`);
  };

  return {
    debug: (msg, extra) => emit('debug', msg, extra),
    info: (msg, extra) => emit('info', msg, extra),
    warn: (msg, extra) => emit('warn', msg, extra),
    error: (msg, extra) => emit('error', msg, extra),
    child: (extra) => createLogger(level, { ...base, ...extra }),
  };
}
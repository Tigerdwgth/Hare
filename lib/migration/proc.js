// lib/migration/proc.js
// 迁移用的子进程封装：一律异步 execFile + 超时（daemon 的事件循环还要转终端输出，不能 spawnSync 卡住它，
// LESSONS_LEARNED「2026-11-19 性能实测」）。永不 reject，调用方按 code / error 判。
const { execFile } = require('node:child_process');

const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ cwd?: string, env?: object, timeout?: number, maxBuffer?: number, encoding?: string }} [opts]
 * @returns {Promise<{ code: number|null, stdout: string|Buffer, stderr: string, error: Error|null }>}
 *   code：进程退出码（命令不存在 / 被超时杀掉时为 null，error 说明原因）
 */
function run(cmd, args, { cwd, env, timeout = DEFAULT_TIMEOUT_MS, maxBuffer = 64 * 1024 * 1024, encoding = 'utf8' } = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, env, timeout, killSignal: 'SIGKILL', windowsHide: true, maxBuffer, encoding }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : null) : 0;
      resolve({ code, stdout: stdout ?? '', stderr: String(stderr || ''), error: error || null });
    });
  });
}

/** 失败时的人读原因：stderr 第一行非空文字，没有就用错误信息。 */
function failText(r) {
  const line = `${r.stderr || ''}\n${typeof r.stdout === 'string' ? r.stdout : ''}`.split('\n').map(l => l.trim()).find(Boolean);
  if (line) return line.slice(0, 500);
  if (r.error?.killed) return '超时';
  return r.error?.message || `退出码 ${r.code}`;
}

/** 跑一条命令，非 0 退出就抛错（带上 what 与原因）。 */
async function mustRun(what, cmd, args, opts) {
  const r = await run(cmd, args, opts);
  if (r.code !== 0) throw new Error(`${what} 失败：${failText(r)}`);
  return r;
}

module.exports = { run, mustRun, failText, DEFAULT_TIMEOUT_MS };

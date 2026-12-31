// lib/daemon-pid.mts
// daemon 的 pid 文件：读、写、删，以及凭它判断 daemon 在不在跑、把它停掉。
// 单独成模块：`hare upgrade` 要用这些，又不能加载 daemon.js 那一整条依赖链 —— 损坏的可能正是那里面的文件，
// 一加载就退出的话，重装就修不了它。所以这里只依赖 paths.js。
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import paths from './paths.js';

// pid 文件里写的标记。老版本写的是一个裸 PID，读的时候两种都要认。
const PID_MARKER = 'hare-daemon';

export interface PidEntry {
  pid: number;
  cmd: string | null;
  startedAt: number | null;
}

/** pid 文件内容：新格式是 JSON，老格式是裸数字。 */
export function readPidFile(): PidEntry | null {
  const pidPath = paths.getPidPath();
  if (!fs.existsSync(pidPath)) return null;
  const raw = fs.readFileSync(pidPath, 'utf-8').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (Number.isInteger(parsed?.pid)) return parsed;
  } catch { /* 老格式 */ }
  const pid = parseInt(raw, 10);
  return Number.isInteger(pid) ? { pid, cmd: null, startedAt: null } : null;
}

/**
 * 这个 PID 是不是真的 daemon。
 *
 * 光 `process.kill(pid, 0)` 不够：2026-07-30 那次事故就是手动跑的前台进程占住了
 * pid 文件，launchd 每次拉起新实例都判「已在运行」直接退出，真正的 ws-client 从没启动。
 * PID 会被系统复用，所以要看这个进程的命令行到底是不是我们。
 */
export function processLooksLikeDaemon(pid: number): boolean {
  try {
    const cmd = execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim();
    if (!cmd) return false;
    return cmd.includes('cli.js') && cmd.includes('--daemon');
  } catch {
    // 拿不到命令行（ps 不可用 / 不是自己的进程）时不下「不是 daemon」的结论，
    // 退回「PID 活着就算在跑」—— 误判成没在跑会导致同机起两个 ws-client。
    return true;
  }
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

export function isRunning(): boolean {
  const entry = readPidFile();
  if (!entry) return false;
  if (!alive(entry.pid)) {
    try { fs.unlinkSync(paths.getPidPath()); } catch {}
    return false;
  }
  if (processLooksLikeDaemon(entry.pid)) return true;
  // PID 活着但不是 daemon（被复用/被别的进程占住）：清掉陈旧的 pid 文件，让托管者能拉起来
  try { fs.unlinkSync(paths.getPidPath()); } catch {}
  return false;
}

export function writePid(): void {
  fs.mkdirSync(paths.getBaseDir(), { recursive: true });
  fs.writeFileSync(
    paths.getPidPath(),
    JSON.stringify({ pid: process.pid, cmd: PID_MARKER, startedAt: Date.now() }),
    'utf-8'
  );
}

/** 删掉 pid 文件，但只在里面还是这个进程时：停下来的旧 daemon 退得慢，这时文件里可能已经是新起的那个。 */
export function removePid(expectedPid: number = process.pid): void {
  try {
    if (readPidFile()?.pid === expectedPid) fs.unlinkSync(paths.getPidPath());
  } catch { /* stop 的那一侧和退出的 daemon 会同时来删：另一边先删掉了 */ }
}

export function stopDaemon(): boolean {
  const entry = readPidFile();
  if (!entry) {
    console.log('守护进程未运行');
    return false;
  }
  const pid = entry.pid;
  // 发信号前先确认这个 PID 还是 daemon：daemon 崩溃时 pid 文件留在原地，
  // PID 被系统复用给别的进程后，直接 SIGTERM 会杀掉不相干的进程（判据同 isRunning）。
  if (!isRunning()) {
    console.log('守护进程已停止（进程不存在或 PID 已被别的进程复用）');
    return false;
  }
  process.kill(pid, 'SIGTERM');
  removePid(pid);
  console.log(`守护进程已停止 (PID: ${pid})`);
  return true;
}

/** 停掉在跑的 daemon，等它真的退出（最多 10 秒）。返回它的 pid；没在跑返回 null。 */
export async function stopDaemonAndWait(): Promise<number | null> {
  if (!isRunning()) return null;
  const pid = (readPidFile() as PidEntry).pid;   // stopDaemon 会删掉 pid 文件
  stopDaemon();
  // 退出了却没人回收的也占着 PID（容器的 1 号进程是 sleep 之类时），那时命令行已经不是 daemon 了
  for (let i = 0; i < 100 && alive(pid) && processLooksLikeDaemon(pid); i += 1) await new Promise((r) => { setTimeout(r, 100); });
  return pid;
}

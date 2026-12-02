// lib/terminal/proc.mts
// 按 pid 查进程信息：终端前台进程组、命令名、当前目录。zmx 后端用它补齐 tmux 用格式串就能拿到的那几项
// （pane_current_command / pane_current_path 取的都是**前台进程组**的，这里对齐同一语义）。
//
// 一次调用查一批 pid（一个会话列表只起一次 ps / lsof），全部带超时；查不到的 pid 不出现在结果里。
//   前台进程组：`ps -o pid=,tpgid=,tty=`（macOS / Linux 同一写法）
//   命令名：    `ps -o pid=,comm=`，取路径最后一段，去掉登录 shell 的前导 `-`
//   当前目录：  Linux 读 /proc/<pid>/cwd；macOS 用 `lsof -a -p <pids> -d cwd -Fpn`
//               （-b -w：不做会被 NFS 挂载卡住的 stat）
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const TIMEOUT_MS = 3000;
const MAX_DEPTH = 64;

export interface Foreground {
  /** 终端前台进程组（= 组长的 pid）；没有控制终端时为 0。 */
  tpgid: number;
  /** 终端设备名（ttys012 / pts/3）；没有时为空串。 */
  tty: string;
}

function uniquePids(pids: readonly number[]): number[] {
  return [...new Set(pids)].filter((p) => Number.isInteger(p) && p > 0);
}

function ps(columns: string, pids: readonly number[]): string {
  const list = uniquePids(pids);
  if (!list.length) return '';
  const r = spawnSync('ps', ['-o', columns, '-p', list.join(',')], { encoding: 'utf8', timeout: TIMEOUT_MS });
  return r.stdout || '';
}

/** 每个 pid 所在终端的前台进程组与设备名。 */
export function foregroundOf(pids: readonly number[]): Map<number, Foreground> {
  const out = new Map<number, Foreground>();
  for (const line of ps('pid=,tpgid=,tty=', pids).split('\n')) {
    const [pid, tpgid, tty] = line.trim().split(/\s+/);
    if (Number(pid) > 0) out.set(Number(pid), { tpgid: Number(tpgid) || 0, tty: tty && tty !== '??' && tty !== '?' ? tty : '' });
  }
  return out;
}

function psColumn(column: string, pids: readonly number[]): Map<number, string> {
  const out = new Map<number, string>();
  for (const line of ps(`pid=,${column}=`, pids).split('\n')) {
    const m = /^\s*(\d+)\s+(.*\S)\s*$/.exec(line);
    if (m) out.set(Number(m[1]), m[2] as string);
  }
  return out;
}

/**
 * ps 的 comm → 命令名：路径取最后一段，登录 shell 的前导 `-` 去掉（与 tmux 的 pane_current_command 同形）。
 * Linux 上 comm 其实是主线程的名字：新版 Node 把主线程命名为 MainThread，于是所有 node 进程的 comm 都是它 ——
 * 这时改用可执行文件的名字（/proc/<pid>/exe）。别的进程不这样做：claude 的可执行文件名是版本号，comm 才是 claude。
 */
function commandName(pid: number, comm: string): string {
  const name = (comm.split('/').pop() as string).replace(/^-/, '');
  if (process.platform !== 'linux' || (name !== 'MainThread' && name !== 'node-MainThread')) return name;
  try { return fs.readlinkSync(`/proc/${pid}/exe`).split('/').pop() as string; } catch { return name; }
}

/** pid → 命令名（见 commandName）。 */
export function commandOf(pids: readonly number[]): Map<number, string> {
  const out = new Map<number, string>();
  for (const [pid, comm] of psColumn('comm', pids)) out.set(pid, commandName(pid, comm));
  return out;
}

const SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'tcsh', 'csh', 'nu', 'login']);

/** 命令名是不是 shell（路径取最后一段，登录 shell 的前导 `-` 去掉）。 */
export function isShellName(command: unknown): boolean {
  return SHELL_NAMES.has(String(command || '').replace(/^-/, '').split('/').pop() as string);
}

interface ProcessRow { pid: number; ppid: number; pgid: number; command: string }

/** 全部进程的 pid / ppid / pgid / 命令名（一次 ps）。 */
export function processRows(): ProcessRow[] {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,comm='], { encoding: 'utf8', timeout: TIMEOUT_MS });
  const rows: ProcessRow[] = [];
  for (const line of (r.stdout || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*\S)\s*$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), command: commandName(Number(m[1]), m[4] as string) });
  }
  return rows;
}

/**
 * 前台进程组里「实际在跑的命令」：组长不是 shell 就是组长；组长是 shell 时，看它在**同一个进程组**里的子进程。
 *
 * 为什么要往下看：Hare 起 agent 用的是 `bash -l -c '…; claude …; exec <shell> -l'`。非交互的 bash 不做作业控制，
 * claude 是它同组的子进程，前台进程组的组长仍是 bash。Linux 上 tmux 的 pane_current_command 取的就是组长，
 * 于是报 bash（macOS 的 tmux 报的是 claude），投递门控把正在跑 agent 的会话当成了 shell（not_agent）。
 * 交互式 shell 停在提示符时组里只有它自己；它起的前台作业另开进程组（那时组长就是作业本身），所以不会误判。
 * 子进程也是 shell（`bash -c "bash -c '…'"`）时继续往下，直到出现不是 shell 的子进程或没有子进程为止。
 * @returns 组长 pid → 命令名；查不到的 pid 不在结果里
 */
export function foregroundCommands(leaders: readonly number[], rows: readonly ProcessRow[] = processRows()): Map<number, string> {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const out = new Map<number, string>();
  for (const leader of uniquePids(leaders)) {
    let cur = byPid.get(leader);
    if (!cur) continue;
    for (let depth = 0; depth < MAX_DEPTH && isShellName(cur.command); depth++) {
      const parent: ProcessRow = cur;
      const children = rows.filter((row) => row.ppid === parent.pid && row.pgid === parent.pgid).sort((a, b) => a.pid - b.pid);
      const next = children.find((row) => !isShellName(row.command)) || children[0];
      if (!next) break;
      cur = next;
    }
    out.set(leader, cur.command);
  }
  return out;
}

/** 某个进程所在终端的前台在跑的命令（见 foregroundCommands）；进程已经不在时为空串。 */
export function foregroundCommandOf(pid: number): string {
  const tpgid = foregroundOf([pid]).get(pid)?.tpgid || pid;
  return foregroundCommands([tpgid]).get(tpgid) || '';
}

/** pid → 完整命令行。 */
export function argsOf(pids: readonly number[]): Map<number, string> {
  return psColumn('args', pids);
}

/** pid → 当前目录。 */
export function cwdOf(pids: readonly number[], { platform = process.platform }: { platform?: NodeJS.Platform } = {}): Map<number, string> {
  const list = uniquePids(pids);
  const out = new Map<number, string>();
  if (!list.length) return out;
  if (platform === 'linux') {
    for (const pid of list) {
      try { out.set(pid, fs.readlinkSync(`/proc/${pid}/cwd`)); } catch { /* 进程已退出 / 不是自己的 */ }
    }
    return out;
  }
  const r = spawnSync('lsof', ['-b', '-w', '-a', '-p', list.join(','), '-d', 'cwd', '-Fpn'], { encoding: 'utf8', timeout: TIMEOUT_MS });
  let pid = 0;
  for (const line of (r.stdout || '').split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1));
    else if (line[0] === 'n' && pid) out.set(pid, line.slice(1));
  }
  return out;
}

/** pid → ppid 表（一次 ps 拿全）。 */
export function parentTable(): Map<number, number> {
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8', timeout: TIMEOUT_MS });
  const table = new Map<number, number>();
  for (const line of (r.stdout || '').split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (Number.isInteger(pid) && Number.isInteger(ppid)) table.set(pid as number, ppid as number);
  }
  return table;
}

/** 从 pid 起（含自己）一路到 1 的祖先链，从近到远。 */
export function ancestorsOf(pid: number, table: Map<number, number> = parentTable()): number[] {
  const chain: number[] = [];
  let cur: number | undefined = pid;
  for (let i = 0; i < MAX_DEPTH && cur !== undefined && cur > 1; i++) {
    chain.push(cur);
    cur = table.get(cur);
  }
  return chain;
}

/**
 * 这次开机的标识：同一次开机里不变，重启后一定不同。zmx 会话的重启恢复用它区分「这次开机里被结束的」
 * 与「上次开机时还在、随关机一起没了的」（zmx-restore.mts）。
 *   Linux：/proc/sys/kernel/random/boot_id（内核每次启动随机生成）
 *   macOS：`sysctl -n kern.boottime` 的 sec.usec（开机时刻，精确到微秒）
 * 读不到返回空串（调用方当成「不知道」）。
 */
export function bootId({ platform = process.platform }: { platform?: NodeJS.Platform } = {}): string {
  if (platform === 'linux') {
    try { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { return ''; }
  }
  const r = spawnSync('sysctl', ['-n', 'kern.boottime'], { encoding: 'utf8', timeout: TIMEOUT_MS });
  const m = /sec\s*=\s*(\d+),\s*usec\s*=\s*(\d+)/.exec(r.stdout || '');
  return m ? `${m[1]}.${m[2]}` : '';
}

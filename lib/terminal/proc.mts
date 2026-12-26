// lib/terminal/proc.mts
// 按 pid 查进程信息：终端前台进程组、命令名、当前目录。zmx 后端用它补齐 `zmx list` 里没有的那几项
// （命令名与当前目录取的都是**前台进程组**的）。
//
// 子进程一律异步：机器忙时平时 20 毫秒的 ps 要好几秒，同步等它的话 daemon 这段时间不回心跳、不转按键。
// 一次调用查一批；查不到的 pid 不出现在结果里，ps / lsof 自己跑不起来或超时则抛错（不能当成「没有这些进程」；反复查看的地方用 ask 接着问）。
//   进程表：  `ps -A -o pid=,ppid=,pgid=,tpgid=,stat=,comm=`（macOS / Linux 同一写法）。不要加 tty：macOS 上它要翻遍 /dev，
//             比其余几列加起来慢好几倍
//   当前目录：Linux 读 /proc/<pid>/cwd；macOS 用 `lsof -a -p <pids> -d cwd -Fpn`（-b -w：不做会被 NFS 挂载卡住的 stat）
import fs from 'node:fs';
import subprocess from '../migration/proc.js';

const TIMEOUT_MS = 10_000;
const MAX_DEPTH = 64;

export interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
  /** 终端前台进程组（= 组长的 pid）；没有控制终端时为 0 或 -1。 */
  tpgid: number;
  /** 命令名（见 commandName）。 */
  command: string;
}

/** 退出码非 0 不算失败：ps / lsof 有一个 pid 查不到就返回 1，其余的照样列出来。 */
async function output(command: string, args: string[], timeout = TIMEOUT_MS): Promise<string> {
  const r = await subprocess.run(command, args, { timeout });
  if (r.code === null) throw subprocess.noAnswer(`${command} failed: ${subprocess.failText(r)}`);
  return String(r.stdout);
}

function uniquePids(pids: readonly number[]): number[] {
  return [...new Set(pids)].filter((p) => Number.isInteger(p) && p > 0);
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

const SHELL_NAMES = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'tcsh', 'csh', 'nu', 'login']);

/** 命令名是不是 shell（路径取最后一段，登录 shell 的前导 `-` 去掉）。 */
export function isShellName(command: unknown): boolean {
  return SHELL_NAMES.has(String(command || '').replace(/^-/, '').split('/').pop() as string);
}

/** 全部进程（一次 ps）。已经退出、只等父进程来收的不算：macOS 给它们的前台进程组是个不存在的号。 */
export async function processRows({ timeout }: { timeout?: number } = {}): Promise<ProcessRow[]> {
  const rows: ProcessRow[] = [];
  for (const line of (await output('ps', ['-A', '-o', 'pid=,ppid=,pgid=,tpgid=,stat=,comm='], timeout)).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+[^Z\s]\S*\s+(.*\S)\s*$/.exec(line);
    if (!m) continue;
    const [pid, ppid, pgid, tpgid] = m.slice(1, 5).map(Number) as [number, number, number, number];
    rows.push({ pid, ppid, pgid, tpgid, command: commandName(pid, m[5] as string) });
  }
  return rows;
}

/** pid 所在终端的前台进程组（= 组长的 pid）；没有控制终端、或进程已经不在时为 0。 */
export function foregroundGroup(pid: number, rows: readonly ProcessRow[]): number {
  return Math.max(0, rows.find((row) => row.pid === pid)?.tpgid ?? 0);
}

/**
 * 前台进程组里「实际在跑的命令」：组长不是 shell 就是组长；组长是 shell 时，看它在**同一个进程组**里的子进程。
 *
 * 为什么要往下看：Hare 起 agent 用的是 `bash -l -c '…; claude …; exec <shell> -l'`。非交互的 bash 不做作业控制，
 * claude 是它同组的子进程，前台进程组的组长仍是 bash。Linux 上 tmux 的 pane_current_command 取的就是组长，
 * 于是报 bash（macOS 的 tmux 报的是 claude），投递门控把正在跑 agent 的会话当成了 shell（not_agent）。
 * 交互式 shell 停在提示符时组里只有它自己；它起的前台作业另开进程组（那时组长就是作业本身），所以不会误判。
 * 子进程也是 shell（`bash -c "bash -c '…'"`）时继续往下，直到出现不是 shell 的子进程或没有子进程为止。
 * @returns 组长已经不在时为 undefined
 */
export function foregroundCommand(leader: number, rows: readonly ProcessRow[]): string | undefined {
  let cur = rows.find((row) => row.pid === leader);
  for (let depth = 0; depth < MAX_DEPTH && cur && isShellName(cur.command); depth++) {
    const { pid, pgid } = cur;
    const children = rows.filter((row) => row.ppid === pid && row.pgid === pgid).sort((a, b) => a.pid - b.pid);
    const next = children.find((row) => !isShellName(row.command)) || children[0];
    if (!next) break;
    cur = next;
  }
  return cur?.command;
}

/** pid → 完整命令行。 */
export async function argsOf(pids: readonly number[]): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  const list = uniquePids(pids);
  if (!list.length) return out;
  for (const line of (await output('ps', ['-o', 'pid=,args=', '-p', list.join(',')])).split('\n')) {
    const m = /^\s*(\d+)\s+(.*\S)\s*$/.exec(line);
    if (m) out.set(Number(m[1]), m[2] as string);
  }
  return out;
}

/** pid → 当前目录。 */
export async function cwdOf(pids: readonly number[], { platform = process.platform }: { platform?: NodeJS.Platform } = {}): Promise<Map<number, string>> {
  const list = uniquePids(pids);
  const out = new Map<number, string>();
  if (!list.length) return out;
  if (platform === 'linux') {
    for (const pid of list) {
      try { out.set(pid, fs.readlinkSync(`/proc/${pid}/cwd`)); } catch { /* 进程已退出 / 不是自己的 */ }
    }
    return out;
  }
  let pid = 0;
  for (const line of (await output('lsof', ['-b', '-w', '-a', '-p', list.join(','), '-d', 'cwd', '-Fpn'])).split('\n')) {
    if (line[0] === 'p') pid = Number(line.slice(1));
    else if (line[0] === 'n' && pid) out.set(pid, line.slice(1));
  }
  return out;
}

/** 从 pid 起（含自己）一路到 1 的祖先链，从近到远。 */
export function ancestorsOf(pid: number, rows: readonly ProcessRow[]): number[] {
  const parents = new Map(rows.map((row) => [row.pid, row.ppid]));
  const chain: number[] = [];
  let cur: number | undefined = pid;
  for (let i = 0; i < MAX_DEPTH && cur !== undefined && cur > 1; i++) {
    chain.push(cur);
    cur = parents.get(cur);
  }
  return chain;
}

/**
 * 这次开机的标识：同一次开机里不变，重启后一定不同。zmx 会话的重启恢复用它区分「这次开机里被结束的」
 * 与「上次开机时还在、随关机一起没了的」（zmx-restore.mts）。
 *   Linux：/proc/sys/kernel/random/boot_id（内核每次启动随机生成）
 *   macOS：`sysctl -n kern.boottime` 的 sec.usec（开机时刻，精确到微秒）
 */
export async function bootId({ platform = process.platform }: { platform?: NodeJS.Platform } = {}): Promise<string> {
  if (platform === 'linux') return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
  const text = await output('sysctl', ['-n', 'kern.boottime']);
  const m = /sec\s*=\s*(\d+),\s*usec\s*=\s*(\d+)/.exec(text);
  if (!m) throw new Error(`Unexpected kern.boottime: ${text.trim()}`);
  return `${m[1]}.${m[2]}`;
}

// zmx 1.0.2 exposes one PTY per session. Hare display names are stored in labels so renaming keeps the socket and process alive.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import protocol from '../messaging/protocol.js';
import * as zx from './zmx-exec.mts';
import * as proc from './proc.mts';
import { NAME_LABEL, TOOL_LABEL, encodeNameLabel, decodeNameLabel, isLabelValue } from './session-name.mts';
import type {
  BackendId, Capture, ListedSession, Outcome, Pane, PaneLocation, PaneProcess, PaneRef, ShellSessionOptions,
} from './types.mts';

// node-pty 是原生模块，只有建会话时才用得上：hook、命令行这些短命进程加载本文件时不该把它带进来
const require = createRequire(import.meta.url);

export const id: BackendId = 'zmx';
export const PANE_PREFIX = 'zmx:';
const PANE_INDEX = '0.0';
// attach 时 zmx 先回放整份回滚历史再画当前屏（终端原生回滚）。换 attach 客户端时已经在看的观众会把历史再收一遍，
// 所以先发一个 RIS（\ec：xterm 清屏、清回滚、复位模式），回放随后把内容和模式补回来。
export const REPLAY_PREAMBLE = '\x1bc';
const CREATE_WAIT_MS = 3000;
const KILL_WAIT_MS = 2000;
const DEFAULT_SIZE = { cols: 120, rows: 40 };
const LABEL_FIELD = /^([A-Za-z0-9._-]+)=([A-Za-z0-9._-]*)$/;

/** `zmx list` 里的一个会话。 */
export interface ZmxEntry {
  /** zmx 自己的会话名（socket 文件名，建好就不变）。 */
  real: string;
  /** Hare 会话名：标签 hare.name 解码后的值，没有这个标签时就是 real。 */
  name: string;
  /** 会话首进程的 pid。 */
  pid: number;
  /** 附着着的客户端数。 */
  clients: number;
  createdMs: number;
  /** 会话启动命令（zmx 自己截到 256 字节）。 */
  cmd: string;
  /** 标签 hare.tool：新建时记下的程序名。 */
  tool: string;
  recoveryId?: string;
  workerLaunchId?: string;
}

/** 补上进程信息的会话。 */
interface ZmxProcEntry extends ZmxEntry {
  tty: string;
  command: string;
  cwd: string;
}

/** zmx 会话的窗格：比通用的 Pane 多保证了 cwd 与 tty。 */
export interface ZmxPane extends Pane {
  cwd: string;
  tty: string;
}

/** 新会话的 zmx 名与建会话时要打的标签。 */
export interface NewSessionPlan {
  real: string;
  labels: string[];
}

export interface AttachSpec {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface AttachOptions {
  env?: NodeJS.ProcessEnv;
  /** 给了就是「新建并附着」：会话里跑的命令（不给 argv 就是登录 shell）与标签。 */
  create?: { argv?: string[]; labels: string[] } | null;
}

export const isPane = (paneId: unknown): paneId is string => typeof paneId === 'string' && paneId.startsWith(PANE_PREFIX);
export const paneIdOf = (real: string): string => `${PANE_PREFIX}${real}`;
export const realOfPane = (paneId: string): string => paneId.slice(PANE_PREFIX.length);

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** `zmx list` 里一条会话记录的开头：当前会话前面是「→ 」，其余是两个空格。 */
const RECORD_START = /^(?:→ | {2})name=/;

/**
 * `zmx list` 的输出切成一条条会话记录。zmx 把 cmd 原样写出来，命令里带换行（恢复会话时拼的
 * `codex …⏎exec "$SHELL" -l`）就把一条记录折成几行，cmd 之后的标签（hare.name 等）落在续行上。
 * 只按行切的话续行被丢掉：改过的名字读不回来，daemon 照旧按 zmx 名上报，relay 的归属却已经迁到新名，
 * 新名连不上、旧名对普通用户直接从列表里消失（2026-12-14 复现）。不以记录开头起头的行接回上一条。
 */
export function listRecords(stdout: string): string[] {
  const records: string[] = [];
  // 结尾的换行是输出本身的，不属于最后一条记录（命令里的空行照样保留）
  for (const line of stdout.replace(/\n$/, '').split('\n')) {
    if (RECORD_START.test(line) || !records.length) records.push(line);
    else records[records.length - 1] += `\n${line}`;
  }
  return records;
}

/**
 * `zmx list` 的一条记录（制表符分隔，字段顺序固定，见 zmx src/util.zig writeSessionLine）：
 *   [→ |两个空格]name=<名>  pid=<n>  clients=<n>  created=<秒>  [cwd=…]  [cmd=…]  [ended=… exit_code=…]  [标签 k=v …]
 * 探测失败的会话是 `name=… err=… status=…`，没有 pid，跳过。
 */
export function parseListLine(line: string): ZmxEntry | null {
  const fields = line.replace(/^(?:→ | {2})/, '').split('\t');
  const head = fields[0] as string;
  if (!head.startsWith('name=')) return null;
  const at = fields.findIndex((f, i) => i > 0 && /^pid=\d+$/.test(f));
  if (at < 0) return null;
  const real = fields.slice(0, at).join('\t').slice('name='.length);
  const rest = fields.slice(at);
  const num = (key: string): number => Number((rest.find((f) => f.startsWith(`${key}=`)) || '').slice(key.length + 1)) || 0;
  const cmd = (rest.find((f) => f.startsWith('cmd=')) || '').slice('cmd='.length);
  const labels: Record<string, string> = {};
  for (const f of rest.slice(3)) {
    const m = LABEL_FIELD.exec(f);
    if (m) labels[m[1] as string] = m[2] as string;
  }
  return {
    real,
    name: decodeNameLabel(labels[NAME_LABEL]) || real,
    pid: num('pid'),
    clients: num('clients'),
    createdMs: num('created') * 1000,
    cmd,
    tool: labels[TOOL_LABEL] || '',
    ...(labels['hare.recovery'] && { recoveryId: labels['hare.recovery'] }),
    ...(labels['hare.worker'] && { workerLaunchId: labels['hare.worker'] }),
  };
}

interface ListOptions {
  requireAll?: boolean;
  previousEntry?: (real: string, detail: string) => ZmxEntry | undefined;
}

/** 全部会话。Hare 会话名重复时（有人手写了撞名的 hare.name）只留一个：zmx 名本来就叫这个的优先。 */
export function list(opts: ListOptions = {}): ZmxEntry[] {
  const r = zx.spawnZmxSync(['list']);
  if (r.status !== 0) {
    throw new Error(`Cannot list zmx sessions: ${r.error?.message || r.stderr.trim() || r.signal || r.status}`);
  }
  return entriesOf(r.stdout, opts);
}

/** `zmx list` 的输出 → 会话（list 与 listSnapshot 共用）。 */
function entriesOf(stdout: string, { requireAll = false, previousEntry }: ListOptions = {}): ZmxEntry[] {
  const byName = new Map<string, ZmxEntry>();
  for (const line of listRecords(stdout)) {
    let entry = parseListLine(line);
    if (!entry) {
      if (!/^\s*(?:→ )?name=/.test(line) || line.endsWith('\tstatus=cleaning up')) continue;
      const detail = `Cannot identify zmx session: ${line.trim()}`;
      if (requireAll) throw new Error(detail);
      if (!previousEntry) continue;
      // Names may contain tabs. The error and status are the final two fields.
      const match = /^(?:→ | {2})?name=(.*)\terr=[^\t]+\tstatus=[^\t]+$/.exec(line);
      if (!match) throw new Error(detail);
      entry = previousEntry(match[1] as string, detail) ?? null;
      if (!entry) continue;
    }
    const prev = byName.get(entry.name);
    if (!prev || entry.real === entry.name) byName.set(entry.name, entry);
  }
  return [...byName.values()];
}

export const findByName = (name: string, entries: ZmxEntry[] = list()): ZmxEntry | null => entries.find((e) => e.name === name) || null;
export const findByReal = (real: string, entries: ZmxEntry[] = list()): ZmxEntry | null => entries.find((e) => e.real === real) || null;

/** Worker reservations use the published address, including its entire name. */
export const findBySessionId = (sessionId: string, entries = list({ requireAll: true })): ZmxEntry | undefined =>
  entries.find(e => protocol.tmuxNameToSessionId(e.name) === sessionId);

export function hasSession(name: string): boolean {
  return !!findByName(name);
}

/** 每个会话前台在跑什么：前台进程组组长的 pid 与命令名（对齐 tmux 的 pane_current_command）。 */
function withForeground(entries: ZmxEntry[]): (Omit<ZmxProcEntry, 'cwd'> & { leader: number })[] {
  const fg = proc.foregroundOf(entries.map((e) => e.pid));
  const leaderOf = (e: ZmxEntry): number => fg.get(e.pid)?.tpgid || e.pid;
  const leaders = entries.map(leaderOf);
  // 首进程也一起查：组长在两次 ps 之间退出（登录 shell 读 profile 时跑的外部命令就是这样一闪而过）时退回首进程的命令名，
  // 否则命令名是空串，恢复时报「窗格前台在跑 」却说不出在跑什么
  const commands = proc.commandOf([...leaders, ...entries.map((e) => e.pid)]);
  // 组长是 shell 时再看它同组的子进程：会话是用 `bash -l -c '…; claude …'` 起的，组长是那层 bash（proc.foregroundCommands）
  const shellLeaders = leaders.filter((pid) => proc.isShellName(commands.get(pid)));
  const effective = shellLeaders.length ? proc.foregroundCommands(shellLeaders) : new Map<number, string>();
  return entries.map((e) => {
    const leader = leaderOf(e);
    return {
      ...e,
      leader,
      tty: fg.get(e.pid)?.tty || '',
      // 组长已经退出（组里还有别的进程）时退到会话首进程
      command: effective.get(leader) || commands.get(leader) || commands.get(e.pid) || '',
    };
  });
}

/** 再加上当前目录（对齐 tmux 的 pane_current_path）。macOS 上要跑 lsof，用不到目录的地方只调 withForeground。 */
function withProcInfo(entries: ZmxEntry[]): ZmxProcEntry[] {
  const running = withForeground(entries);
  const cwds = proc.cwdOf([...running.map((e) => e.leader), ...entries.map((e) => e.pid)]);
  return running.map(({ leader, ...e }) => ({ ...e, cwd: cwds.get(leader) || cwds.get(e.pid) || '' }));
}

/** 会话列表（形状与 tmux 后端的 getTmuxSessions 一致，多一个 backend）。 */
export function listSessions(sessions = list()): ListedSession[] {
  const entries = withProcInfo(sessions);
  const activity = sampleActivity(entries);
  return entries.map((e) => ({
    tmuxName: e.name,
    sessionIdPrefix: protocol.tmuxNameToSessionId(e.name),
    zmxName: e.real,
    cwd: e.cwd,
    // 新建时记的 hare.tool 优先：list 的 cmd 最多 256 字节，外层包着 bash -l -c，真正的程序名可能被截掉
    startCommand: e.tool || e.cmd,
    activityMs: activity.get(e.name) || e.createdMs,
    createdMs: e.createdMs,
    backend: id,
    ...(e.workerLaunchId && { workerLaunchId: e.workerLaunchId }),
  }));
}

// Keep cached process metadata out of operations that require a live pane or cwd.
// Only the reporting client owns a snapshot, keyed by socket name across Hare renames.
interface ReportedSession {
  entry: ZmxEntry;
  row: ListedSession;
}

export class SessionInventory {
  #previous: Map<string, ReportedSession> | null = null;

  scan(): ListedSession[] {
    const next = new Map<string, ReportedSession>();
    const entries = list({ previousEntry: (real, detail) => {
      // On cold start the relay can still have persisted read receipts for this socket.
      if (!this.#previous) throw new Error(detail);
      console.error(`[zmx] ${detail}`);
      const cached = this.#previous.get(real);
      if (cached) next.set(real, cached);
      return cached?.entry;
    } });
    const fresh = entries.filter(entry => !next.has(entry.real));
    const rows = listSessions(fresh);
    fresh.forEach((entry, i) => next.set(entry.real, { entry, row: rows[i]! }));
    this.#previous = new Map(entries.map(entry => [entry.real, next.get(entry.real)!]));
    return Array.from(this.#previous.values(), reported => reported.row);
  }
}

/** 只要名字（状态轮询每 2.5 秒比一次会话集合，不查进程信息）。 */
export function listNames(): string[] {
  return list().map((e) => e.name);
}

/**
 * 还活着的会话的 zmx 名（台账据此摘掉已经结束的会话）。`zmx list` 本身失败时返回 null（不能当成「一个都没有」）；
 * 探测超时的会话（守护进程一时忙，list 里是 err=…）也算活着 —— 只有 list 里彻底没有的才算结束。
 */
export function aliveRealNames(): Set<string> | null {
  const r = zx.spawnZmxSync(['list']);
  if (r.status !== 0) return null;
  return aliveOf(r.stdout || '');
}

let snapshotAbort: AbortController | null = null;
let creating = 0;   // 正在异步建的会话数

/** 起新会话之前调：结束进行中的 listSnapshot，免得它把刚 bind、还没 listen 的 socket 当残留删掉。 */
export function abortSnapshot(): void {
  snapshotAbort?.abort();
}

/**
 * 状态轮询（每 2.5 秒）用的一次 `zmx list`：异步起子进程，不卡 daemon 的事件循环（终端输出、心跳照常转）。
 * 和 list / aliveRealNames 是同一条命令、同样的解析，只是一次拿两样。`zmx list` 失败时抛错（不能当成「一个都没有」）。
 * zmx 1.0.2 的 list 会删掉连不上的 socket（见 waitForSession），所以它不能和建会话重叠：建之前先
 * abortSnapshot() 掐掉进行中的这一次，异步建会话期间也不起新的。这两种情况返回 null，调用方跳过这一轮。
 */
export async function listSnapshot(): Promise<{ entries: ZmxEntry[]; alive: Set<string> } | null> {
  if (creating > 0) return null;
  const abort = snapshotAbort = new AbortController();
  const r = await zx.execZmx(['list'], { signal: abort.signal });
  if (abort.signal.aborted) return null;
  if (!r.ok) throw new Error(`Cannot list zmx sessions: ${r.error}`);
  return { entries: entriesOf(r.stdout), alive: aliveOf(r.stdout) };
}

function aliveOf(stdout: string): Set<string> {
  const alive = new Set<string>();
  for (const line of listRecords(stdout)) {
    const fields = line.replace(/^(?:→ | {2})/, '').split('\t');
    const head = fields[0] as string;
    if (!head.startsWith('name=')) continue;
    const entry = parseListLine(line);
    if (entry) alive.add(entry.real);
    // 「cleaning up」是守护进程确实没了（socket 已被 zmx 删掉），其余的 err 只是没探测到
    else if (!fields.includes('status=cleaning up')) alive.add(head.slice('name='.length));
  }
  return alive;
}

function toPane(e: ZmxProcEntry): ZmxPane {
  return {
    session: e.name, id: paneIdOf(e.real), index: PANE_INDEX, command: e.command, cwd: e.cwd,
    inMode: false, dead: false, pid: e.pid, active: true, tty: e.tty ? `/dev/${e.tty}` : '',
  };
}

/** 全部窗格：会话名 → [窗格]（每个会话恰好一个）。形状同 agent-restore 的 snapshotPanes。 */
export function snapshotPanes(entries = list()): Map<string, ZmxPane[]> {
  const bySession = new Map<string, ZmxPane[]>();
  for (const e of withProcInfo(entries)) bySession.set(e.name, [toPane(e)]);
  return bySession;
}

export function listPanes(name: string): ZmxPane[] {
  const entry = findByName(name);
  return entry ? withProcInfo([entry]).map(toPane) : [];
}

/**
 * 窗格信息（台账要的位置 + 迁移要的进程信息合在一起）；会话不在了返回 null。
 * serverPid 恒为 0（没有共用的 server，台账的「同一个 server 里被 kill」判据不适用）。
 */
export function paneInfo(paneId: string): (ZmxPane & PaneLocation & PaneProcess) | null {
  const entry = findByReal(realOfPane(paneId));
  if (!entry) return null;
  const [info] = withProcInfo([entry]);
  return { ...toPane(info as ZmxProcEntry), paneIndex: PANE_INDEX, serverPid: 0 };
}

export const paneLocation = (paneId: string): PaneLocation | null => paneInfo(paneId);
export const paneProcess = (paneId: string): PaneProcess | null => paneInfo(paneId);

export function resolvePane(name: string, worker?: { real: string, launchId: string }, entries: ZmxEntry[] = list()): PaneRef | null {
  const entry = worker ? findByReal(worker.real, entries) : findByName(name, entries);
  if (!entry || entry.name !== name || (worker && entry.workerLaunchId !== worker.launchId)) return null;
  const [running] = withForeground([entry]);
  return { id: paneIdOf(entry.real), command: running!.command, session: entry.name };
}

// ── 新建 / 附着 ─────────────────────────────────────────────

/** zmx 能不能直接用这个名字：不含 / 与 NUL、不是 . / ..（zmx 的校验），socket 路径放得下。 */
function fitsAsRealName(name: string): boolean {
  return !!name && !/[/\0]/.test(name) && name !== '.' && name !== '..' && Buffer.byteLength(name) <= zx.maxNameBytes();
}

/**
 * 新会话的 zmx 名与标签：名字放不下（中文名很占字节）或含 / 时改用短哈希名；zmx 名与 Hare 会话名不同时，
 * Hare 会话名记在 hare.name。给了 real 就沿用它（重启恢复按台账里原来的 zmx 名建回，窗格 id 不变）。
 */
export function planNew(name: string, { tool, real, entries }: { tool?: string; real?: string; entries?: ZmxEntry[] } = {}): NewSessionPlan {
  const labels: string[] = [];
  let zmxName = real || (fitsAsRealName(name) ? name : `cc-${crypto.createHash('sha256').update(name).digest('hex').slice(0, 12)}`);
  // A renamed session still owns its original socket. attach on that socket
  // would ignore the new command and expose the existing terminal.
  // Use the same inventory that ruled out a worker namesake. A socket created
  // since that scan must compete for the creation receipt on the chosen name.
  for (let suffix = 2; !real && (entries ? findByReal(zmxName, entries) : fs.existsSync(path.join(zx.socketDir(), zmxName))); suffix++) {
    zmxName = entries ? `cc-${crypto.createHash('sha256').update(name + ':' + suffix).digest('hex').slice(0, 16)}`
      : `cc-${crypto.randomBytes(10).toString('hex')}`;
  }
  if (zmxName !== name) labels.push(`${NAME_LABEL}=${encodeNameLabel(name)}`);
  if (isLabelValue(tool)) labels.push(`${TOOL_LABEL}=${tool}`);
  labels.push(`hare.created=${crypto.randomUUID()}`);
  return { real: zmxName, labels };
}

/**
 * node-pty 起 attach 客户端要的命令。会话不存在时 attach 会新建：create.argv 是会话里跑的命令（zmx 直接 exec，
 * 不过 shell），不给就是登录 shell。只有本次会话的首进程会发布本次创建的标签。
 */
export function attachSpec(real: string, { env = process.env, create = null }: AttachOptions = {}): AttachSpec {
  const args = ['attach', real];
  if (create) {
    // attach --labels also relabels an existing socket. Only a newly created
    // session executes this command, so its receipt proves which create won.
    const argv = create.argv?.length ? create.argv : [env.SHELL || '/bin/sh', '-l'];
    args.push('/bin/sh', '-c', 'zmx set "$ZMX_SESSION" "$1" && shift && exec "$@"', 'hare-zmx', create.labels.join(' '), ...argv);
  } else {
    // zmx ignores the command on a live socket. If it disappeared after lookup, leave no login shell.
    args.push('/bin/sh', '-c', 'exit 0');
  }
  return { file: zx.ZMX_BIN, args, env: zx.attachEnv(env) };
}

/** 会话的标签（`zmx get` 的输出：空格分隔的 k=v）里是不是已经有这些。 */
function labelsApplied(real: string, labels: readonly string[]): boolean {
  const r = zx.spawnZmxSync(['get', real]);
  if (r.status !== 0) return false;
  const have = new Set((r.stdout || '').split(/\s+/));
  return labels.every((kv) => have.has(kv));
}

/**
 * 等会话建好：守护进程能够回答 get，并且建会话时要打的标签已经打上。
 * 会话监听 socket 与首进程发布创建标签是两步。收到本次创建的标签后才能发布会话或转发 PTY。
 * 不用 list 探测启动：zmx 1.0.2 会把 ConnectionRefused 的 socket 当作残留文件删除，
 * 新会话刚 bind、尚未 listen 时也会被误删。get 只请求目标会话，不清理 socket；没有标签也要等它成功回答。
 */
export function waitForSession(real: string, { labels = [], timeoutMs = CREATE_WAIT_MS }: { labels?: readonly string[]; timeoutMs?: number } = {}): boolean {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (labelsApplied(real, labels)) return true;
    if (Date.now() >= deadline) return false;
    sleepSync(20);
  }
}

async function labelsAppliedAsync(real: string, labels: readonly string[]): Promise<boolean> {
  const r = await zx.execZmx(['get', real]);
  if (!r.ok) return false;
  const have = new Set(r.stdout.split(/\s+/));
  return labels.every((kv) => have.has(kv));
}

async function waitForSessionAsync(
  real: string,
  { labels = [], timeoutMs = CREATE_WAIT_MS, isExited }: {
    labels?: readonly string[];
    timeoutMs?: number;
    isExited?: () => boolean;
  } = {},
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await labelsAppliedAsync(real, labels)) return true;
    if (isExited?.()) {
      await delay(20);
      return labelsAppliedAsync(real, labels);
    }
    if (Date.now() >= deadline) return false;
    await delay(20);
  }
}

/**
 * 不经网页终端新建一个只有登录 shell 的会话（迁移的目标机、重启恢复用）。zmx 建会话必须有个带终端的客户端，
 * 这里用 node-pty 起一个，会话出现后就断开（会话照常活着）。
 */
export async function createShellSession(name: string, { cwd, env = process.env, tool, real: wanted, argv, recoveryId, workerLaunchId }: ShellSessionOptions = {}): Promise<Outcome> {
  const entries = list({ requireAll: !!workerLaunchId });
  const namesake = workerLaunchId ? findBySessionId(protocol.tmuxNameToSessionId(name), entries) : findByName(name, entries);
  if (namesake) return { ok: false, error: `已存在同名会话: ${name}` };
  if (wanted && (!fitsAsRealName(wanted) || findByReal(wanted, entries))) return { ok: false, error: `zmx 会话名 ${wanted} 已被占用或在现在的 socket 目录下放不下` };
  const { real, labels } = planNew(name, { tool, real: wanted, entries: workerLaunchId ? entries : undefined });
  if (recoveryId) labels.push(`hare.recovery=${recoveryId}`);
  if (workerLaunchId) labels.push(`hare.worker=${workerLaunchId}`);
  const spec = attachSpec(real, { env, create: { labels, argv } });
  const pty: typeof import('node-pty') = require('node-pty');
  let output = '';
  let exited = false;
  let ok = false;
  creating += 1;
  try {
    abortSnapshot();
    const client = pty.spawn(spec.file, spec.args, { name: 'xterm-256color', ...DEFAULT_SIZE, cwd, env: spec.env });
    client.onData((d: string) => { output += d; });
    client.onExit(() => { exited = true; });
    ok = await waitForSessionAsync(real, { labels, isExited: () => exited });
    try { client.kill(); } catch { /* 已退出 */ }
  } finally {
    creating -= 1;
  }
  if (!ok) {
    // 给 PTY 尾部输出一次事件循环派发机会，避免刚写进来的报错信息丢失
    await delay(20);
    // eslint-disable-next-line no-control-regex -- 剥离终端控制序列，提取可读的末行报错
    const clean = output.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\r/g, '').trim();
    return { ok: false, error: clean.split('\n').map((l) => l.trim()).filter(Boolean).pop() || 'zmx 会话没有建起来' };
  }
  if (workerLaunchId) {
    // A native zmx client can claim the plain name while our cc- socket is being created.
    // Both spellings have one public address. Withdraw only the socket bearing our receipt.
    const id = protocol.tmuxNameToSessionId(name);
    const live = list({ requireAll: true });
    if (live.some(e => e.real !== real && protocol.tmuxNameToSessionId(e.name) === id)) {
      if (findByReal(real, live)?.workerLaunchId === workerLaunchId) {
        const removed = killSession(name, real);
        if (!removed.ok) throw new Error(removed.error);
      }
      return { ok: false, error: `已存在同名会话: ${id}` };
    }
  }
  return { ok: true };
}

export function killSession(name: string, real = findByName(name)?.real): Outcome {
  if (!real) return { ok: false, error: `zmx session not found: ${name}` };
  const r = zx.spawnZmxSync(['kill', real]);
  if (r.status !== 0) return { ok: false, error: r.error?.message || r.stderr.trim() || r.stdout.trim() || `zmx kill: ${r.signal || r.status}` };
  // `zmx kill` 发完请求就返回，守护进程随后才退出、socket 才消失（实测几十毫秒内还列得出来）。
  // 收到请求还不能确认停止，等对应的 socket 消失再发成功回执。
  const deadline = Date.now() + KILL_WAIT_MS;
  const socket = path.join(zx.socketDir(), real);
  while (fs.lstatSync(socket, { throwIfNoEntry: false })) {
    if (Date.now() >= deadline) return { ok: false, error: `zmx session still present after kill: ${real}` };
    sleepSync(20);
  }
  return { ok: true };
}

/** 改名 = 改 hare.name 标签（zmx 名不变）。调用方已经清洗过新名字并查过两个后端都不重名。 */
export function renameSession(oldName: string, newName: string): Outcome {
  const entry = findByName(oldName);
  if (!entry) return { ok: false, error: `会话不存在: ${oldName}` };
  // 改回 zmx 名本身就把标签摘掉（`k=` 是删除）
  const value = newName === entry.real ? '' : encodeNameLabel(newName);
  const r = zx.spawnZmxSync(['set', entry.real, `${NAME_LABEL}=${value}`]);
  return r.status === 0 ? { ok: true } : { ok: false, error: (r.stderr || r.stdout || 'zmx set 失败').trim() };
}

// ── 输入 ───────────────────────────────────────────────────

/** 原始字节写进会话的 PTY。经 stdin 给：不受 argv 长度与选项解析影响（zmx 只会去掉 stdin 结尾的一个 \n）。 */
function sendRaw(real: string, bytes: string): string | null {
  const r = zx.spawnZmxSync(['send', real], { input: bytes });
  return r.status === 0 ? null : `zmx send 失败: ${(r.stderr || r.error?.message || '').trim()}`;
}

/** 当前屏带转义的快照；会话不在了返回 null。 */
function screenVt(real: string): string | null {
  const r = zx.spawnZmxSync(['history', '--vt', '--screen', real]);
  return r.status === 0 ? (r.stdout || '') : null;
}

/**
 * 括号粘贴 + 回车，一次写入（与 tmux 的 load-buffer / paste-buffer -p / send-keys Enter 同效）。
 * 程序开了括号粘贴（快照里有 \e[?2004h）才包标记，没开就原文送 —— tmux 的 paste-buffer -p 也是看窗格的这个模式。
 * 正文里的换行按终端粘贴的习惯写成 \r。
 * @returns 失败原因；成功为 null
 */
export function paste(paneId: string, text: string): string | null {
  const real = realOfPane(paneId);
  const vt = screenVt(real);
  if (vt === null) return 'zmx history 失败: 会话不存在';
  const body = String(text).replace(/\n/g, '\r');
  return sendRaw(real, vt.includes('\x1b[?2004h') ? `\x1b[200~${body}\x1b[201~\r` : `${body}\r`);
}

/** 往空闲 shell 送一行命令并回车。 */
export function sendLine(paneId: string, text: string): string | null {
  return sendRaw(realOfPane(paneId), `${text}\r`);
}

export function sendEnter(paneId: string): void {
  sendRaw(realOfPane(paneId), '\r');
}

/** 在会话的显示里插一行提示（`zmx print`：只进显示与回滚，程序收不到）。 */
export function notify(pane: Pick<PaneProcess, 'id'>, text: string): void {
  zx.spawnZmxSync(['print', realOfPane(pane.id)], { input: `\r\n\x1b[33m[hare]\x1b[0m ${text}\r\n` });
}

// ── 抓屏 ───────────────────────────────────────────────────

/** 一个窗格最后 lines 行纯文本；truncated = 上面还有没取到的内容。形状同 messaging/capture.js 的 capturePane。 */
export function capturePane(paneId: string, lines: number): Capture | null {
  const r = zx.spawnZmxSync(['history', '--scrollback', String(lines), realOfPane(paneId)]);
  if (r.status !== 0) return null;
  const rows = (r.stdout || '').replace(/\s+$/, '').split('\n');
  return { text: rows.slice(-lines).join('\n'), truncated: rows.length > lines };
}

/**
 * 光标所在行的文字（提示符画出来了没有）。--vt 快照结尾是光标位置 `\e[<行>;<列>H`，行号从 1 起，
 * 与 --screen 纯文本的行一一对应（中间的空行保留，结尾的空行被截掉 —— 光标停在那里时就是空串）。
 */
export function cursorLine(paneId: string): string | null {
  const real = realOfPane(paneId);
  const vt = screenVt(real);
  if (vt === null) return null;
  // eslint-disable-next-line no-control-regex -- 找的就是光标定位序列
  const last = [...vt.matchAll(/\x1b\[(\d+);\d+H/g)].pop();
  if (!last) return null;
  const row = Number(last[1]);
  const plain = zx.spawnZmxSync(['history', '--screen', real]);
  if (plain.status !== 0) return null;
  return ((plain.stdout || '').split('\n')[row - 1] || '').replace(/\s+$/, '');
}

// ── 活跃度 ─────────────────────────────────────────────────

// zmx 名 → { hash, at }。zmx 不记「最后输出时间」，这里记「上一次看到屏幕内容变化的时刻」：
// 工作中的 agent 一直在刷动画 / 计时，屏幕每秒都在变；停了就不变。第一次见到的会话记成它的创建时间
// （没有证据说它最近动过）。精度 = 调用间隔（状态轮询 2.5 秒，全量扫描 60 秒）。
export const _seen = new Map<string, { hash: string; at: number }>();
const seen = _seen;
const SAMPLE_CONCURRENCY = 4;

/** 记下这一眼看到的屏幕，返回它最后一次变化的时间；第一次见到时按 firstSeenAt 算。 */
function recordScreen(real: string, screen: string, firstSeenAt: number): number {
  const hash = crypto.createHash('sha1').update(screen).digest('hex');
  const prev = seen.get(real);
  const at = !prev ? firstSeenAt : (prev.hash === hash ? prev.at : Date.now());
  seen.set(real, { hash, at });
  return at;
}

function sampleActivity(entries: ZmxEntry[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of entries) {
    const r = zx.spawnZmxSync(['history', '--screen', e.real]);
    if (r.status === 0) out.set(e.name, recordScreen(e.real, r.stdout || '', e.createdMs));
  }
  return out;
}

/**
 * 状态轮询用：names 这几个会话最后一次屏幕变化的时间（毫秒）。entries 是同一轮 listSnapshot 的清单，顺带据此清掉
 * 已经不在的会话的记录。异步取屏幕：某个会话进程卡住时 `zmx history` 要等到超时，不能让 daemon 的事件循环陪着等。
 * 没有基线的会话（全量扫描没取到过它的屏幕）算「刚刚还在动」：只看了一眼，说明不了它早就停了。
 * @returns Hare 会话名 → 时间；不在清单里、取不到屏幕的会话没有
 */
export async function activity(entries: readonly ZmxEntry[], names: readonly string[]): Promise<Map<string, number>> {
  const alive = new Set(entries.map((e) => e.real));
  for (const real of [...seen.keys()]) if (!alive.has(real)) seen.delete(real);
  const out = new Map<string, number>();
  const pending = entries.filter((e) => names.includes(e.name));
  const worker = async (): Promise<void> => {
    for (let e = pending.shift(); e; e = pending.shift()) {
      const r = await zx.execZmx(['history', '--screen', e.real]);
      if (r.ok) out.set(e.name, recordScreen(e.real, r.stdout, Date.now()));
    }
  };
  await Promise.all(Array.from({ length: SAMPLE_CONCURRENCY }, worker));
  return out;
}

// ── codex 抽鞭子 ───────────────────────────────────────────

/**
 * 最近一处容量 / 限流错误在整份回滚里的行号（从顶上数），没有为 -1。与 pty-manager 的 latestWhipErrorLines 同一个用途：
 * 行号随滚屏不变，重新 attach 回放多少遍都是同一个值，新打印的错误才更大。
 * （回滚写满 10000 行后顶上开始丢行，行号不再增长 —— tmux 的 history-limit 写满时同样如此。）
 * @returns 窗格 id → 行号
 */
export function whipErrorLines(name: string, matches: (text: string) => boolean): Map<string, number> {
  const lines = new Map<string, number>();
  const entry = findByName(name);
  if (!entry) return lines;
  const r = zx.spawnZmxSync(['history', entry.real], { maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) return lines;
  const rows = (r.stdout || '').split('\n');
  let last = -1;
  rows.forEach((text, y) => {
    if (matches(text + (rows[y + 1] || ''))) last = y;
  });
  lines.set(paneIdOf(entry.real), last);
  return lines;
}

export function sendWhipContinue(paneId: string): void {
  sendRaw(realOfPane(paneId), 'continue\r');
}

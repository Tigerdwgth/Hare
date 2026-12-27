// zmx 1.0.2 exposes one PTY per session. Hare display names are stored in labels so renaming keeps the socket and process alive.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { stripVTControlCharacters } from 'node:util';
import protocol from '../messaging/protocol.js';
import * as zx from './zmx-exec.mts';
import * as proc from './proc.mts';
import { changeSession } from './session-lock.mts';
import { onLine } from './zmx-line.mts';
import subprocess from '../migration/proc.js';
import { NAME_LABEL, TOOL_LABEL, encodeNameLabel, decodeNameLabel, isLabelValue } from './session-name.mts';
import type {
  BackendId, Capture, ListedSession, Outcome, Pane, PaneLocation, PaneProcess, PaneRef, ShellSessionOptions,
} from './types.mts';

// node-pty 是原生模块，只有建会话时才用得上：hook、命令行这些短命进程加载本文件时不该把它带进来
const require = createRequire(import.meta.url);

export const id: BackendId = 'zmx';
export const PANE_PREFIX = 'zmx:';
const PANE_INDEX = '0.0';
// 接上会话时 zmx 先回放整份回滚历史再画当前屏（终端原生回滚）。又有人打开时已经在看的观众会把历史再收一遍，
// 所以先发一个 RIS（\ec：xterm 清屏、清回滚、复位模式），回放随后把内容和模式补回来。
export const REPLAY_PREAMBLE = '\x1bc';
// 平时几十毫秒；机器忙时要好几秒
const CREATE_WAIT_MS = 15_000;
const KILL_WAIT_MS = 10_000;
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

/** 补上前台进程的会话。 */
interface ZmxRunningEntry extends ZmxEntry {
  /** 终端前台进程组（= 组长的 pid）；没有控制终端、或会话刚结束时为 0。 */
  foreground: number;
  command: string;
}

interface ZmxProcEntry extends ZmxRunningEntry {
  cwd: string;
}

/** zmx 会话的窗格：比通用的 Pane 多保证了 cwd。 */
export interface ZmxPane extends Pane {
  cwd: string;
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
  /** 会话里跑的命令（不给 argv 就是登录 shell）与标签。 */
  create: { argv?: string[]; labels: string[] };
}

export const isPane = (paneId: unknown): paneId is string => typeof paneId === 'string' && paneId.startsWith(PANE_PREFIX);
export const paneIdOf = (real: string): string => `${PANE_PREFIX}${real}`;
export const realOfPane = (paneId: string): string => paneId.slice(PANE_PREFIX.length);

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

export interface ListOptions {
  /** 有会话探测不到（它的守护进程一时没应答）就抛错，而不是略过它。 */
  requireAll?: boolean;
  previousEntry?: (real: string, detail: string) => ZmxEntry | undefined;
}

// ── zmx list ───────────────────────────────────────────────
//
// zmx 1.0.2 的 list 会删掉拒绝连接的 socket，刚 bind、还没 listen 的新会话也在内。所以它和建会话不能重叠：建会话优先，
// 进行中的 list 结束掉，会话建好以后重来。

let creations = 0;
let created = Promise.withResolvers<void>();
let listing: { abort: AbortController; result: Promise<zx.ZmxResult> } | null = null;

/** 建会话的这一段里没有 `zmx list` 在跑。里面不要再列会话：会等到自己。 */
async function whileNothingLists<T>(create: () => Promise<T>): Promise<T> {
  creations += 1;
  try {
    listing?.abort.abort();
    await listing?.result;
    return await create();
  } finally {
    creations -= 1;
    if (!creations) {
      created.resolve();
      created = Promise.withResolvers();
    }
  }
}

async function runList(): Promise<string> {
  for (;;) {
    while (creations) await created.promise;
    const abort = new AbortController();
    listing = { abort, result: zx.execZmx(['list'], { signal: abort.signal }) };
    const r = await listing.result;
    listing = null;
    if (abort.signal.aborted) continue;
    if (!r.ok) throw subprocess.noAnswer(`Cannot list zmx sessions: ${r.error}`);
    return r.stdout;
  }
}

let running: Promise<string> | null = null;
let next: Promise<string> | null = null;

/** `zmx list` 的输出，不会比这次调用更旧。一次只跑一个：跑着的时候来问的，合用它后面的那一个。 */
async function listOutput(): Promise<string> {
  if (running) {
    return next ??= running.catch(() => {}).then(() => {
      next = null;
      return listOutput();
    });
  }
  try {
    return await (running = runList());
  } finally {
    running = null;
  }
}

/** 全部会话。Hare 会话名重复时（有人手写了撞名的 hare.name）只留一个：zmx 名本来就叫这个的优先。失败时抛错（不能当成「一个都没有」）。 */
export async function list(opts: ListOptions = {}): Promise<ZmxEntry[]> {
  return entriesOf(await listOutput(), opts);
}

/** 一次 `zmx list` 拿两样：会话，与还活着的 zmx 名（见 aliveOf）。 */
export async function listSnapshot(opts: ListOptions = {}): Promise<{ entries: ZmxEntry[]; alive: Set<string> }> {
  const stdout = await listOutput();
  return { entries: entriesOf(stdout, opts), alive: aliveOf(stdout) };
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

export const findByName = (name: string, entries: readonly ZmxEntry[]): ZmxEntry | undefined => entries.find((e) => e.name === name);
export const findByReal = (real: string, entries: readonly ZmxEntry[]): ZmxEntry | undefined => entries.find((e) => e.real === real);

/** Worker reservations use the published address, including its entire name. */
export const findBySessionId = (sessionId: string, entries: readonly ZmxEntry[]): ZmxEntry | undefined =>
  entries.find(e => protocol.tmuxNameToSessionId(e.name) === sessionId);

/** 每个会话前台在跑什么：前台进程组与命令名（对齐 tmux 的 pane_current_command）。 */
async function withForeground(entries: readonly ZmxEntry[]): Promise<ZmxRunningEntry[]> {
  if (!entries.length) return [];
  const rows = await proc.processRows();
  return entries.map((e) => {
    const foreground = proc.foregroundGroup(e.pid, rows);
    // 组长已经退出（组里还有别的进程）时退到会话首进程
    return { ...e, foreground, command: proc.foregroundCommand(foreground, rows) ?? proc.foregroundCommand(e.pid, rows) ?? '' };
  });
}

/** 再加上当前目录（对齐 tmux 的 pane_current_path）。macOS 上要跑 lsof，用不到目录的地方只调 withForeground。 */
async function withProcInfo(entries: readonly ZmxEntry[]): Promise<ZmxProcEntry[]> {
  const running = await withForeground(entries);
  const cwds = await proc.cwdOf(running.flatMap((e) => [e.foreground, e.pid]));
  return running.map((e) => ({ ...e, cwd: cwds.get(e.foreground) || cwds.get(e.pid) || '' }));
}

/** 会话列表（形状与 tmux 后端的 getTmuxSessions 一致，多一个 backend）。活动时间是最近一次取屏幕时记下的（见下面的「活跃度」）。 */
export async function listSessions(sessions?: readonly ZmxEntry[]): Promise<ListedSession[]> {
  return (await withProcInfo(sessions ?? await list())).map((e) => toRow(e, e.cwd));
}

function toRow(e: ZmxEntry, cwd: string): ListedSession {
  return {
    tmuxName: e.name,
    sessionIdPrefix: protocol.tmuxNameToSessionId(e.name),
    zmxName: e.real,
    pid: e.pid,
    cwd,
    // 新建时记的 hare.tool 优先：list 的 cmd 最多 256 字节，外层包着 bash -l -c，真正的程序名可能被截掉
    startCommand: e.tool || e.cmd,
    activityMs: seen.get(e.real)?.at ?? e.createdMs,
    createdMs: e.createdMs,
    backend: id,
    ...(e.workerLaunchId && { workerLaunchId: e.workerLaunchId }),
    ...(e.recoveryId && { recoveryId: e.recoveryId }),
  };
}

// Keep cached process metadata out of operations that require a live pane or cwd.
// Only the reporting client owns a snapshot, keyed by socket name across Hare renames.
interface ReportedSession {
  entry: ZmxEntry;
  row: ListedSession;
}

export class SessionInventory {
  #previous: Map<string, ReportedSession> | null = null;

  /** One scan at a time. watchScreens: look at every screen first, so that activityMs is as of now. */
  async scan({ watchScreens = false }: { watchScreens?: boolean } = {}): Promise<{ sessions: ListedSession[]; alive: Set<string> }> {
    const next = new Map<string, ReportedSession>();
    const { entries, alive } = await listSnapshot({ previousEntry: (real, detail) => {
      // On cold start the relay can still have persisted read receipts for this socket.
      if (!this.#previous) throw new Error(detail);
      console.error(`[zmx] ${detail}`);
      const cached = this.#previous.get(real);
      if (cached) next.set(real, cached);
      return cached?.entry;
    } });
    const fresh = entries.filter(entry => !next.has(entry.real));
    if (watchScreens) await watch(fresh, e => e.createdMs);
    const cwds = await this.#cwds(fresh);
    for (const entry of fresh) next.set(entry.real, { entry, row: toRow(entry, cwds.get(entry.real)!) });
    this.#previous = new Map(entries.map(entry => [entry.real, next.get(entry.real)!]));
    return { sessions: Array.from(this.#previous.values(), reported => reported.row), alive };
  }

  /** 机器忙得查不出当前目录时，用上次的（没有就空着）：不能因此看不到会话。 */
  async #cwds(entries: readonly ZmxEntry[]): Promise<Map<string, string>> {
    try {
      return new Map((await withProcInfo(entries)).map(e => [e.real, e.cwd]));
    } catch (error) {
      console.error(`[zmx] Reporting sessions with their last known directories: ${(error as Error).message}`);
      return new Map(entries.map(({ real, pid }) => {
        const before = this.#previous?.get(real);
        return [real, before?.entry.pid === pid ? before.row.cwd : ''];
      }));
    }
  }
}

/**
 * 还活着的会话的 zmx 名（台账据此摘掉已经结束的会话）。探测超时的会话（守护进程一时忙，list 里是 err=…）也算活着 ——
 * 只有 list 里彻底没有的才算结束。
 */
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

function toPane(e: ZmxRunningEntry): Pane {
  return {
    session: e.name, id: paneIdOf(e.real), index: PANE_INDEX, command: e.command,
    inMode: false, dead: false, pid: e.pid, foreground: e.foreground, active: true,
  };
}

/** 全部窗格：会话名 → [窗格]（每个会话恰好一个）。 */
export async function snapshotPanes(): Promise<Map<string, Pane[]>> {
  return new Map((await withForeground(await list())).map((e) => [e.name, [toPane(e)]]));
}

/** 一个会话的窗格，带当前目录。 */
export async function panesWithCwd(entry: ZmxEntry): Promise<ZmxPane[]> {
  return (await withProcInfo([entry])).map((e) => ({ ...toPane(e), cwd: e.cwd }));
}

/**
 * 窗格信息（台账要的位置 + 迁移要的进程信息合在一起）；会话不在了返回 null。
 * serverPid 恒为 0（没有共用的 server，台账的「同一个 server 里被 kill」判据不适用）。
 */
export async function paneInfo(paneId: string): Promise<(Pane & PaneLocation & PaneProcess) | null> {
  const entry = findByReal(realOfPane(paneId), await list());
  if (!entry) return null;
  const [info] = await withForeground([entry]);
  return { ...toPane(info as ZmxRunningEntry), paneIndex: PANE_INDEX, serverPid: 0 };
}

export const paneProcess = (paneId: string): Promise<PaneProcess | null> => paneInfo(paneId);

/** 几个会话的投递目标窗格，一次 ps 查完：会话的 zmx 名 → 窗格。 */
export async function resolvePanes(entries: readonly ZmxEntry[]): Promise<Map<string, PaneRef>> {
  return new Map((await withForeground(entries)).map((e) => [e.real, { id: paneIdOf(e.real), command: e.command, session: e.name }]));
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
  for (let suffix = 2; !real && (entries ? findByReal(zmxName, entries) : fs.existsSync(zx.sessionSocket(zmxName))); suffix++) {
    zmxName = entries ? `cc-${crypto.createHash('sha256').update(name + ':' + suffix).digest('hex').slice(0, 16)}`
      : `cc-${crypto.randomBytes(10).toString('hex')}`;
  }
  if (zmxName !== name) labels.push(`${NAME_LABEL}=${encodeNameLabel(name)}`);
  if (isLabelValue(tool)) labels.push(`${TOOL_LABEL}=${tool}`);
  labels.push(`hare.created=${crypto.randomUUID()}`);
  return { real: zmxName, labels };
}

/**
 * 建会话要的命令：node-pty 起 `zmx attach`，create.argv 是会话里跑的命令（zmx 直接 exec，不过 shell），不给就是登录 shell。
 * 只有本次会话的首进程会发布本次创建的标签。
 */
export function attachSpec(real: string, { env = process.env, create }: AttachOptions): AttachSpec {
  // attach --labels also relabels an existing socket. Only a newly created
  // session executes this command, so its receipt proves which create won.
  const argv = create.argv?.length ? create.argv : [env.SHELL || '/bin/sh', '-l'];
  const args = ['attach', real, '/bin/sh', '-c', 'zmx set "$ZMX_SESSION" "$1" && shift && exec "$@"', 'hare-zmx', create.labels.join(' '), ...argv];
  return { file: zx.ZMX_BIN, args, env: zx.attachEnv(env) };
}

/**
 * 等会话建好：守护进程能够回答，并且建会话时要打的标签已经打上。
 * 会话监听 socket 与首进程发布创建标签是两步。收到本次创建的标签后才能发布会话或转发 PTY。
 * exited：建会话的客户端已经退出。那之后再问最后一次。
 */
async function waitForSession(real: string, labels: readonly string[], exited: () => boolean): Promise<boolean> {
  const deadline = Date.now() + CREATE_WAIT_MS;
  for (;;) {
    const last = exited() || Date.now() >= deadline;
    const have = await onLine(real, line => line.labels()).catch(() => null);   // 还没监听
    if (have && labels.every(label => have.has(label))) return true;
    if (last) return false;
    await delay(20);
  }
}

export interface StartOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  size?: { cols: number; rows: number };
  create: AttachOptions['create'];
  /** 会话打印的东西，从第一个字节起。 */
  onData?: (data: string) => void;
}

/**
 * 起一个 `zmx attach` 把会话建出来：zmx 建会话必须有个带终端的客户端。没建起来时抛错，说明原因。
 * @returns 这个客户端，还连着；gone 在它退出时完成
 */
export async function startSession(real: string, { cwd, env = process.env, size = DEFAULT_SIZE, create, onData }: StartOptions): Promise<{ client: import('node-pty').IPty; gone: Promise<void> }> {
  const spec = attachSpec(real, { env, create });
  const pty: typeof import('node-pty') = require('node-pty');
  return whileNothingLists(async () => {
    const client = pty.spawn(spec.file, spec.args, { name: 'xterm-256color', ...size, cwd, env: spec.env });
    let output = '';
    let exited = false;
    const starting = client.onData((data) => { output += data; });
    if (onData) client.onData(onData);
    const gone = new Promise<void>((resolve) => { client.onExit(() => { exited = true; resolve(); }); });
    if (await waitForSession(real, create.labels, () => exited)) {
      starting.dispose();
      return { client, gone };
    }
    client.kill();
    // 给 PTY 尾部输出一次事件循环派发机会，避免刚写进来的报错信息丢失
    await delay(20);
    const lines = stripVTControlCharacters(output).split(/[\r\n]+/).map((l) => l.trim()).filter(Boolean);
    throw new Error(lines.pop() || `zmx 会话 ${real} 没有建起来（看 zmx 的日志目录 logs/）`);
  });
}

/**
 * 不经网页终端新建一个只有登录 shell 的会话（迁移的目标机、重启恢复用）。会话出现后客户端就断开（会话照常活着）。
 */
export const createShellSession = (name: string, options: ShellSessionOptions = {}): Promise<Outcome> =>
  changeSession([name], () => createSession(name, options));

async function createSession(name: string, { cwd, env, tool, real: wanted, argv, recoveryId, workerLaunchId }: ShellSessionOptions): Promise<Outcome> {
  const entries = await list({ requireAll: !!workerLaunchId });
  const namesake = workerLaunchId ? findBySessionId(protocol.tmuxNameToSessionId(name), entries) : findByName(name, entries);
  if (namesake) return { ok: false, error: `已存在同名会话: ${name}` };
  if (wanted && (!fitsAsRealName(wanted) || findByReal(wanted, entries))) return { ok: false, error: `zmx 会话名 ${wanted} 已被占用或在现在的 socket 目录下放不下` };
  const { real, labels } = planNew(name, { tool, real: wanted, entries: workerLaunchId ? entries : undefined });
  if (recoveryId) labels.push(`hare.recovery=${recoveryId}`);
  if (workerLaunchId) labels.push(`hare.worker=${workerLaunchId}`);
  try {
    const { client, gone } = await startSession(real, { cwd, env, create: { labels, argv } });
    // 会话的尺寸归它管，它走了才轮得到网页终端
    client.kill();
    await gone;
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
  if (workerLaunchId) {
    // A native zmx client can claim the plain name while our cc- socket is being created.
    // Both spellings have one public address. Withdraw only the socket bearing our receipt.
    const id = protocol.tmuxNameToSessionId(name);
    const live = await list({ requireAll: true });
    if (live.some(e => e.real !== real && protocol.tmuxNameToSessionId(e.name) === id)) {
      if (findByReal(real, live)?.workerLaunchId === workerLaunchId) {
        const removed = await killSession(real);
        if (!removed.ok) throw new Error(removed.error);
      }
      return { ok: false, error: `已存在同名会话: ${id}` };
    }
  }
  return { ok: true };
}

export async function killSession(real: string): Promise<Outcome> {
  const r = await zx.execZmx(['kill', real]);
  if (!r.ok) return { ok: false, error: r.error || r.stdout.trim() };
  // `zmx kill` 发完请求就返回，守护进程随后才退出、socket 才消失（实测几十毫秒内还列得出来）。
  // 收到请求还不能确认停止，等对应的 socket 消失再发成功回执。
  const deadline = Date.now() + KILL_WAIT_MS;
  const socket = zx.sessionSocket(real);
  while (fs.lstatSync(socket, { throwIfNoEntry: false })) {
    if (Date.now() >= deadline) return { ok: false, error: `zmx session still present after kill: ${real}` };
    await delay(20);
  }
  return { ok: true };
}

/** 改名 = 改 hare.name 标签（zmx 名不变）。调用方已经清洗过新名字并查过不重名。 */
export async function renameSession(real: string, newName: string): Promise<Outcome> {
  // 改回 zmx 名本身就把标签摘掉（`k=` 是删除）
  const value = newName === real ? '' : encodeNameLabel(newName);
  const r = await zx.execZmx(['set', real, `${NAME_LABEL}=${value}`]);
  return r.ok ? { ok: true } : { ok: false, error: r.error || 'zmx set 失败' };
}

// ── 输入 ───────────────────────────────────────────────────

/**
 * 括号粘贴 + 回车，一次写入（与 tmux 的 load-buffer / paste-buffer -p / send-keys Enter 同效）。
 * 程序开了括号粘贴（快照里有 \e[?2004h）才包标记，没开就原文送 —— tmux 的 paste-buffer -p 也是看窗格的这个模式。
 * 正文里的换行按终端粘贴的习惯写成 \r。
 * @param compose 写入前的最后一刻给出正文，之后马上写；给出 null 就什么也不写
 * 写不进去时抛错：会话不在了，或者不应答
 */
export function paste(paneId: string, compose: () => string | null): Promise<void> {
  return onLine(realOfPane(paneId), async (line) => {
    const bracketed = (await line.screen({ format: 'vt' })).includes('\x1b[?2004h');
    const body = compose()?.replace(/\n/g, '\r');
    if (body === undefined) return;
    await line.type(bracketed ? `\x1b[200~${body}\x1b[201~\r` : `${body}\r`);
  });
}

/** 往会话里送一行并回车。 */
export function sendLine(paneId: string, text: string): Promise<void> {
  return onLine(realOfPane(paneId), line => line.type(`${text}\r`));
}

export const sendEnter = (paneId: string): Promise<void> => sendLine(paneId, '');

/** 在会话的显示里插一行提示（`zmx print`：只进显示与回滚，程序收不到）。 */
export async function notify(pane: Pick<PaneProcess, 'id'>, text: string): Promise<void> {
  await zx.execZmx(['print', realOfPane(pane.id)], { input: `\r\n\x1b[33m[hare]\x1b[0m ${text}\r\n` });
}

// ── 抓屏 ───────────────────────────────────────────────────

/** 当前屏的文字。 */
export const screenText = (paneId: string): Promise<string> => onLine(realOfPane(paneId), line => line.screen());

/** 一个窗格最后 lines 行纯文本；truncated = 上面还有没取到的内容。形状同 messaging/capture.js 的 capturePane。会话不在了返回 null。 */
export async function capturePane(paneId: string, lines: number): Promise<Capture | null> {
  const text = await onLine(realOfPane(paneId), line => line.screen({ above: lines })).catch(() => null);
  if (text === null) return null;
  const rows = text.replace(/\s+$/, '').split('\n');
  return { text: rows.slice(-lines).join('\n'), truncated: rows.length > lines };
}

/**
 * 光标所在行的文字（提示符画出来了没有）。--vt 快照结尾是光标位置 `\e[<行>;<列>H`，行号从 1 起，
 * 与 --screen 纯文本的行一一对应（中间的空行保留，结尾的空行被截掉 —— 光标停在那里时就是空串）。
 */
export async function cursorLine(paneId: string): Promise<string | null> {
  const screens = await onLine(realOfPane(paneId), line => Promise.all([line.screen({ format: 'vt' }), line.screen()])).catch(() => null);
  if (!screens) return null;
  const [vt, plain] = screens;
  // eslint-disable-next-line no-control-regex -- 找的就是光标定位序列
  const last = [...vt.matchAll(/\x1b\[(\d+);\d+H/g)].pop();
  if (!last) return null;
  return (plain.split('\n')[Number(last[1]) - 1] || '').replace(/\s+$/, '');
}

// ── 活跃度 ─────────────────────────────────────────────────

// zmx 名 → { hash, at }。zmx 不记「最后输出时间」，这里记「上一次看到屏幕内容变化的时刻」：
// 工作中的 agent 一直在刷动画 / 计时，屏幕每秒都在变；停了就不变。第一次见到的会话记成它的创建时间
// （没有证据说它最近动过）。精度 = 看屏幕的间隔（工作中的 2.5 秒，其余 60 秒）。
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

/** 看一眼这几个会话的屏幕，返回最后一次变化的时间。取不到屏幕的会话没有；某个会话不应答时不耽误别的。 */
async function watch(entries: readonly ZmxEntry[], firstSeenAt: (e: ZmxEntry) => number): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const pending = [...entries];
  const worker = async (): Promise<void> => {
    for (let e = pending.shift(); e; e = pending.shift()) {
      const screen = await screenText(paneIdOf(e.real)).catch(() => null);
      if (screen !== null) out.set(e.name, recordScreen(e.real, screen, firstSeenAt(e)));
    }
  };
  await Promise.all(Array.from({ length: SAMPLE_CONCURRENCY }, worker));
  return out;
}

/**
 * 状态轮询用：names 这几个会话最后一次屏幕变化的时间（毫秒）。entries 是同一轮 listSnapshot 的清单，顺带据此清掉
 * 已经不在的会话的记录。没有基线的会话（从没取到过它的屏幕）算「刚刚还在动」：只看了一眼，说明不了它早就停了。
 * @returns Hare 会话名 → 时间；不在清单里、取不到屏幕的会话没有
 */
export async function activity(entries: readonly ZmxEntry[], names: readonly string[]): Promise<Map<string, number>> {
  const alive = new Set(entries.map((e) => e.real));
  for (const real of [...seen.keys()]) if (!alive.has(real)) seen.delete(real);
  return watch(entries.filter((e) => names.includes(e.name)), Date.now);
}

// ── codex 抽鞭子 ───────────────────────────────────────────

/**
 * 最近一处容量 / 限流错误在整份回滚里的行号（从顶上数），没有为 -1；取不到回滚为 null。
 * 行号随滚屏不变，重新 attach 回放多少遍都是同一个值，新打印的错误才更大。
 * （回滚写满 10000 行后顶上开始丢行，行号不再增长 —— tmux 的 history-limit 写满时同样如此。）
 */
export async function whipErrorLine(real: string, matches: (text: string) => boolean): Promise<number | null> {
  const text = await onLine(real, line => line.history()).catch(() => null);
  if (text === null) return null;
  const rows = text.split('\n');
  return rows.findLastIndex((row, y) => matches(row + (rows[y + 1] || '')));
}

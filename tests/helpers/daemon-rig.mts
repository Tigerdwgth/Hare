// tests/helpers/daemon-rig.mts
// 「一台开发机」的端到端测试台：本进程里的真 relay（helpers/real-relay.js）+ 按需起停的真 daemon 子进程
// （bin/cli.js --daemon start --foreground）+ 管理员浏览器连接。默认后端与重启恢复的测试（zmx-default-backend、
// zmx-restore-e2e）都要「换配置重启 daemon」「停掉 daemon 再起」，起停与等待的样板放在这里。
//
// 隔离：
//   - HOME / HARE_HOME / IPC 目录都在本测试自己的临时目录里；
//   - zmx：给了 IsolatedZmx 就用它的私有 socket 目录（HARE_ZMX_DIR），去掉 ZMX_DIR / ZMX_SESSION；
//   - daemon 只按 PID 收（SIGTERM 自己起的那个子进程）。
// 一个测试进程只能起一个 relay（real-relay.js 用进程级的库路径与 global.relayServer），所以一台机器一个测试文件。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { removeDir } from './remove-dir.mts';
import { stopChild } from './stop-child.mts';
import type { ChildProcess } from 'node:child_process';
import type { EnvPatch, IsolatedZmx } from './isolated-zmx.mts';
import { startRealRelay, sessionOwners } from './legacy.mts';
import type { BindingEntry, BrowserSocket, RealRelay, RelaySession } from './legacy.mts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
export const CLI = path.join(ROOT, 'bin', 'cli.js');
const STATUS = path.join(ROOT, 'hooks', 'status.js');

export interface RigOptions {
  machine: string;
  /** 临时目录前缀。 */
  prefix: string;
  zmx: IsolatedZmx | null;
  /** relay 监听的地址，默认 127.0.0.1。 */
  host?: string;
  /** 这台机器所有进程多带的环境变量（值为 undefined 表示去掉）。 */
  extraEnv?: EnvPatch;
  /** 归 admin 的 sessionId（浏览器要看得到、能操作）。 */
  owned: string[];
}

export interface LogMark {
  out: number;
  log: number;
}

export interface DaemonRig {
  data: string;
  home: string;
  hareHome: string;
  daemonLog: string;
  relay: RealRelay;
  browser: BrowserSocket;
  /** daemon / CLI / hook / 会话里的进程用的环境。 */
  env(extra?: EnvPatch): NodeJS.ProcessEnv;
  /** 写 config.json（centralServer 等必填项已带上，extra 浅合并在最后）。 */
  writeConfig(extra?: Record<string, unknown>): void;
  /** 起 daemon，等它连上 relay 并报过会话列表。extra：只给这一次启动的环境变量。 */
  startDaemon(extra?: EnvPatch): Promise<ChildProcess>;
  /** 按 PID 停掉当前 daemon，等它退出、relay 上的连接断开。 */
  stopDaemon(): Promise<void>;
  sessionOf(id: string): RelaySession | undefined;
  toRelay(m: Record<string, unknown>): void;
  /** 浏览器从某条消息起收到的某个会话的终端输出。 */
  ptyText(sessionId: string, from?: number): string;
  bindings(): Record<string, BindingEntry | undefined>;
  /** 以会话里 agent 的身份跑真 hooks/status.js（identity 是会话里的进程看到的 ZMX_SESSION / ZMX_DIR）。 */
  hookFrom(identity: EnvPatch, input: Record<string, string>): void;
  /** daemon 两处输出（stdout/stderr 与 daemon 自己写的 <HARE_HOME>/daemon.log）现在各有多长。 */
  logMark(): LogMark;
  /** 从 mark 起两处输出新增的部分（拼在一起）。 */
  logSince(mark?: LogMark): string;
  close(): Promise<void>;
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

export async function until<T>(pred: () => T | Promise<T>, what: string, ms: number = 15000, context: () => string = () => ''): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`超时：${what}\n${context()}`);
    await sleep(100);
  }
}

export async function createDaemonRig({ machine, prefix, zmx, host, extraEnv = {}, owned }: RigOptions): Promise<DaemonRig> {
  const data = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const home = path.join(data, 'home');
  const hareHome = path.join(data, 'hare');
  const ipcDir = path.join(data, 'ipc');
  const daemonLog = path.join(data, 'daemon.log');
  for (const d of [home, hareHome, ipcDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  const relay = await startRealRelay({ dataDir: data, machineId: machine, ...(host && { host }) });
  let browser: BrowserSocket;
  try {
    const owners = sessionOwners();
    for (const id of owned) owners.setOwner(machine, id, 'admin');
    browser = await relay.openAdminBrowser();
  } catch (error) {
    await relay.close();
    fs.rmSync(data, { recursive: true, force: true });
    throw error;
  }
  let daemon: ChildProcess | null = null;

  function env(extra: EnvPatch = {}): NodeJS.ProcessEnv {
    const base: EnvPatch = {
      HOME: home, HARE_HOME: hareHome, CLAUDE_HOOKS_FEISHU_IPC_DIR: ipcDir, SHELL: '/bin/sh', ENV: undefined, BASH_ENV: undefined,
      HARE_MACHINE_ID: undefined, TAILSCALE_SOCKS5: undefined, CLAUDECODE: undefined, LANG: 'en_US.UTF-8',
      ZMX_DIR: undefined, ZMX_SESSION: undefined, ZMX_SESSION_PREFIX: undefined,
      // 在 Hare 自己的终端里跑测试时带着这几个，不去掉就会装进、写进正在用的那一份
      HARE_PREFIX: undefined, HARE_APP_DIR: undefined, HARE_BIN_DIR: undefined, HARE_NODE: undefined, CLAUDE_CONFIG_DIR: undefined, XDG_CONFIG_HOME: undefined,
      ...(zmx ? { HARE_ZMX_DIR: zmx.dir, HARE_ZMX_GUARD: '1' } : { HARE_ZMX_DIR: undefined }),
      ...extraEnv,
      ...extra,
    };
    const e: NodeJS.ProcessEnv = { ...process.env };
    for (const [k, v] of Object.entries(base)) {
      if (v === undefined) delete e[k];
      else e[k] = v;
    }
    return e;
  }

  const read = (file: string): string => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '');
  const ownLog = path.join(hareHome, 'daemon.log');
  const logMark = (): LogMark => ({ out: read(daemonLog).length, log: read(ownLog).length });
  const logSince = (mark: LogMark = { out: 0, log: 0 }): string => `${read(daemonLog).slice(mark.out)}${read(ownLog).slice(mark.log)}`;
  const tail = (): string => logSince().slice(-2000);
  // Connected is not enough: what it can do comes with its first message. Its sessions may come much later, while it recovers
  const online = (): boolean => !!relay.relay.machines.get(machine)?.capabilities?.length;

  async function stopDaemon(): Promise<void> {
    const child = daemon;
    daemon = null;
    if (!child) return;
    await stopChild(child);
    await until(() => !relay.relay.machines.has(machine), 'relay 上的连接断开', 10000, tail);
  }

  return {
    data, home, hareHome, daemonLog, relay, browser, env, logMark, logSince,
    writeConfig(extra = {}) {
      fs.writeFileSync(path.join(hareHome, 'config.json'), JSON.stringify({
        machineId: machine, defaultWorkDir: data,
        centralServer: { enabled: true, url: relay.wsUrl, machineToken: relay.machineToken, machineId: machine },
        ...extra,
      }), { mode: 0o600 });
    },
    stopDaemon,
    async startDaemon(extra = {}) {
      const log = fs.openSync(daemonLog, 'a');
      const child = spawn(process.execPath, [CLI, '--daemon', 'start', '--foreground'], { env: env(extra), stdio: ['ignore', log, log] });
      fs.closeSync(log);
      daemon = child;
      // 平时一两秒；负载 70 的机器上光是启动就要二十多秒
      await until(() => online() || child.exitCode !== null, 'daemon 连上 relay 并报会话列表', 120_000, tail);
      if (child.exitCode !== null) throw new Error(`daemon 启动即退出（${child.exitCode}）\n${tail()}`);
      return child;
    },
    sessionOf: (id) => relay.relay.machines.get(machine)?.sessions?.find((s) => s.sessionId === id),
    toRelay: (m) => browser.send(JSON.stringify({ machineId: machine, ...m })),
    ptyText: (sessionId, from = 0) => browser.msgs.slice(from)
      .filter((m) => m.type === 'pty_data' && m.sessionId === sessionId).map((m) => Buffer.from(m.data || '', 'base64').toString()).join(''),
    bindings() {
      const file = path.join(hareHome, 'agent-bindings.json');
      if (!fs.existsSync(file)) return {};
      return JSON.parse(fs.readFileSync(file, 'utf8')).zmxSessions;
    },
    hookFrom(identity, input) {
      spawnSync(process.execPath, [STATUS], {
        input: JSON.stringify({ cwd: data, transcript_path: '/x/.claude/p.jsonl', ...input }),
        env: env(identity), stdio: ['pipe', 'ignore', 'ignore'],
      });
    },
    async close() {
      browser.close();
      try {
        await stopDaemon();
      } finally {
        await relay.close();
        // 会话的工作目录、agent 的对话与日志都在 data 里：先结束会话再删，否则边删边写会 ENOTEMPTY。
        // 会话结束后它里面的进程退出还要一点时间。
        zmx?.endSessions();
        removeDir(data);
      }
    },
  };
}

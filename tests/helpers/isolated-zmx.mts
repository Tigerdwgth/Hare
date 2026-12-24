// tests/helpers/isolated-zmx.mts
// 测试专用的私有 zmx socket 目录：
//   - zmx 没有「server」，隔离靠 socket 目录：每个测试文件一个自己建的目录，经 ZMX_DIR 显式传给每一次 zmx 调用；
//     环境里去掉 ZMX_SESSION / ZMX_SESSION_PREFIX / ZMX_DIR —— 从某个 zmx 会话里跑测试时，带着 ZMX_SESSION 的
//     `zmx attach` 会变成「让外层客户端切换会话」；
//   - 目录放在 /tmp 下：unix socket 路径上限 104 字节（Linux 108），zmx 按 目录 + '/' + 会话名 算，目录必须短；
//   - 被测代码经 lib/terminal/zmx-exec.mts 调 zmx，认 HARE_ZMX_DIR；进程内调 lib 的测试用 useInProcess()；
//   - 哨兵：require 本文件即设 HARE_ZMX_GUARD=1（`node --test` 子进程另有 NODE_TEST_CONTEXT），此后 lib 里任何
//     没指定目录的 zmx 调用直接抛错，绝不会落到用户默认目录里的会话上；
//   - 收尾：逐个 `zmx kill` 这个目录里的会话（都是本测试建的），再删目录。不按名字杀进程。
//   - 机器上没装 zmx（或版本太旧）时 createIsolatedZmx() 返回 null，调用方据此**明确跳过**并写明原因（zmxSkipReason）。
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { removeDir } from './remove-dir.mts';
import type { SpawnSyncOptions, SpawnSyncReturns } from 'node:child_process';
import pty from 'node-pty';
import versionCompare from '../../lib/version-compare.js';
import { ENV_DIR, ENV_GUARD, MIN_VERSION } from '../../lib/terminal/zmx-exec.mts';

process.env[ENV_GUARD] = '1';

const SHORT_TMP = '/tmp';
const ZMX_VARS = ['ZMX_DIR', 'ZMX_SESSION', 'ZMX_SESSION_PREFIX'] as const;

/** 环境变量的增减：值为 undefined 表示去掉该变量。 */
export type EnvPatch = Record<string, string | undefined>;

export interface StartOptions {
  cwd?: string;
  env?: EnvPatch;
  /** 建会话时打的标签（`k=v`）。 */
  labels?: string[];
  cols?: number;
  rows?: number;
}

export interface IsolatedZmx {
  /** 私有 socket 目录。 */
  dir: string;
  /** 真 zmx 的绝对路径。 */
  real: string;
  /** 给子进程（daemon / CLI / hook）用的环境。 */
  env(extra?: EnvPatch): NodeJS.ProcessEnv;
  /** 直接调真 zmx，显式 ZMX_DIR（测试自己用）。 */
  zmx(args: string[], opts?: SpawnSyncOptions & { env?: EnvPatch }): SpawnSyncReturns<string>;
  /** 本目录里现有的会话名。 */
  names(): string[];
  /** 像用户在自己终端里敲 `zmx attach <name> <命令…>` 那样建一个会话。 */
  start(name: string, argv?: string[], opts?: StartOptions): void;
  /** 让本测试进程里直接调用的 lib 代码用这个私有目录（kill() 时还原）。 */
  useInProcess(): void;
  /** 会话当前屏的纯文本。 */
  screen(name: string): string;
  /** 像人一样往会话里敲一行并回车。 */
  type(name: string, text: string): void;
  send(name: string, bytes: string): void;
  /** 只结束本目录里的全部会话（逐个按名字 `zmx kill`，等它们都从列表里消失），目录和环境不动。 */
  endSessions(): void;
  /** 结束本目录里的全部会话（逐个按名字 `zmx kill`），删目录，还原环境。 */
  kill(): void;
}

export function realZmxPath(): string | null {
  const r = spawnSync('/bin/sh', ['-c', 'command -v zmx'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** 装着的 zmx 版本（拿一个临时目录问，问完即删：任何 zmx 命令都会创建它的 socket 目录）。 */
function installedVersion(real: string): string | null {
  const dir = fs.mkdtempSync(path.join(SHORT_TMP, 'hzv-'));
  try {
    const r = spawnSync(real, ['version'], { encoding: 'utf8', timeout: 5000, env: { PATH: process.env.PATH, HOME: process.env.HOME, ZMX_DIR: dir } });
    const m = r.status === 0 ? /^zmx\s+(\d+\.\d+\.\d+)/m.exec(r.stdout || '') : null;
    return m ? (m[1] as string) : null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** 不能跑 zmx 测试的原因；能跑返回 false（直接当 node:test 的 skip 选项用）。 */
export function zmxSkipReason(): string | false {
  const real = realZmxPath();
  if (!real) return '本机没有装 zmx（https://zmx.sh/getting-started），zmx 后端的测试跳过';
  const version = installedVersion(real);
  if (!version) return 'zmx version 读不出版本号，zmx 后端的测试跳过';
  if (versionCompare.compareVersions(version, MIN_VERSION) < 0) return `本机 zmx ${version} 低于 ${MIN_VERSION}，zmx 后端的测试跳过`;
  return false;
}

/**
 * @param prefix mkdtemp 前缀（尽量短）
 * @returns 机器上没有可用的 zmx 时返回 null
 */
export function createIsolatedZmx(prefix: string = 'hzx-'): IsolatedZmx | null {
  if (zmxSkipReason()) return null;
  const real = realZmxPath() as string;
  const dir = fs.mkdtempSync(path.join(SHORT_TMP, prefix));   // mkdtemp 建出来就是 0700

  /** 给子进程（daemon / CLI / hook）用的环境。值为 undefined 表示去掉该变量。 */
  function env(extra: EnvPatch = {}): NodeJS.ProcessEnv {
    const e: NodeJS.ProcessEnv = { ...process.env, [ENV_DIR]: dir, [ENV_GUARD]: '1' };
    for (const k of ZMX_VARS) delete e[k];
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete e[k];
      else e[k] = v;
    }
    return e;
  }

  /** 直接调真 zmx，显式 ZMX_DIR（测试自己用）。 */
  function zmx(args: string[], opts: SpawnSyncOptions & { env?: EnvPatch } = {}): SpawnSyncReturns<string> {
    return spawnSync(real, args, { timeout: 5000, ...opts, encoding: 'utf8', env: { ...env(opts.env), ZMX_DIR: dir } });
  }

  const names = (): string[] => (zmx(['list', '--short']).stdout || '').split('\n').filter(Boolean);
  function endSessions(): void {
    for (const name of names()) zmx(['kill', name], { stdio: 'ignore' });
    for (const deadline = Date.now() + 5000; names().length && Date.now() < deadline;) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }

  /**
   * 像用户在自己终端里敲 `zmx attach <name> <命令…>` 那样建一个会话：起一个带终端的客户端，会话出现后断开客户端
   * （会话照常活着）。会话里的进程继承 extraEnv 与 ZMX_DIR。
   */
  function start(name: string, argv: string[] = [], { cwd = process.cwd(), env: extraEnv = {}, labels = [], cols = 120, rows = 40 }: StartOptions = {}): void {
    const args = ['attach', ...(labels.length ? ['--labels', labels.join(' ')] : []), name, ...argv];
    const client = pty.spawn(real, args, { name: 'xterm-256color', cols, rows, cwd, env: { ...env(extraEnv), ZMX_DIR: dir, ZMX_NO_DETACH_KEY: '1' } });
    let output = '';
    client.onData((d: string) => { output += d; });
    const deadline = Date.now() + 5000;
    // get 成功回答才算建好；启动时不能用 list，它会误删刚 bind、还没 listen 的 socket。
    // 标签是客户端在会话建起来之后才写的：等它写完再断开客户端，否则会话留下来却没有标签
    const labelled = (): boolean => {
      const r = zmx(['get', name]);
      if (r.status !== 0) return false;
      const have = new Set(r.stdout.split(/\s+/));
      return labels.every((kv) => have.has(kv));
    };
    while (!labelled()) {
      if (Date.now() > deadline) {
        try { client.kill(); } catch { /* 已退出 */ }
        throw new Error(`zmx 会话 ${name} 没有建起来：${output}`);
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
    client.kill();
  }

  // useInProcess() 之前的 process.env 取值，kill() 时还原
  let saved: EnvPatch | null = null;

  /** 让本测试进程里直接调用的 lib 代码用这个私有目录（kill() 时还原）。 */
  function useInProcess(): void {
    if (!saved) saved = Object.fromEntries([ENV_DIR, ...ZMX_VARS].map((k) => [k, process.env[k]]));
    process.env[ENV_DIR] = dir;
    for (const k of ZMX_VARS) delete process.env[k];
  }

  return {
    dir, real, env, zmx, names, start, useInProcess,
    screen: (name: string): string => zmx(['history', '--screen', name]).stdout || '',
    send(name, bytes) {
      const result = zmx(['send', name], { input: bytes });
      if (result.status !== 0) throw new Error(result.stderr);
    },
    type: (name: string, text: string): void => { zmx(['send', name], { input: `${text}\r` }); },
    endSessions,
    /** 结束本目录里的全部会话（逐个按名字 `zmx kill`），删目录，还原环境。 */
    kill(): void {
      endSessions();
      removeDir(dir);
      if (saved) {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        saved = null;
      }
    },
  };
}

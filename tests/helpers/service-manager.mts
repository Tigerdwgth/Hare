// tests/helpers/service-manager.mts
// launchctl / systemctl --user 的替身，给测试的 PATH 用：不碰本机的 launchd / systemd，但按单元里写的命令和环境**真的把进程起起来**
// （环境只有单元里写的那些，和真的托管一样），退出了再拉起来：launchd 两次启动至少隔 respawnMs，systemd 是退出之后等 respawnMs，真的都是 10 秒。
// 每个单元一个看守进程（PID 在 $SVC_DIR/keeper），它管着的进程记在 $SVC_DIR/pid，单元文件记在 $SVC_DIR/unit，收到的命令记在 $SVC_DIR/calls.log。
// 收尾用 stopManaged()。测试进程没了，看守也会停。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { ChildProcess } from 'node:child_process';

const SELF = import.meta.filename;
const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });

/** 什么都不做的替身：usable = 服务管理能用（没有单元加载着）；不能用时照没有人登录桌面的 Mac、没有 systemd 的容器那样回答。 */
export function installIdleServiceManager(bin: string, usable: boolean): void {
  const label = 'case "$*" in "print gui/"*/*) exit 113;; esac';
  const scripts = usable ? { launchctl: label, systemctl: 'exit 0' } : {
    launchctl: 'echo "Could not find domain for user gui: $(id -u)" >&2; exit 112',
    systemctl: 'echo "Failed to connect to bus: No medium found" >&2; exit 1',
  };
  for (const [name, script] of Object.entries(scripts)) fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
}

/** 在 bin 里放好 launchctl 与 systemctl，状态写在 dir。 */
export function installServiceManager(bin: string, dir: string, { respawnMs = 10_000 }: { respawnMs?: number } = {}): void {
  fs.mkdirSync(dir, { recursive: true });
  const env = `SVC_DIR='${dir}' SVC_RESPAWN_MS=${respawnMs} SVC_TEST_PID=${process.pid}`;
  for (const name of ['launchctl', 'systemctl']) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${env} exec '${process.execPath}' '${SELF}' ${name} "$@"\n`, { mode: 0o755 });
  }
}

export const serviceCalls = (dir: string): string => fs.readFileSync(path.join(dir, 'calls.log'), 'utf8');

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

/** $SVC_DIR 里 name 这个文件记的进程，已经退出的算没有。 */
function recorded(dir: string, name: 'keeper' | 'pid'): number | null {
  const file = path.join(dir, name);
  const pid = fs.existsSync(file) ? Number(fs.readFileSync(file, 'utf8')) : 0;
  return pid && alive(pid) ? pid : null;
}

/** 停掉替身托管的那个进程，等它和看守都退出。 */
export async function stopManaged(dir: string): Promise<void> {
  const keeper = recorded(dir, 'keeper');
  if (!keeper) return;
  process.kill(keeper, 'SIGTERM');
  for (let i = 0; i < 200 && alive(keeper); i += 1) await sleep(50);
}

const unxml = (s: string): string => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

function readUnit(file: string): { command: string[]; env: Record<string, string>; log: string | null } {
  const text = fs.readFileSync(file, 'utf8');
  if (file.endsWith('.plist')) {
    const strings = (s: string) => [...s.matchAll(/<string>(.*?)<\/string>/g)].map((m) => unxml(m[1]!));
    const env = Object.fromEntries([...text.split('<key>EnvironmentVariables</key>')[1]!.split('</dict>')[0]!
      .matchAll(/<key>(.*?)<\/key><string>(.*?)<\/string>/g)].map((m) => [m[1]!, unxml(m[2]!)]));
    return { command: strings(text.split('</array>')[0]!.split('<array>')[1]!), env, log: strings(text.split('<key>StandardOutPath</key>')[1]!)[0]! };
  }
  const env = Object.fromEntries([...text.matchAll(/^Environment="?([^=]+)=(.*?)"?$/gm)].map((m) => [m[1]!, m[2]!]));
  return { command: /^ExecStart=(.*)$/m.exec(text)![1]!.split(' '), env, log: null };
}

function startUnit(file: string): ChildProcess {
  const { command, env, log } = readUnit(file);
  const out = log ? fs.openSync(log, 'a') : 'ignore';
  const child = spawn(command[0]!, command.slice(1), { env: { HOME: process.env.HOME, PATH: process.env.PATH, ...env }, stdio: ['ignore', out, out], detached: true });
  if (typeof out === 'number') fs.closeSync(out);
  return child;
}

/** 看守：起单元里的命令，退出了隔一会儿再起，直到收到 SIGTERM。 */
async function keep(dir: string, file: string): Promise<void> {
  const pause = Number(process.env.SVC_RESPAWN_MS);
  let child: ChildProcess | null = null;
  let stopping = false;
  const stop = () => { stopping = true; child?.kill('SIGTERM'); };
  process.on('SIGTERM', stop);
  const watch = setInterval(() => { if (!alive(Number(process.env.SVC_TEST_PID))) stop(); }, 1000);
  while (!stopping) {
    const startedAt = Date.now();
    child = startUnit(file);
    fs.writeFileSync(path.join(dir, 'pid'), String(child.pid));
    await once(child, 'exit');
    const next = file.endsWith('.plist') ? startedAt + pause : Date.now() + pause;
    while (!stopping && Date.now() < next) await sleep(50);
  }
  clearInterval(watch);
}

async function load(dir: string, file: string): Promise<void> {
  fs.rmSync(path.join(dir, 'pid'), { force: true });
  const keeper = spawn(process.execPath, [SELF, 'keep', file], { detached: true, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'keeper'), String(keeper.pid));
  fs.writeFileSync(path.join(dir, 'unit'), file);
  keeper.unref();
  while (!fs.existsSync(path.join(dir, 'pid'))) await sleep(20);
}

/** 加载着的单元里写的环境变量；没有加载着为空。 */
const loadedEnv = (dir: string): Array<[string, string]> =>
  (recorded(dir, 'keeper') ? Object.entries(readUnit(fs.readFileSync(path.join(dir, 'unit'), 'utf8')).env) : []);

async function main(name: string, args: string[]): Promise<number> {
  const dir = process.env.SVC_DIR!;
  if (name === 'keep') { await keep(dir, args[0]!); return 0; }
  fs.appendFileSync(path.join(dir, 'calls.log'), `${name} ${args.join(' ')}\n`);
  if (name === 'launchctl') {
    if (args[0] === 'bootout') await stopManaged(dir);
    if (args[0] === 'bootstrap') await load(dir, args[2]!);
    if (args[0] === 'print' && args[1]!.split('/').length === 3) {   // 只有 gui/<uid> 时问的是本人登录了没有
      if (!recorded(dir, 'keeper')) return 113;   // 没有加载着
      console.log(`\tstate = ${recorded(dir, 'pid') ? 'running' : 'spawn scheduled'}`);
      console.log(`\n\tenvironment = {\n${loadedEnv(dir).map(([k, v]) => `\t\t${k} => ${v}`).join('\n')}\n\t}`);
    }
    return 0;
  }
  if (args[1] === 'restart') {
    await stopManaged(dir);
    await load(dir, path.join(process.env.HOME!, '.config', 'systemd', 'user', args[2]!));
  }
  if (args[1] === 'show') console.log(loadedEnv(dir).map(([k, v]) => (/\s/.test(v) ? `"${k}=${v}"` : `${k}=${v}`)).join(' '));
  if (args[1] === 'is-active') {
    const state = recorded(dir, 'pid') ? 'active' : recorded(dir, 'keeper') ? 'activating' : 'inactive';
    console.log(state);
    return state === 'active' ? 0 : 3;
  }
  return 0;
}

if (process.argv[1] === SELF) process.exitCode = await main(process.argv[2]!, process.argv.slice(3));

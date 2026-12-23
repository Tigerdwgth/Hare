// tests/helpers/service-manager.mts
// launchctl / systemctl --user 的替身，给测试的 PATH 用：不碰本机的 launchd / systemd，但按单元里写的命令和环境**真的把进程起起来**
// （环境只有单元里写的那些，和真的托管一样）。每个单元一个进程，PID 记在 $SVC_DIR/pid，参数记在 $SVC_DIR/calls.log。
// 不模拟崩溃后的自动拉起。收尾用 stopManaged()。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const SELF = import.meta.filename;

/** 在 bin 里放好 launchctl 与 systemctl，状态写在 dir。 */
export function installServiceManager(bin: string, dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['launchctl', 'systemctl']) {
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nSVC_DIR='${dir}' exec '${process.execPath}' '${SELF}' ${name} "$@"\n`, { mode: 0o755 });
  }
}

export const serviceCalls = (dir: string): string => fs.readFileSync(path.join(dir, 'calls.log'), 'utf8');

function managedPid(dir: string): number | null {
  try {
    const pid = Number(fs.readFileSync(path.join(dir, 'pid'), 'utf8'));
    process.kill(pid, 0);
    return pid;
  } catch { return null; }
}

/** 停掉替身起的那个进程，等它退出。 */
export async function stopManaged(dir: string): Promise<void> {
  const pid = managedPid(dir);
  if (!pid) return;
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 100 && managedPid(dir); i += 1) await new Promise((r) => { setTimeout(r, 50); });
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

function startUnit(dir: string, file: string): void {
  const { command, env, log } = readUnit(file);
  const out = log ? fs.openSync(log, 'a') : 'ignore';
  const child = spawn(command[0]!, command.slice(1), { env: { HOME: process.env.HOME, PATH: process.env.PATH, ...env }, stdio: ['ignore', out, out], detached: true });
  fs.writeFileSync(path.join(dir, 'pid'), String(child.pid));
  child.unref();
}

async function main(name: string, args: string[]): Promise<number> {
  const dir = process.env.SVC_DIR!;
  fs.appendFileSync(path.join(dir, 'calls.log'), `${name} ${args.join(' ')}\n`);
  if (name === 'launchctl') {
    if (args[0] === 'bootout') await stopManaged(dir);
    if (args[0] === 'bootstrap') startUnit(dir, args[2]!);
    if (args[0] === 'print') {
      if (!managedPid(dir)) return 113;   // 没有加载着
      console.log('\tstate = running');
    }
    return 0;
  }
  if (args[1] === 'restart') {
    await stopManaged(dir);
    startUnit(dir, path.join(process.env.HOME!, '.config', 'systemd', 'user', args[2]!));
  }
  if (args[1] === 'is-active') {
    const running = managedPid(dir) !== null;
    console.log(running ? 'active' : 'inactive');
    return running ? 0 : 3;
  }
  return 0;
}

if (process.argv[1] === SELF) process.exitCode = await main(process.argv[2]!, process.argv.slice(3));

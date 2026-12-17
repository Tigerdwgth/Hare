// Tailcat 为 Dashboard 和临时文件传输建立独立的隧道。密钥通过 stdin 交给子进程。
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import paths from './paths.js';
import { buildInfo } from './version-info.mts';
import atomic from './atomic-file.js';
import { pairHub } from './pair-hub.mts';
import { RelayEntry, httpOrigin } from './relay-entry.mts';
import type { RelayTlsOptions } from './relay-http.mts';

const dir = path.join(import.meta.dirname, 'tailcat');
const binary = path.join(dir, 'bin', process.platform + '-' + process.arch);
const file = (name: string) => path.join(paths.getBaseDir(), 'pair', name);

// Release 自带可执行文件；源码安装只在显式使用 pair 时编译。
export function ensureBinary(): void {
  if (fs.existsSync(binary)) {
    // git pull 后不能沿用还不认识新命令的本地构建。整包里的程序已经随版本编译好。
    if (buildInfo().source === 'release') return;
    const built = fs.statSync(binary).mtimeMs;
    const sources = fs.readdirSync(dir).filter((f) => f === 'go.mod' || (f.endsWith('.go') && !f.endsWith('_test.go')));
    if (sources.every((f) => fs.statSync(path.join(dir, f)).mtimeMs <= built)) return;
  }
  console.error('正在编译 Tailcat …');
  try {
    execFileSync('go', ['build', '-ldflags=-s -w', '-o', binary, '.'], { cwd: dir, stdio: 'inherit' });
  } catch {
    throw new Error('编译 Tailcat 失败。源码版需要 Go 工具链和模块下载权限，也可以安装带预编译程序的 Hare 整包。');
  }
}

export function startTailcat(mode: string, options: object, log: (s: string) => void = console.error) {
  // Ctrl+C 会发给前台进程组。转发进程要等 CLI 发完注销消息再停，父进程退出时 stdin EOF 仍会收尾。
  const child = spawn(binary, [mode], { stdio: 'pipe', detached: mode === 'forward' });
  child.stdin.on('error', () => {}); // 启动失败由下面的 error / close 报告
  child.stdin.write(JSON.stringify(options) + '\n');
  let detail = '';
  createInterface({ input: child.stderr }).on('line', (line) => {
    detail = line;
    if (mode === 'forward') log('[tailcat] ' + line);
  });
  const done = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0 || child.killed) resolve();
      else reject(new Error(detail || 'Tailcat 提前退出'));
    });
  });
  const ready = new Promise<string>((resolve, reject) => {
    const output = createInterface({ input: child.stdout });
    output.once('line', (first) => {
      resolve(first);
      if (mode === 'send' || mode === 'recv') output.on('line', (line) => log('[tailcat] ' + line));
    });
    done.then(() => reject(new Error('Tailcat 没有返回启动结果')), reject);
  });
  return { ready, done, stop: () => child.kill() };
}

export function forward(address: string, port: number, log?: (s: string) => void) {
  return startTailcat('forward', { address, port }, log);
}

function allowedSshPeer(): string | undefined {
  return fs.existsSync(file('ssh-enabled')) ? fs.readFileSync(file('ssh-enabled'), 'utf8') : undefined;
}
export function enableSsh(peer?: string) {
  if (peer) atomic.writeFileAtomic(file('ssh-enabled'), peer);
  else fs.rmSync(file('ssh-enabled'), { force: true });
}

// 每次共享新建独立地址，不复用 Dashboard 入口；关闭共享即销毁。
export async function sshEndpoint() {
  const init = startTailcat('init', {});
  const identity = JSON.parse(await init.ready);
  await init.done;
  const job = startTailcat('serve', { identity, port: 22 });
  const address = await job.ready;
  return { address, stop: job.stop, done: job.done };
}

const identity = () => file('host.json');
export const hostStatus = () => file('ready.json');
export const savedAddress = () => file('address');

export function disableHost(): void {
  fs.rmSync(identity(), { force: true });
  fs.rmSync(hostStatus(), { force: true });
}

export async function enableHost(pid: number): Promise<string> {
  if (!fs.existsSync(identity())) {
    const init = startTailcat('init', {});
    const key = await init.ready;
    await init.done;
    atomic.writeFileAtomic(identity(), key);
  }
  for (let i = 0; i < 100; i++) {
    if (fs.existsSync(hostStatus())) {
      const state = JSON.parse(fs.readFileSync(hostStatus(), 'utf8'));
      if (state.pid === pid) return state.address;
    }
    await sleep(200);
  }
  throw new Error('旧机 daemon 没有开启 Tailcat。确认 daemon 已升级并重启，检查 daemon.log 和到 DERP 的网络。');
}

// 随 daemon 的事件轮询启停，入口始终跟随 daemon 当前选中的 relay。
export function hostTunnel(relay: () => string, tls: RelayTlsOptions, log: (line: string) => void) {
  let running = false;
  let active: ReturnType<typeof startTailcat> | undefined;
  let retryAt = 0;
  let ready = false;
  let hub: ReturnType<typeof pairHub> | undefined;
  let ssh: Awaited<ReturnType<typeof sshEndpoint>> | undefined;
  let sshPeer: string | undefined;
  async function updateSsh(current: ReturnType<typeof pairHub>, token: string) {
    sshPeer = token;
    try {
      const endpoint = await sshEndpoint();
      if (current !== hub || allowedSshPeer() !== token) { endpoint.stop(); return; }
      ssh = endpoint;
      current.setHostSsh(endpoint.address, token);
      log('配对 SSH 入口已启动');
      await endpoint.done;
    } catch (err) {
      log('配对 SSH 启动失败：' + (err as Error).message);
    } finally {
      current.setHostSsh();
      ssh = undefined;
      sshPeer = undefined;
    }
  }
  async function serve() {
    running = true;
    hub = pairHub();
    const entry = new RelayEntry({ upgrade: hub.upgrade, target: () => httpOrigin(relay()), tls });
    try {
      const key = JSON.parse(fs.readFileSync(identity(), 'utf8'));
      const url = await entry.listen({ host: '127.0.0.1', port: 0 });
      const port = Number(new URL(url!).port);
      active = startTailcat('serve', { identity: key, port });
      const address = await active.ready;
      atomic.writeFileAtomic(hostStatus(), JSON.stringify({ pid: process.pid, address, port, token: hub.token }));
      ready = true;
      log('Tailcat 入口已启动');
      await active.done;
    } catch (e) {
      log('Tailcat 入口启动失败：' + (e as Error).message);
      retryAt = Date.now() + 10000;
    } finally {
      ssh?.stop();
      hub.close();
      hub = undefined;
      entry.close();
      fs.rmSync(hostStatus(), { force: true });
      active = undefined;
      ready = false;
      running = false;
    }
  }
  return {
    poll() {
      if (!fs.existsSync(identity()) || (ready && !fs.existsSync(hostStatus()))) active?.stop();
      else if (!running && Date.now() >= retryAt) void serve();
      if (ready && hub) {
        const token = hub.activeSshPeer(allowedSshPeer());
        if (token !== sshPeer) {
          if (sshPeer) ssh?.stop();
          else if (token) void updateSsh(hub, token);
        }
      }
    },
    stop() {
      active?.stop();
      if (running) fs.rmSync(hostStatus(), { force: true });
    },
  };
}

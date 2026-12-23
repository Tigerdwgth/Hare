// 文档面板测试用的真后端：真 relay（tests/helpers/real-relay.js：真 HTTP + 真 WebSocket + 真 sql.js 临时库 + 真登录）
// + 真 daemon（进程内的 lib/ws-client.js WsClient + 真 PtyManager，连私有 zmx server）+ 真实临时 git 仓库。
// 浏览器这一端是一条真的 WebSocket 连接（ws 库的客户端，接口与浏览器的 WebSocket 一致：addEventListener / send /
// readyState）。不用 jsdom 自带的那个：它底下是 undici 的实现，在 vitest 换过全局 Event 的环境里一连上就抛
// 「event 必须是 Event 的实例」。被测组件收发的每条消息都走完整条链路，没有任何一端是扮演的。
//
// 本文件会改 HOME / HARE_HOME / DB_PATH（daemon 的配置与黑名单按 ~ 算），所以用它的测试文件各自独占一个进程
//（vitest 默认每个测试文件一个进程）。close() 里全部还原。
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../..');
const NodeWebSocket = createRequire(path.join(REPO_ROOT, 'package.json'))('ws');
const ENV_KEYS = ['HOME', 'HARE_HOME', 'CLAUDE_HOOKS_FEISHU_IPC_DIR', 'DB_PATH', 'JWT_SECRET'];

export const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** 轮询到条件成立。真网络上的回执什么时候到不由测试决定，只能等。 */
export async function waitFor(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    const hit = fn();
    if (hit) return hit;
    if (Date.now() > end) throw new Error(`超时：${what}`);
    await sleep(20);
  }
}

/** 本机有没有 zmx 和 git（都没有就整份跳过，与仓库根的端到端测试同一做法）。 */
export function backendPrerequisite() {
  const has = (cmd) => spawnSync('/bin/sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0;
  if (!has('zmx')) return '本机没有 zmx';
  if (!has('git')) return '本机没有 git';
  return null;
}

/**
 * @param {{ machineId: string }} opts
 * @returns {Promise<{ machineId: string, repo: string, tmp: string, iso: { start: (name: string, argv: string[], opts: { cwd: string }) => void },
 *   write: (rel: string, content: string | Buffer) => string, git: (...args: string[]) => void,
 *   touchLater: (rel: string, ms: number) => void,
 *   httpGet: (urlPath: string, headers?: Record<string, string>) => Promise<{ status: number, body: string, headers: Record<string, string | string[] | undefined> }>,
 *   openBrowser: () => Promise<WebSocket>, close: () => Promise<void>, relay: any, stopDaemon: () => Promise<void>, startDaemon: () => Promise<void> }>}
 *   repo 是一个已经 git init 的空仓库；openBrowser 返回已连上、以管理员登录的浏览器 WebSocket；
 *   touchLater 把文件的修改时间往后拨（文件系统的 mtime 精度不一，显式拨开才能保证 etag 变了）；
 *   httpGet 对那个真 relay 发一次真 HTTP GET（直接浏览的测试用它代替 iframe 里的页面去取文件）；relay 是那个 RelayServer 实例；
 *   stopDaemon / startDaemon 断开、重新连上那个 daemon，回来时 relay 已经看到变化
 */
export async function startDocsBackend({ machineId }) {
  const savedEnv = Object.fromEntries(ENV_KEYS.map(k => [k, process.env[k]]));
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-docs-e2e-')));
  process.env.HOME = path.join(tmp, 'home');
  process.env.HARE_HOME = path.join(tmp, 'hare');
  process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR = path.join(tmp, 'ipc');
  for (const key of ['HOME', 'HARE_HOME', 'CLAUDE_HOOKS_FEISHU_IPC_DIR']) fs.mkdirSync(process.env[key], { recursive: true });

  // daemon 一连上就扫 zmx 会话：给它一个私有 zmx server，绝不碰用户正在用的那个
  const { createIsolatedZmx } = require(path.join(REPO_ROOT, 'tests/helpers/isolated-zmx.mts'));
  const iso = createIsolatedZmx('hare-dfe-');
  iso.useInProcess();
  const { startRealRelay } = require(path.join(REPO_ROOT, 'tests/helpers/real-relay.js'));
  const { WsClient } = require(path.join(REPO_ROOT, 'lib/ws-client.js'));
  const { PtyManager } = require(path.join(REPO_ROOT, 'lib/pty-manager.js'));

  const repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => {
    const r = spawnSync('git', args, {
      cwd: repo, encoding: 'utf8',
      env: {
        ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
        GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
      },
    });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} 失败：${r.stderr}`);
  };
  git('init', '-q', '-b', 'main');
  const write = (rel, content) => {
    const file = path.resolve(repo, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  };
  const touchLater = (rel, ms) => {
    const file = path.resolve(repo, rel);
    const t = new Date(fs.statSync(file).mtimeMs + ms);
    fs.utimesSync(file, t, t);
  };

  const admin = ['admin', 'admin-pass'];
  const relayEnv = await startRealRelay({ dataDir: tmp, machineId, admin });
  const pty = new PtyManager();
  const client = new WsClient({ url: relayEnv.wsUrl, machineToken: relayEnv.machineToken, machineId, ptyManager: pty });
  const startDaemon = async () => {
    client.connect();
    await waitFor(() => relayEnv.relay.machines.get(machineId)?.capabilities.length, 'daemon 连上 relay');
  };
  const stopDaemon = async () => {
    client.disconnect();
    await waitFor(() => !relayEnv.relay.machines.has(machineId), 'daemon 断开');
  };
  await startDaemon();
  const { token } = (await relayEnv.request('POST', '/api/login', { body: { username: admin[0], password: admin[1] } })).body;

  const sockets = [];
  async function openBrowser() {
    const ws = new NodeWebSocket(`${relayEnv.wsUrl}?token=${encodeURIComponent(token)}`);
    sockets.push(ws);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('浏览器 WebSocket 连不上 relay')), { once: true });
    });
    return ws;
  }

  function httpGet(urlPath, headers = {}) {
    return new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: relayEnv.port, path: urlPath, headers }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      }).on('error', reject);
    });
  }

  async function close() {
    for (const ws of sockets) ws.close();
    client.disconnect();
    pty.destroyAll();
    await relayEnv.close();
    iso.kill();   // 清理这个私有 socket 目录
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  return { machineId, repo, tmp, iso, write, git, touchLater, httpGet, openBrowser, close, relay: relayEnv.relay, stopDaemon, startDaemon };
}

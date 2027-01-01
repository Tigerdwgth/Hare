// packages/mobile-e2e/serve.mts
// 手机客户端端到端测试的服务端：真 relay + 真 daemon + 一个真 zmx 会话（tests/helpers/daemon-rig.mts），
// 另起几个测试要用的地址：「其他来源」的网页（证明原生桥不理它）、「证书不可信」（https，证书现场自签）、转到 relay 的地址、
// 不认识 app 的服务器、relay 的第二个入口，和一个控制口（重启 relay、关开第二个入口、让会话等人、看上传了什么）。
//
//   node packages/mobile-e2e/serve.mts --state <文件> [--host 127.0.0.1] [--public-host <host>]
//
//   --host         relay 监听的本机地址（iOS 模拟器：给 lo0 加好的 100.64.0.10）
//   --public-host  app 用来访问的 IP 地址，默认同 --host（Android 模拟器：10.0.2.2 就是宿主机的 127.0.0.1）
//   --state        准备好以后把连接信息写进这个文件（只有本人可读：里面有测试账号和预览凭据）。
//                  daemon 的日志在 <文件>.daemon.log，退出后也留着
//
// 收到 SIGTERM / SIGINT 时结束会话与 daemon、删掉临时目录再退出。端口都由系统分配。
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { parseArgs } from 'node:util';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDaemonRig, until } from '../../tests/helpers/daemon-rig.mts';
import { FixtureCleanup } from '../../tests/helpers/fixture-cleanup.mts';
import { createIsolatedZmx, zmxSkipReason } from '../../tests/helpers/isolated-zmx.mts';
import type { BrowserMessage } from '../../tests/helpers/legacy.mts';

/** 两端的测试读的连接信息。 */
export interface ServeState {
  /** relay 的来源，app 里要填的服务器地址。 */
  origin: string;
  /** 同一主机、另一个端口上的网页：对 app 来说是另一个来源。 */
  otherOrigin: string;
  /** https，证书是自签的。otherOrigin 的 /moved 会跳到这里。 */
  untrustedOrigin: string;
  username: string;
  password: string;
  machineId: string;
  sessionId: string;
  /** relay 上直接浏览的一份项目网页（/preview/…），打开就试桥。 */
  previewUrl: string;
  /** 把每个请求 302 到 relay 的地址，像只负责跳转的旧入口。 */
  redirectOrigin: string;
  /** 有 /m 但从不用桥的服务器，像接桥之前的 relay。 */
  silentOrigin: string;
  /** 同一个 relay 的第二个入口。 */
  entryOrigin: string;
  /**
   * 控制口，都用 POST，做完才应答：
   *   /relay/restart、/entry/close、/entry/open
   *   /session/<名字>/<permission | question | done | idle>  让这个会话进入那个状态，没有这个会话就先建
   *   /uploads       开发机收到的文件：[{ name, size, sha256 }]
   *   /ticket/aging  一张只剩 5 天的登录票
   */
  controlUrl: string;
}

const jwt = createRequire(path.join(import.meta.dirname, '../server/index.js'))('jsonwebtoken') as {
  decode(ticket: string): { exp: number; iat: number };
  sign(claims: object, secret: string, options: { expiresIn: string }): string;
};

const MACHINE = 'workbox';
const SESSION = 'notes';
/** 控制口按需建的会话：平时的会话列表里只有 SESSION，两端的其他测试都这么假定。 */
const EXTRA_SESSIONS = ['build', 'docs'];
/** 会话里的 agent 触发哪个 hook，relay 就认为它在哪个状态。 */
const HOOKS: Record<string, { hook: Record<string, string>; phase: string }> = {
  permission: { hook: { hook_event_name: 'PermissionRequest' }, phase: 'permission' },
  question: { hook: { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion' }, phase: 'question' },
  done: { hook: { hook_event_name: 'Stop' }, phase: 'done' },
  // 不用 UserPromptSubmit：屏幕 15 秒不动会被当成做完了，又多出一条「已完成」
  idle: { hook: { hook_event_name: 'Interrupt' }, phase: 'idle' },
};
const ACCOUNT = { username: 'admin', password: 'admin-pass' };   // real-relay.js 的管理员，只在这个临时 relay 里有效
/** 重启时 relay 不在的时间：够手机发现断线并试着重连。 */
const RELAY_DOWN_MS = 3000;
const PAGE_DIR = path.join(import.meta.dirname, 'page');

const { values } = parseArgs({
  options: {
    host: { type: 'string', default: '127.0.0.1' },
    'public-host': { type: 'string' },
    state: { type: 'string' },
  },
});
if (!values.state) throw new Error('缺少 --state <文件>');
const { host, state: stateFile } = values;
const publicHost = values['public-host'] ?? host;

/** 打开就试桥的网页，「其他来源」页与 /preview 页共用。 */
function probePage(title: string): string {
  const scripts = ['bridge-probe.js', 'report-probe.js'].map((name) => `<script>\n${fs.readFileSync(path.join(PAGE_DIR, name), 'utf8')}</script>`);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1>\n${scripts.join('\n')}</body></html>\n`;
}

/** 听一个空闲端口，返回 app 用来访问它的 host:port。 */
async function listen(server: http.Server | https.Server, cleanup: FixtureCleanup): Promise<string> {
  server.listen(0, host);
  await once(server, 'listening');
  cleanup.defer(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  return `${publicHost}:${(server.address() as AddressInfo).port}`;
}

/** 起一个 http 网站，返回它的来源。 */
async function startSite(cleanup: FixtureCleanup, answer: http.RequestListener): Promise<string> {
  return `http://${await listen(http.createServer(answer), cleanup)}`;
}

/** /m 是对话框测试页（app 把它当服务器连），/moved 跳到 movedTo，其余地址是试桥的网页。 */
async function startOtherOrigin(movedTo: string, cleanup: FixtureCleanup): Promise<string> {
  const probe = probePage('Other origin');
  const dialogs = fs.readFileSync(path.join(PAGE_DIR, 'dialogs.html'), 'utf8');
  return startSite(cleanup, (req, res) => {
    if (req.url === '/moved') res.writeHead(302, { Location: movedTo }).end();
    else res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(req.url === '/m' ? dialogs : probe);
  });
}

/** 名字和日期都对，只有签发者不可信。 */
async function startUntrustedOrigin(dir: string, cleanup: FixtureCleanup): Promise<string> {
  const [key, cert] = [path.join(dir, 'untrusted-key.pem'), path.join(dir, 'untrusted-cert.pem')];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-keyout', key, '-out', cert, '-subj', '/CN=workbox', '-addext', `subjectAltName=IP:${publicHost}`], { stdio: 'pipe' });
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (_req, res) => { res.end('unexpected'); });
  return `https://${await listen(server, cleanup)}`;
}

const showPage = (page: string): http.RequestListener => (_req, res) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page); };

/** relay 的第二个入口：另一个端口上原样转发 TCP。关掉时连着的一起断，再开还是原来的端口。 */
class Entry {
  port = 0;
  private server: net.Server | null = null;
  private sockets = new Set<net.Socket>();
  private relayPort: number;

  constructor(relayPort: number) {
    this.relayPort = relayPort;
  }

  async open(): Promise<void> {
    if (this.server) return;   // already open: a second listen() on the same port would fail and leave this.server pointing at a dead one
    this.server = net.createServer((phone) => {
      const relay = net.connect(this.relayPort, host);
      for (const [socket, other] of [[phone, relay], [relay, phone]] as const) {
        this.sockets.add(socket);
        socket.on('error', () => other.destroy());
        socket.on('close', () => { this.sockets.delete(socket); other.destroy(); });
        socket.pipe(other);
      }
    });
    this.server.listen(this.port, host);
    await once(this.server, 'listening');
    this.port = (this.server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    const server = this.server;
    if (!server) return;
    this.server = null;
    const closed = once(server, 'close');
    server.close();
    for (const socket of this.sockets) socket.destroy();
    await closed;
  }
}

/**
 * 每个 HTTP 请求记一行：几点、哪个路径、结果、用时。app 那头等不到应答时，看这里就知道请求到没到、答没答完。
 * 路径不带查询串，/preview 后面也不写：那里面是票和凭据。
 */
function logRequests(server: Server): void {
  const say = (text: string): void => console.log(`[http] ${new Date().toISOString().slice(11, 23)} ${text}`);
  server.prependListener('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
    const started = performance.now();
    const pathname = (req.url ?? '').split('?')[0].replace(/^\/preview\/.*/, '/preview/…');
    res.once('close', () => say(`${req.method} ${pathname} ${res.writableFinished ? res.statusCode : '没答完就断了'} ${Math.round(performance.now() - started)}ms`));
  });
  server.on('connection', (socket: net.Socket) => {
    const opened = performance.now();
    socket.once('close', () => { if (!socket.bytesRead) say(`一个连接开了 ${Math.round(performance.now() - opened)}ms，什么也没发`); });
  });
}

async function start(cleanup: FixtureCleanup, daemonLog: string): Promise<ServeState> {
  const zmx = createIsolatedZmx('hmb-');
  if (!zmx) throw new Error(String(zmxSkipReason()));
  cleanup.defer(() => zmx.kill());
  // daemon 也会看 tmux：给它一个空目录，看不到本机正在用的会话
  const tmuxDir = path.join(zmx.dir, 'tmux');
  fs.mkdirSync(tmuxDir, { mode: 0o700 });

  const rig = await createDaemonRig({
    machine: MACHINE, prefix: 'hare-mobile-', zmx, host, owned: [SESSION, ...EXTRA_SESSIONS],
    extraEnv: { TMUX: undefined, TMUX_PANE: undefined, TMUX_TMPDIR: tmuxDir },
  });
  cleanup.defer(() => rig.close());
  // 临时目录会删掉。daemon 打到标准输出的和它自己的 daemon.log 按先后写进同一个文件
  fs.writeFileSync(daemonLog, '');
  for (const file of [rig.daemonLog, path.join(rig.hareHome, 'daemon.log')]) fs.symlinkSync(daemonLog, file);
  logRequests(rig.relay.server);
  const project = path.join(rig.data, 'board');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'index.html'), probePage('Preview'));
  // 图要滚一段才看得见：关掉放大的图以后，看得出文档还在不在原处。图是方的：平板横着放大它，两边还空着。
  // 从左到右由黑变白：手指底下有多亮，就是图上的哪一处
  const lines = Array.from({ length: 30 }, (_, i) => `Line ${i + 1} of the board.\n\n`).join('');
  fs.writeFileSync(path.join(project, 'README.md'), `# Board\n\n${lines}![A map](map.svg)\n\n${lines}`);
  fs.writeFileSync(path.join(project, 'map.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="600"><linearGradient id="g"><stop/><stop offset="1" stop-color="#fff"/></linearGradient><rect width="600" height="600" fill="url(#g)"/></svg>');
  zmx.start(SESSION, ['/bin/sh'], { cwd: project });
  rig.writeConfig();
  await rig.startDaemon();
  await until(() => rig.sessionOf(SESSION), `daemon 上报会话 ${SESSION}`);

  const requestId = 'preview';
  rig.toRelay({ type: 'site_grant', path: path.join(project, 'index.html'), cwd: project, requestId });
  const grant = await until(() => rig.browser.msgs.find((m) => m.type === 'site_granted' && m.requestId === requestId), '拿到预览凭据') as BrowserMessage & { url?: string };
  if (!grant.url) throw new Error(`拿不到预览凭据：${grant.error}`);

  const entry = new Entry(rig.relay.port);
  await entry.open();
  cleanup.defer(() => entry.close());

  const origin = `http://${publicHost}:${rig.relay.port}`;

  const started = new Set([SESSION]);
  /** 走真的 hook 脚本，与会话里的 agent 触发时同一条路，等 relay 认了才返回。 */
  async function putSession(name: string, state: string): Promise<void> {
    const { hook, phase } = HOOKS[state]!;
    if (!started.has(name)) {
      started.add(name);
      zmx!.start(name, ['/bin/sh'], { cwd: project });
    }
    await until(() => rig.sessionOf(name), `daemon 上报会话 ${name}`);   // relay 刚重启时 daemon 可能还没连回来
    rig.hookFrom({ ZMX_SESSION: name, ZMX_DIR: zmx!.dir }, { ...hook, session_id: `conversation-${name}` });
    await until(() => rig.relay.relay._notifier.byMachine.get(MACHINE)?.get(name)?.phase === phase, `${name} 进入 ${state}`);
  }

  function uploads(): { name: string; size: number; sha256: string }[] {
    const dir = path.join(rig.hareHome, 'uploads');
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => {
      const bytes = fs.readFileSync(path.join(e.parentPath, e.name));
      return { name: e.name, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
    });
  }

  async function agingTicket(): Promise<string> {
    const { body } = await rig.relay.request('POST', '/api/login', { body: ACCOUNT });
    const { exp, iat, ...claims } = jwt.decode(body.token);
    return jwt.sign(claims, process.env.JWT_SECRET!, { expiresIn: '5d' });
  }

  /** 有返回值就以 JSON 写进应答，没有就只答 204。 */
  const commands: Record<string, () => unknown> = {
    '/relay/restart': async () => { await rig.relay.restart(RELAY_DOWN_MS); logRequests(rig.relay.server); },
    '/entry/close': () => entry.close(),
    '/entry/open': () => entry.open(),
    '/uploads': uploads,
    '/ticket/aging': agingTicket,
  };
  for (const name of [SESSION, ...EXTRA_SESSIONS]) for (const state of Object.keys(HOOKS)) commands[`/session/${name}/${state}`] = () => putSession(name, state);
  const untrustedOrigin = await startUntrustedOrigin(rig.data, cleanup);
  return {
    origin,
    otherOrigin: await startOtherOrigin(`${untrustedOrigin}/m`, cleanup),
    untrustedOrigin,
    redirectOrigin: await startSite(cleanup, (req, res) => { res.writeHead(302, { location: origin + req.url }).end(); }),
    silentOrigin: await startSite(cleanup, showPage('<!doctype html><html lang="en"><title>Old</title><body><h1>Old server</h1></body></html>\n')),
    entryOrigin: `http://${publicHost}:${entry.port}`,
    controlUrl: await startSite(cleanup, (req, res) => {
      const command = req.method === 'POST' ? commands[req.url ?? ''] : undefined;
      if (!command) { res.writeHead(404).end(); return; }
      (async () => command())().then((result) => {
        if (result === undefined) res.writeHead(204).end();
        else res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
      }, (error: Error) => {
        console.error(error);
        res.writeHead(500).end(error.message);
      });
    }),
    ...ACCOUNT,
    machineId: MACHINE,
    sessionId: SESSION,
    previewUrl: `${origin}${grant.url}`,
  };
}

async function main(output: string): Promise<void> {
  const cleanup = new FixtureCleanup();
  const stopped = Promise.race([once(process, 'SIGTERM'), once(process, 'SIGINT')]);
  try {
    const state = await start(cleanup, `${output}.daemon.log`);
    // 先写临时名再改名：等着这个文件出现的脚本不会读到半截
    fs.writeFileSync(`${output}.tmp`, JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(`${output}.tmp`, output);
    cleanup.defer(() => fs.rmSync(output));
    console.log(`[mobile-e2e] ready: ${state.origin}/m`);
    await stopped;
  } finally {
    await cleanup.close();
  }
}

main(path.resolve(values.state)).then(() => process.exit(0), (error) => {
  console.error(error);
  process.exit(1);
});

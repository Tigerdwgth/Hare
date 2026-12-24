// packages/mobile-e2e/serve.mts
// 手机客户端端到端测试的服务端：真 relay + 真 daemon + 一个真 zmx 会话（tests/helpers/daemon-rig.mts），
// 另起两个网页服务：「其他来源」，用来证明原生桥不理它；「证书不可信」，https，证书现场自签。
//
//   node packages/mobile-e2e/serve.mts --state <文件> [--host 127.0.0.1] [--public-host <host>]
//
//   --host         relay 监听的本机地址（iOS 模拟器：给 lo0 加好的 100.64.0.10）
//   --public-host  app 用来访问的 IP 地址，默认同 --host（Android 模拟器：10.0.2.2 就是宿主机的 127.0.0.1）
//   --state        准备好以后把连接信息写进这个文件（只有本人可读：里面有测试账号和预览凭据）
//
// 收到 SIGTERM / SIGINT 时结束会话与 daemon、删掉临时目录再退出。端口都由系统分配。
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { parseArgs } from 'node:util';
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
}

const MACHINE = 'workbox';
const SESSION = 'notes';
const ACCOUNT = { username: 'admin', password: 'admin-pass' };   // real-relay.js 的管理员，只在这个临时 relay 里有效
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

/** /m 是对话框测试页（app 把它当服务器连），/moved 跳到 movedTo，其余地址是试桥的网页。 */
async function startOtherOrigin(movedTo: string, cleanup: FixtureCleanup): Promise<string> {
  const probe = probePage('Other origin');
  const dialogs = fs.readFileSync(path.join(PAGE_DIR, 'dialogs.html'), 'utf8');
  const server = http.createServer((req, res) => {
    if (req.url === '/moved') res.writeHead(302, { Location: movedTo }).end();
    else res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(req.url === '/m' ? dialogs : probe);
  });
  return `http://${await listen(server, cleanup)}`;
}

/** 名字和日期都对，只有签发者不可信。 */
async function startUntrustedOrigin(dir: string, cleanup: FixtureCleanup): Promise<string> {
  const [key, cert] = [path.join(dir, 'untrusted-key.pem'), path.join(dir, 'untrusted-cert.pem')];
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '1',
    '-keyout', key, '-out', cert, '-subj', '/CN=workbox', '-addext', `subjectAltName=IP:${publicHost}`], { stdio: 'pipe' });
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (_req, res) => { res.end('unexpected'); });
  return `https://${await listen(server, cleanup)}`;
}

async function start(cleanup: FixtureCleanup): Promise<ServeState> {
  const zmx = createIsolatedZmx('hmb-');
  if (!zmx) throw new Error(String(zmxSkipReason()));
  cleanup.defer(() => zmx.kill());
  // daemon 也会看 tmux：给它一个空目录，看不到本机正在用的会话
  const tmuxDir = path.join(zmx.dir, 'tmux');
  fs.mkdirSync(tmuxDir, { mode: 0o700 });

  const rig = await createDaemonRig({
    machine: MACHINE, prefix: 'hare-mobile-', zmx, host, owned: [SESSION],
    extraEnv: { TMUX: undefined, TMUX_PANE: undefined, TMUX_TMPDIR: tmuxDir },
  });
  cleanup.defer(() => rig.close());
  const project = path.join(rig.data, 'board');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'index.html'), probePage('Preview'));
  zmx.start(SESSION, ['/bin/sh'], { cwd: project });
  rig.writeConfig();
  await rig.startDaemon();
  await until(() => rig.sessionOf(SESSION), `daemon 上报会话 ${SESSION}`);

  const requestId = 'preview';
  rig.toRelay({ type: 'site_grant', path: path.join(project, 'index.html'), cwd: project, requestId });
  const grant = await until(() => rig.browser.msgs.find((m) => m.type === 'site_granted' && m.requestId === requestId), '拿到预览凭据') as BrowserMessage & { url?: string };
  if (!grant.url) throw new Error(`拿不到预览凭据：${grant.error}`);

  const origin = `http://${publicHost}:${rig.relay.port}`;
  const untrustedOrigin = await startUntrustedOrigin(rig.data, cleanup);
  return {
    origin,
    otherOrigin: await startOtherOrigin(`${untrustedOrigin}/m`, cleanup),
    untrustedOrigin,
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
    const state = await start(cleanup);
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

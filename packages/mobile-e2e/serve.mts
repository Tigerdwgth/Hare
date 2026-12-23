// packages/mobile-e2e/serve.mts
// 手机客户端端到端测试的服务端：真 relay + 真 daemon + 一个真 zmx 会话（tests/helpers/daemon-rig.mts），
// 另起一个「其他来源」的网页，用来证明原生桥不理它。
//
//   node packages/mobile-e2e/serve.mts --state <文件> [--host 127.0.0.1] [--public-host <host>]
//
//   --host         relay 监听的本机地址（iOS 模拟器：给 lo0 加好的 100.64.0.10）
//   --public-host  app 用来访问的主机名，默认同 --host（Android 模拟器：10.0.2.2 就是宿主机的 127.0.0.1）
//   --state        准备好以后把连接信息写进这个文件（只有本人可读：里面有测试账号和预览凭据）
//
// 收到 SIGTERM / SIGINT 时结束会话与 daemon、删掉临时目录再退出。端口都由系统分配。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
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

async function startOtherOrigin(cleanup: FixtureCleanup): Promise<number> {
  const page = probePage('Other origin');
  const server = http.createServer((_req, res) => { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page); });
  server.listen(0, host);
  await once(server, 'listening');
  cleanup.defer(() => new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  return (server.address() as AddressInfo).port;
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
  return {
    origin,
    otherOrigin: `http://${publicHost}:${await startOtherOrigin(cleanup)}`,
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

// tests/relay-tls.test.mts
// 开发机校验 relay 的 TLS 证书（docs/install.md「relay 证书校验」）：真 relay 跑在 https + wss 上（tests/helpers/real-relay.js 的 tls 选项），
// 证书是本测试用 openssl 现生成的自签证书（不进仓库）。被测的都是真代码：进程内的 WsClient（daemon 连 relay 那条 WebSocket）、
// join（换令牌）、fetchSelf（doctor / setup / upgrade 问 relay「认不认我」），以及真 CLI 子进程跑的 `hare doctor --json`。
//   1. 默认配置（只信系统 CA）连自签 relay：被拒，日志里说清是证书没过、给出两种修法；
//   2. caFile 指向这张证书：能连；指向另一张不相干的证书：照样被拒（caFile 不是「什么都信」）；
//   3. insecureSkipTlsVerify：能连；
//   4. join 不带 / 带 --ca-file；带了就写进配置；
//   5. doctor：明文 ws:// 提醒、关了校验标红、证书没过标红并给修法、配了 CA 正常；
//   6. 已经加入的机器换令牌、签发邀请码：证书规则用配置里的，配了 SOCKS5 代理就经它，和 daemon 走同一条路。
// 明文 relay 的行为不变由其余所有用 tests/helpers/real-relay.js（ws://）的测试覆盖。
// 本文件改了 HOME / HARE_HOME，所以单独成文件（node --test 每个文件一个进程）。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createIsolatedZmx } from './helpers/isolated-zmx.mts';
import { startRealRelay } from './helpers/legacy.mts';
import type { RealRelay } from './helpers/legacy.mts';
import { startSocksProxy } from './helpers/socks-proxy.mts';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hare-tls-')));
process.env.HOME = path.join(TMP, 'home');
process.env.HARE_HOME = path.join(TMP, 'hare');
process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR = path.join(TMP, 'ipc');
delete process.env.TAILSCALE_SOCKS5;
for (const d of [process.env.HOME, process.env.HARE_HOME, process.env.CLAUDE_HOOKS_FEISHU_IPC_DIR]) fs.mkdirSync(d, { recursive: true });
// WsClient 连上就扫 zmx 会话：给它一个私有 zmx socket 目录
const iso = createIsolatedZmx('hare-tls-');
if (iso) iso.useInProcess();
const hasOpenssl = spawnSync('openssl', ['version'], { stdio: 'ignore' }).status === 0;
const skip = !iso ? '本机没有 zmx' : !hasOpenssl ? '本机没有 openssl' : false;

const MACHINE = 'workbox';
const CONFIG = path.join(process.env.HARE_HOME, 'config.json');
const CERT = path.join(TMP, 'relay-cert.pem');
const OTHER_CERT = path.join(TMP, 'other-cert.pem');

const sleep = (ms: number): Promise<void> => new Promise((r) => { setTimeout(r, ms); });
async function until<T>(pred: () => T | Promise<T>, what: string, ms = 8000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v as NonNullable<T>;
    if (Date.now() > end) throw new Error(`超时：${what}`);
    await sleep(25);
  }
}

/** 自签证书：SAN 带 127.0.0.1 与 localhost（relay 就在 127.0.0.1 上）。 */
function selfSigned(certFile: string, keyFile: string, cn: string): void {
  const r = spawnSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', keyFile, '-out', certFile, '-days', '1', '-subj', `/CN=${cn}`,
    '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}

function writeConfig(centralServer: Record<string, unknown>): void {
  fs.writeFileSync(CONFIG, JSON.stringify({
    machineId: MACHINE,
    centralServer: { enabled: true, url: relayEnv.wsUrl, machineToken: relayEnv.machineToken, machineId: MACHINE, ...centralServer },
  }), { mode: 0o600 });
}

// ── 被测进程里的日志 ────────────────────────────────────────
const logged: string[] = [];
for (const level of ['log', 'warn', 'error'] as const) {
  const orig = console[level].bind(console);
  console[level] = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); orig(...args); };
}

type Tls = { rejectUnauthorized: boolean; ca?: string[] };
interface Client { connect(): void; disconnect(): void }
let relayEnv: RealRelay;
let pty: { destroyAll(): void };

function client(tls: Tls): Client {
  const { WsClient } = require('../lib/ws-client.js');
  return new WsClient({ url: relayEnv.wsUrl, machineToken: relayEnv.machineToken, machineId: MACHINE, ptyManager: pty, tls });
}
const tlsOf = (cs: Record<string, unknown>): Tls => require('../lib/relay-http.mts').relayTlsOptions(cs);

before(async () => {
  if (skip) return;
  selfSigned(CERT, path.join(TMP, 'relay-key.pem'), 'hare-test-relay');
  selfSigned(OTHER_CERT, path.join(TMP, 'other-key.pem'), 'someone-else');
  relayEnv = await startRealRelay({
    dataDir: TMP, machineId: MACHINE,
    tls: { key: fs.readFileSync(path.join(TMP, 'relay-key.pem'), 'utf8'), cert: fs.readFileSync(CERT, 'utf8') },
  });
  const { PtyManager } = require('../lib/pty-manager.js');
  pty = new PtyManager();
});

after(async () => {
  if (skip) return;
  pty.destroyAll();
  await relayEnv.close();
  iso?.kill();
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5 });
});

test('SOCKS5 connection and diagnostic messages omit authentication data', { skip }, async () => {
  const proxy = new URL(relayEnv.wsUrl.replace(/^wss:/, 'socks5:'));
  proxy.hostname = '127.0.0.2'; // the fixture binds only to 127.0.0.1
  proxy.username = 'sample-user';
  proxy.password = 'sample-password';
  process.env.TAILSCALE_SOCKS5 = proxy.href;
  const c = client(tlsOf({}));
  try {
    const from = logged.length;
    c.connect();
    const log = logged.slice(from).join('\n');
    assert.match(log, /SOCKS5/);
    assert.doesNotMatch(log, /sample-user|sample-password/);
    const { fetchSelf } = require('../lib/relay-self.mts');
    writeConfig({});
    const diagnostic = await fetchSelf({ timeoutMs: 1000 });
    assert.equal(diagnostic.kind, 'unreachable');
    assert.doesNotMatch(diagnostic.error, /sample-user|sample-password/);
  } finally {
    c.disconnect();
    delete process.env.TAILSCALE_SOCKS5;
  }
});

test('默认配置只信系统 CA：连自签 relay 被拒，日志说清是证书没过并给出两种修法', { skip }, async () => {
  const from = logged.length;
  const c = client(tlsOf({}));
  c.connect();
  try {
    const line = await until(() => logged.slice(from).find((l) => l.includes('TLS 证书没通过校验')), '日志里报证书没过');
    assert.match(line, /DEPTH_ZERO_SELF_SIGNED_CERT：自签证书/);
    assert.match(line, /"caFile"/);
    assert.match(line, /"insecureSkipTlsVerify": true/);
    assert.match(line, /冒充 relay/);
    await sleep(300);
    assert.equal(relayEnv.relay.machines.has(MACHINE), false, 'relay 上没有这台机器');
  } finally {
    c.disconnect();
  }
});

test('caFile 指向 relay 的证书：能连；指向另一张不相干的证书：照样被拒', { skip }, async () => {
  const wrong = client(tlsOf({ caFile: OTHER_CERT }));
  const from = logged.length;
  wrong.connect();
  try {
    await until(() => logged.slice(from).some((l) => l.includes('TLS 证书没通过校验')), '另一张 CA 也被拒');
    assert.equal(relayEnv.relay.machines.has(MACHINE), false);
  } finally {
    wrong.disconnect();
  }

  const right = client(tlsOf({ caFile: CERT }));
  right.connect();
  try {
    await until(() => relayEnv.relay.machines.has(MACHINE), 'relay 上看到这台机器');
  } finally {
    right.disconnect();
  }
  await until(() => !relayEnv.relay.machines.has(MACHINE), '断开');
});

test('caFile 写相对路径按配置目录算；读不出来时直接报错，不悄悄退回系统 CA', { skip }, () => {
  fs.copyFileSync(CERT, path.join(process.env.HARE_HOME as string, 'relay-ca.pem'));
  const opts = tlsOf({ caFile: 'relay-ca.pem' });
  assert.equal(opts.rejectUnauthorized, true);
  assert.ok(opts.ca?.includes(fs.readFileSync(CERT, 'utf8')));
  assert.throws(() => tlsOf({ caFile: path.join(TMP, 'missing.pem') }), /centralServer\.caFile 读不出来：.*missing\.pem/);
  fs.writeFileSync(path.join(TMP, 'not-pem.txt'), 'hello');
  assert.throws(() => tlsOf({ caFile: path.join(TMP, 'not-pem.txt') }), /不是 PEM 格式/);
});

test('insecureSkipTlsVerify：不校验，能连', { skip }, async () => {
  const c = client(tlsOf({ insecureSkipTlsVerify: true }));
  c.connect();
  try {
    await until(() => relayEnv.relay.machines.has(MACHINE), 'relay 上看到这台机器');
  } finally {
    c.disconnect();
  }
  await until(() => !relayEnv.relay.machines.has(MACHINE), '断开');
});

test('fetchSelf（doctor / setup / upgrade 用）：默认报 tls，配了 CA 就认得这台机器', { skip }, async () => {
  const { fetchSelf, describeSelf } = await import('../lib/relay-self.mts');
  writeConfig({});
  const bad = await fetchSelf();
  assert.equal(bad.kind, 'tls');
  assert.match(describeSelf(bad), /TLS 证书没通过校验（DEPTH_ZERO_SELF_SIGNED_CERT/);
  writeConfig({ caFile: CERT });
  const good = await fetchSelf();
  assert.equal(good.kind, 'ok');
  writeConfig({ caFile: path.join(TMP, 'missing.pem') });
  assert.equal((await fetchSelf()).kind, 'tls-config');
});

test('join：不带 --ca-file 被拒（邀请码没用掉）并给出参数写法；带了就换到令牌，caFile 以绝对路径写进配置', { skip }, async () => {
  const joinLib = require('../lib/join.js');
  const admin = (await relayEnv.request('POST', '/api/login', { body: { username: 'admin', password: 'admin-pass' } })).body.token;
  const { code } = (await relayEnv.request('POST', '/api/machines/invite', { token: admin, body: { machineId: 'laptop-a' } })).body;
  fs.rmSync(CONFIG, { force: true });
  await assert.rejects(joinLib.join({ server: relayEnv.httpBase, code, machineId: 'laptop-a' }), (e: NodeJS.ErrnoException) => {
    assert.equal(e.code, 'RELAY_TLS_VERIFY');
    assert.match(e.message, /--ca-file <证书路径>/);
    assert.match(e.message, /--insecure-skip-tls-verify/);
    return true;
  });
  assert.equal(fs.existsSync(CONFIG), false, '没写配置');
  const cwd = process.cwd();
  process.chdir(TMP);
  try {
    const r = await joinLib.join({ server: relayEnv.httpBase, code, machineId: 'laptop-a', caFile: 'relay-cert.pem' });
    assert.equal(r.machineId, 'laptop-a');
  } finally {
    process.chdir(cwd);
  }
  const cs = JSON.parse(fs.readFileSync(CONFIG, 'utf8')).centralServer;
  assert.equal(cs.caFile, CERT);
  assert.equal(cs.url, relayEnv.wsUrl);
  assert.equal('insecureSkipTlsVerify' in cs, false);
});

// ── hare doctor（真 CLI 子进程）────────────────────────────────

interface Check { id: string; level: 'ok' | 'warn' | 'fail'; title: string; fix?: string }

/** 异步起 doctor：relay 在本测试进程里，同步等子进程会把它的事件循环堵死。 */
async function doctorRelayChecks(): Promise<Check[]> {
  const bin = path.join(TMP, 'bin');
  if (!fs.existsSync(bin)) {
    fs.mkdirSync(bin);
    fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  }
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${bin}:/usr/bin:/bin`, HARE_ZMX_GUARD: '1' };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [CLI, 'doctor', '--json'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { err += c; });
  await new Promise((resolve) => { child.on('close', resolve); });
  assert.ok(out, `doctor 没有输出：${err}`);
  return (JSON.parse(out) as { checks: Check[] }).checks.filter((c) => c.id.startsWith('relay'));
}
const byId = (checks: Check[], id: string): Check => {
  const c = checks.find((x) => x.id === id);
  assert.ok(c, `没有 ${id}：${checks.map((x) => `${x.id}=${x.level}`).join(', ')}`);
  return c;
};

test('doctor：证书没过标红并给两种修法；配了 CA 正常；关了校验标红；明文 ws:// 给提醒', { skip }, async () => {
  writeConfig({});
  let checks = await doctorRelayChecks();
  assert.equal(byId(checks, 'relay.tls').level, 'ok');
  const relay = byId(checks, 'relay');
  assert.equal(relay.level, 'fail');
  assert.match(relay.title, /TLS 证书没通过校验（DEPTH_ZERO_SELF_SIGNED_CERT：自签证书）/);
  assert.match(relay.fix || '', /"caFile"/);
  assert.match(relay.fix || '', /"insecureSkipTlsVerify": true/);

  writeConfig({ caFile: CERT });
  checks = await doctorRelayChecks();
  assert.match(byId(checks, 'relay.tls').title, new RegExp(`系统 CA \\+ ${CERT.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.equal(byId(checks, 'relay').level, 'ok');

  writeConfig({ insecureSkipTlsVerify: true });
  checks = await doctorRelayChecks();
  const tls = byId(checks, 'relay.tls');
  assert.equal(tls.level, 'fail');
  assert.match(tls.title, /已关闭 relay 证书校验/);
  assert.equal(byId(checks, 'relay').level, 'ok', '关了校验当然连得上，单独那一项标红');

  writeConfig({ url: 'ws://127.0.0.1:1/ws' });
  checks = await doctorRelayChecks();
  const plain = byId(checks, 'relay.plaintext');
  assert.equal(plain.level, 'warn');
  assert.match(plain.fix || '', /Tailscale \/ WireGuard/);
  assert.equal(checks.some((c) => c.id === 'relay.tls'), false, '明文没有证书可查');
});

test('换令牌、签发邀请码和 daemon 走同一条路：配置里的证书规则和 SOCKS5 代理', { skip }, async () => {
  const joinLib = require('../lib/join.js');
  const { fetchSelf } = await import('../lib/relay-self.mts');
  const proxy = await startSocksProxy(relayEnv.port);
  const server = 'https://127.0.0.1:1';   // 没人在听，只有经代理才到得了 relay
  const invite = { server, username: 'admin', password: 'admin-pass', machineId: MACHINE };
  try {
    writeConfig({ url: 'wss://127.0.0.1:1/ws', caFile: CERT });
    await assert.rejects(joinLib.requestInvite(invite), /连不上 https:\/\/127\.0\.0\.1:1/);
    writeConfig({ url: 'wss://127.0.0.1:1/ws', caFile: CERT, socks5Proxy: proxy.url });
    const { code } = await joinLib.requestInvite(invite);
    assert.equal((await joinLib.join({ server, code })).machineId, MACHINE);
    assert.deepEqual(proxy.asked, Array(3).fill('127.0.0.1:1'), '登录、签发、换令牌都经代理');
    const { machineToken, ...rest } = JSON.parse(fs.readFileSync(CONFIG, 'utf8')).centralServer;
    assert.notEqual(machineToken, relayEnv.machineToken);
    assert.deepEqual(rest, { enabled: true, url: 'wss://127.0.0.1:1/ws', caFile: CERT, socks5Proxy: proxy.url });
    assert.equal((await fetchSelf()).kind, 'ok');
  } finally {
    proxy.close();
  }
});

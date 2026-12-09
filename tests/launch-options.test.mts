// 开发机自己配的启动选项（lib/launch-options.mts）：配置校验，以及真 WsClient 连上时从配置文件读出并随 register 上报。
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { WebSocketServer } from 'ws';
import { parseLaunchOptions, MAX_LAUNCH_OPTIONS } from '../lib/launch-options.mts';

const require = createRequire(import.meta.url);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-launch-'));
const previousHome = process.env.HARE_HOME;
process.env.HARE_HOME = home;
after(() => {
  if (previousHome === undefined) delete process.env.HARE_HOME; else process.env.HARE_HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true });
});

const qwen = { label: 'claude · local model', command: ['claude', '--settings', '/home/kai/.config/claude-local/settings.json'] };

test('合法的项原样保留并去掉 label 两端空白；不合法、重名、超出上限的项丢掉并说明是第几项、为什么', () => {
  assert.deepEqual(parseLaunchOptions(undefined), { options: [], rejected: [] });
  assert.deepEqual(parseLaunchOptions({ label: 'x' }), { options: [], rejected: ['launchOptions 要是数组'] });
  const { options, rejected } = parseLaunchOptions([
    { ...qwen, label: '  claude · local model ' },
    { label: 'claude · local model', command: ['claude'] },
    { label: '', command: ['claude'] },
    { label: 'a'.repeat(41), command: ['claude'] },
    { label: 'empty', command: [] },
    { label: 'blank arg', command: ['claude', ''] },
    { label: 'not argv', command: 'claude --settings x' },
    'claude',
  ]);
  assert.deepEqual(options, [qwen]);
  assert.deepEqual(rejected, [
    '第 2 项：label「claude · local model」重复',
    '第 3 项：label 要是 1–40 个字符',
    '第 4 项：label 要是 1–40 个字符',
    '第 5 项：command 要是 1–32 个非空字符串',
    '第 6 项：command 要是 1–32 个非空字符串',
    '第 7 项：command 要是 1–32 个非空字符串',
    '第 8 项：不是对象',
  ]);
  const many = Array.from({ length: MAX_LAUNCH_OPTIONS + 1 }, (_, i) => ({ label: `o${i}`, command: ['zsh'] }));
  const capped = parseLaunchOptions(many);
  assert.equal(capped.options.length, MAX_LAUNCH_OPTIONS);
  assert.deepEqual(capped.rejected, [`第 ${MAX_LAUNCH_OPTIONS + 1} 项：超过 ${MAX_LAUNCH_OPTIONS} 项`]);
});

test('真 WsClient：每次连上 relay 现读配置文件里的 launchOptions，随 register 上报；不合法的项不报', async () => {
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ launchOptions: [qwen, { label: 'broken', command: [] }] }));
  const { WsClient } = require('../lib/ws-client.js');
  const { PtyManager } = require('../lib/pty-manager.js');
  const wss = new WebSocketServer({ port: 0 });
  const registers: { launchOptions: unknown }[] = [];
  wss.on('connection', (sock) => sock.on('message', (raw) => {
    const msg = JSON.parse(String(raw));
    if (msg.type === 'register') registers.push(msg);
  }));
  await new Promise(resolve => wss.once('listening', resolve));
  const port = (wss.address() as { port: number }).port;
  const client = new WsClient({ url: `ws://127.0.0.1:${port}`, machineToken: 't', machineId: 'm', ptyManager: new PtyManager(), stats: { intervalMs: 60_000 } });
  const until = async (ok: () => boolean) => { const end = Date.now() + 5000; while (!ok()) { if (Date.now() > end) throw new Error('超时'); await new Promise(r => setTimeout(r, 20)); } };
  try {
    client.connect();
    await until(() => registers.length === 1);
    assert.deepEqual(registers[0].launchOptions, [qwen]);
    // 改了配置，重连后就是新的
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ launchOptions: [] }));
    for (const sock of wss.clients) sock.terminate();
    await until(() => registers.length === 2);
    assert.deepEqual(registers[1].launchOptions, []);
  } finally {
    client.disconnect();
    for (const sock of wss.clients) sock.terminate();
    await new Promise(resolve => wss.close(resolve));
  }
});

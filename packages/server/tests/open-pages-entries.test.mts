// 页面的网址（Origin）经两种转发都原样到主 relay：集群的跟随者、开发机自带的入口（再经跟随者）。真 relay 进程、真入口。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import { RelayEntry } from '../../../lib/relay-entry.mts';
import { OWN_PAGES_CAPABILITY } from '../open-pages.mts';

const SERVER_DIR = path.resolve(import.meta.dirname, '..');

async function freePort(): Promise<number> {
  const s = net.createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const { port } = s.address() as net.AddressInfo;
  s.close();
  return port;
}

async function until<T>(fn: () => T | Promise<T>, what: string): Promise<NonNullable<T>> {
  const end = Date.now() + 20_000;
  let error: unknown;
  while (Date.now() < end) {
    try { const value = await fn(); if (value) return value; } catch (e) { error = e; }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`超时：${what}`, { cause: error });
}

test('经跟随者、经开发机入口打开的页面，菜单栏都收到各自的网址', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-open-pages-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const nodes = [{ id: 'a', url: `http://127.0.0.1:${await freePort()}` }, { id: 'b', url: `http://127.0.0.1:${await freePort()}` }];
  const secret = crypto.randomBytes(24).toString('hex');
  for (const { id } of nodes) {
    fs.mkdirSync(path.join(root, id));
    fs.writeFileSync(path.join(root, id, 'cluster.json'), JSON.stringify({ self: id, secret, pollMs: 200, failoverMs: 5000, startupMs: 600, nodes }));
  }
  const env = (id: string, port: string) => {
    const { JWT_SECRET: _jwt, MACHINE_TOKENS: _tokens, HARE_HTTPS_ENTRY: _https, ...rest } = process.env;
    return { ...rest, DB_PATH: path.join(root, id, 'users.db'), PORT: port, HOST: '127.0.0.1', HARE_HOME: path.join(root, id) };
  };
  execFileSync(process.execPath, ['-e', "require('./auth').createUser('alice', 'secret-alice', 'user').then(() => process.exit(0))"],
    { cwd: SERVER_DIR, env: env('a', '0') });
  for (const { id, url } of nodes) {
    const child = spawn(process.execPath, ['index.js'], { cwd: SERVER_DIR, env: env(id, new URL(url).port), stdio: 'ignore' });
    t.after(async () => { child.kill('SIGKILL'); if (child.exitCode === null && child.signalCode === null) await once(child, 'exit'); });
  }
  const [leader, follower] = nodes.map(n => n.url) as [string, string];
  const entry = new RelayEntry({ target: () => follower });
  t.after(() => entry.close());
  const entryUrl = (await entry.listen({ host: '127.0.0.1', port: 0 }))!.replace(/\/$/, '');

  // 只有 a 有账号：经 b 登录成功，说明 b 已经在转给 a
  const token = await until(async () => {
    const r = await fetch(`${follower}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'alice', password: 'secret-alice' }) });
    return r.ok && (await r.json()).token as string;
  }, '经跟随者登录');

  const open = async (via: string, origin?: string) => {
    const ws = new WebSocket(`${via.replace(/^http/, 'ws')}/ws?token=${encodeURIComponent(token)}&capability=${encodeURIComponent(OWN_PAGES_CAPABILITY)}`, { origin });
    const lists: string[][] = [];
    ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.type === 'open_pages') lists.push(m.origins); });
    t.after(() => ws.terminate());
    await until(() => lists.length, `${via} 收到 open_pages`);
    return { ws, lists };
  };
  const light = await open(leader);
  assert.deepEqual(light.lists, [[]], '一个页面也没开时是空的；菜单栏自己不算');
  await open(follower, 'https://workbox.example.ts.net:3443');
  const viaEntry = await open(entryUrl, 'http://100.64.0.10:7383');
  const both = ['http://100.64.0.10:7383', 'https://workbox.example.ts.net:3443'];
  await until(() => JSON.stringify(light.lists.at(-1)) === JSON.stringify(both), '两个网址都到了');
  assert.deepEqual(viaEntry.lists[0], both, '反方向也通：经入口的连接同样收得到');
  viaEntry.ws.close();
  await until(() => JSON.stringify(light.lists.at(-1)) === JSON.stringify(both.slice(1)), '入口那页关掉后去掉它');
});

// packages/server/tests/profile-accent.test.mts
// 强调色跟着账号走（docs/appearance.md）：GET /api/me 与 PATCH /api/profile 的 accent 字段，真 HTTP、真库。
// 起点是一个**老库**（有 language 列、没有 accent 列）：上线时当场补列，存量用户读出来是「没存过」，别的资料不动。
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';

const require = createRequire(import.meta.url);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-profile-accent-'));
// auth.js 在模块顶层就把 DB_PATH 读成常量，必须在 require 之前指到临时目录
process.env.DB_PATH = path.join(TMP, 'users.db');

interface Reply { status: number; body: Record<string, unknown> | null; raw: string }

let server: http.Server;
let port = 0;

function request(method: string, pathname: string, { token, body }: { token?: string; body?: unknown } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const headers: Record<string, string | number> = {};
    if (payload) { headers['Content-Type'] = 'application/json'; headers['Content-Length'] = payload.length; }
    if (token) headers.Authorization = `Bearer ${token}`;
    const r = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { raw += c; });
      res.on('end', () => {
        let json: Record<string, unknown> | null = null;
        try { json = JSON.parse(raw); } catch { /* 非 JSON 响应交给断言去报 */ }
        resolve({ status: res.statusCode ?? 0, body: json, raw });
      });
    });
    r.on('error', reject);
    if (payload) r.write(payload);
    r.end();
  });
}

/** 造一个「强调色上线之前」的 users.db：昵称 / 头像 / 语言都有，没有 accent 列。 */
async function seedDbWithoutAccent(users: Array<{ username: string; password: string; language?: string }>): Promise<void> {
  const initSqlJs = require('sql.js');
  const bcrypt = require('bcryptjs');
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run(`CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    nickname TEXT,
    avatar TEXT,
    language TEXT
  )`);
  for (const { username, password, language } of users) {
    db.run('INSERT INTO users (username, password_hash, created_at, language) VALUES (?, ?, ?, ?)',
      [username, await bcrypt.hash(password, 4), Date.now(), language ?? null]);
  }
  fs.writeFileSync(process.env.DB_PATH as string, Buffer.from(db.export()));
  db.close();
}

async function login(username: string, password: string): Promise<string> {
  const res = await request('POST', '/api/login', { body: { username, password } });
  assert.equal(res.status, 200, `登录失败：${res.raw}`);
  return res.body?.token as string;
}

let alice = '';
let bob = '';

before(async () => {
  await seedDbWithoutAccent([
    { username: 'alice', password: 'secret123', language: 'en' },
    { username: 'bob', password: 'secret456' },
  ]);
  const { app } = require('../index.js');
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
  alice = await login('alice', 'secret123');
  bob = await login('bob', 'secret456');
});

after(() => {
  server?.close();
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 3 });
});

test('老库补出 accent 列：存量用户读出来是 null，字段一定在响应里，别的资料不动', async () => {
  const me = await request('GET', '/api/me', { token: alice });
  assert.equal(me.status, 200);
  assert.ok(me.body && 'accent' in me.body, '前端靠「有没有 accent 字段」判断 relay 认不认强调色');
  assert.equal(me.body?.accent, null);
  assert.equal(me.body?.defaultMachine, null, 'old database gains an unset default machine');
  assert.equal(me.body?.language, 'en');
});

test('预设名存进账号、换一张票（另一台设备）读出来也是它', async () => {
  const saved = await request('PATCH', '/api/profile', { token: alice, body: { accent: 'brand' } });
  assert.equal(saved.status, 200);
  assert.equal(saved.body?.accent, 'brand');
  const otherDevice = await login('alice', 'secret123');
  const me = await request('GET', '/api/me', { token: otherDevice });
  assert.equal(me.body?.accent, 'brand');
});

test('自定义色：#rrggbb，大写统一存成小写', async () => {
  const saved = await request('PATCH', '/api/profile', { token: alice, body: { accent: '#CA4D25' } });
  assert.equal(saved.status, 200);
  assert.equal(saved.body?.accent, '#ca4d25');
  const me = await request('GET', '/api/me', { token: alice });
  assert.equal(me.body?.accent, '#ca4d25');
});

test('只改强调色不碰语言、昵称；只改语言不碰强调色', async () => {
  await request('PATCH', '/api/profile', { token: alice, body: { nickname: 'Alice' } });
  await request('PATCH', '/api/profile', { token: alice, body: { accent: 'teal' } });
  let me = await request('GET', '/api/me', { token: alice });
  assert.equal(me.body?.accent, 'teal');
  assert.equal(me.body?.language, 'en');
  assert.equal(me.body?.nickname, 'Alice');
  await request('PATCH', '/api/profile', { token: alice, body: { language: 'zh-CN' } });
  me = await request('GET', '/api/me', { token: alice });
  assert.equal(me.body?.accent, 'teal');
  assert.equal(me.body?.language, 'zh-CN');
});

test('一次请求同时改语言和强调色', async () => {
  const res = await request('PATCH', '/api/profile', { token: bob, body: { language: 'en', accent: 'rose' } });
  assert.equal(res.status, 200);
  assert.equal(res.body?.language, 'en');
  assert.equal(res.body?.accent, 'rose');
});

test('偏好是每个账号各自的：alice 改了，bob 的不变', async () => {
  await request('PATCH', '/api/profile', { token: alice, body: { accent: 'amber' } });
  const me = await request('GET', '/api/me', { token: bob });
  assert.equal(me.body?.accent, 'rose');
});

test('null / 空串 = 清空，回到「没存过」', async () => {
  for (const value of [null, '']) {
    await request('PATCH', '/api/profile', { token: bob, body: { accent: 'green' } });
    const res = await request('PATCH', '/api/profile', { token: bob, body: { accent: value } });
    assert.equal(res.status, 200);
    assert.equal(res.body?.accent, null, `传 ${JSON.stringify(value)} 应当清空`);
  }
});

test('不认识的强调色被拒：400 + 稳定的 code + 中文 error，库里的旧值不变', async () => {
  await request('PATCH', '/api/profile', { token: bob, body: { accent: 'graphite' } });
  for (const bad of ['purple', 'Brand', '#12345', '#1234567', 'ca4d25', '#ggg000', 'rgb(1,2,3)', 42, { id: 'brand' }]) {
    const res = await request('PATCH', '/api/profile', { token: bob, body: { accent: bad } });
    assert.equal(res.status, 400, `应拒绝 ${JSON.stringify(bad)}`);
    assert.equal(res.body?.code, 'unsupported_accent');
    assert.match(String(res.body?.error), /不认识的强调色/);
    assert.deepEqual(res.body?.params, { presets: 'brand / indigo / sky / teal / green / rose / amber / graphite' });
  }
  const me = await request('GET', '/api/me', { token: bob });
  assert.equal(me.body?.accent, 'graphite');
});

test('一个字段不合法就整条拒绝：同一请求里合法的语言也不落库', async () => {
  await request('PATCH', '/api/profile', { token: bob, body: { language: 'zh-CN' } });
  const res = await request('PATCH', '/api/profile', { token: bob, body: { language: 'en', accent: 'nope' } });
  assert.equal(res.status, 400);
  const me = await request('GET', '/api/me', { token: bob });
  assert.equal(me.body?.language, 'zh-CN');
});

test('没有可改的字段时的提示里列出了 accent', async () => {
  const res = await request('PATCH', '/api/profile', { token: bob, body: { theme: 'dark' } });
  assert.equal(res.status, 400);
  assert.equal(res.body?.code, 'no_profile_fields');
  assert.match(String(res.body?.error), /accent/);
});

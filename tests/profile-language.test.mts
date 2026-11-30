// tests/profile-language.test.mts
// 界面语言跟着账号走（docs/i18n.md 第 3 节）：GET /api/me 与 PATCH /api/profile 的 language 字段，真 HTTP、真库。
// 起点和 profile-api.test.js 一样是一个**老库**（没有 language 列）：上线时当场补列，存量用户读出来是「没存过」。
// 顺带核对给人看的错误都带了稳定的 code（前端按界面语言渲染，中文 error 照旧给旧前端）。
import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';

const require = createRequire(import.meta.url);
const SERVER_DIR = path.join(import.meta.dirname, '../packages/server');
const serverRequire = (name: string) => require(require.resolve(name, { paths: [SERVER_DIR] }));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-profile-language-'));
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

/** 造一个「语言偏好上线之前」的 users.db：有昵称 / 头像列，没有 language 列。 */
async function seedDbWithoutLanguage(users: Array<{ username: string; password: string; nickname?: string }>): Promise<void> {
  const initSqlJs = serverRequire('sql.js');
  const bcrypt = serverRequire('bcryptjs');
  const SQL = await initSqlJs();
  const db = new SQL.Database();
  db.run(`CREATE TABLE users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    username TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    role TEXT NOT NULL DEFAULT 'user',
    nickname TEXT,
    avatar TEXT
  )`);
  for (const { username, password, nickname } of users) {
    db.run('INSERT INTO users (username, password_hash, created_at, nickname) VALUES (?, ?, ?, ?)',
      [username, await bcrypt.hash(password, 4), Date.now(), nickname ?? null]);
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
  await seedDbWithoutLanguage([
    { username: 'alice', password: 'secret123', nickname: 'Alice' },
    { username: 'bob', password: 'secret456' },
  ]);
  const { app } = require('../packages/server/index.js');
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

test('老库补出 language 列：存量用户读出来是 null（没存过），字段一定在响应里', async () => {
  const me = await request('GET', '/api/me', { token: alice });
  assert.equal(me.status, 200);
  assert.ok(me.body && 'language' in me.body, '前端靠「有没有 language 字段」判断 relay 认不认语言偏好');
  assert.equal(me.body?.language, null);
});

test('存进账号、换一张票（另一台设备）读出来也是它', async () => {
  const saved = await request('PATCH', '/api/profile', { token: alice, body: { language: 'en' } });
  assert.equal(saved.status, 200);
  assert.equal(saved.body?.language, 'en');
  const otherDevice = await login('alice', 'secret123');
  const me = await request('GET', '/api/me', { token: otherDevice });
  assert.equal(me.body?.language, 'en');
});

test('只改语言不碰昵称与头像；只改昵称不碰语言', async () => {
  await request('PATCH', '/api/profile', { token: alice, body: { language: 'zh-CN' } });
  let me = await request('GET', '/api/me', { token: alice });
  assert.equal(me.body?.nickname, 'Alice');
  assert.equal(me.body?.language, 'zh-CN');
  await request('PATCH', '/api/profile', { token: alice, body: { nickname: 'Alice B' } });
  me = await request('GET', '/api/me', { token: alice });
  assert.equal(me.body?.language, 'zh-CN');
  assert.equal(me.body?.nickname, 'Alice B');
});

test('偏好是每个账号各自的：bob 没存过，不受 alice 影响', async () => {
  const me = await request('GET', '/api/me', { token: bob });
  assert.equal(me.body?.language, null);
});

test('null / 空串 = 清空，回到「没存过」', async () => {
  await request('PATCH', '/api/profile', { token: bob, body: { language: 'en' } });
  for (const value of [null, '']) {
    await request('PATCH', '/api/profile', { token: bob, body: { language: 'en' } });
    const res = await request('PATCH', '/api/profile', { token: bob, body: { language: value } });
    assert.equal(res.status, 200);
    assert.equal(res.body?.language, null, `传 ${JSON.stringify(value)} 应当清空`);
  }
});

test('不认识的语言被拒：400 + 稳定的 code + 中文 error，库里的旧值不变', async () => {
  await request('PATCH', '/api/profile', { token: bob, body: { language: 'en' } });
  for (const bad of ['fr', 'EN', 'zh', 42, { lang: 'en' }]) {
    const res = await request('PATCH', '/api/profile', { token: bob, body: { language: bad } });
    assert.equal(res.status, 400, `应拒绝 ${JSON.stringify(bad)}`);
    assert.equal(res.body?.code, 'unsupported_language');
    assert.match(String(res.body?.error), /不支持的界面语言/);
    assert.deepEqual(res.body?.params, { languages: 'zh-CN / en' });
  }
  const me = await request('GET', '/api/me', { token: bob });
  assert.equal(me.body?.language, 'en');
});

test('校验失败一律带 code（与参数）：昵称超长、没有可改字段、登录失败', async () => {
  const tooLong = await request('PATCH', '/api/profile', { token: bob, body: { nickname: 'x'.repeat(40) } });
  assert.equal(tooLong.status, 400);
  assert.equal(tooLong.body?.code, 'nickname_too_long');
  assert.deepEqual(tooLong.body?.params, { max: 24 });
  assert.match(String(tooLong.body?.error), /昵称最多 24 个字符/);

  const nothing = await request('PATCH', '/api/profile', { token: bob, body: { role: 'admin' } });
  assert.equal(nothing.status, 400);
  assert.equal(nothing.body?.code, 'no_profile_fields');
  assert.match(String(nothing.body?.error), /language/);

  const wrong = await request('POST', '/api/login', { body: { username: 'bob', password: 'nope-nope' } });
  assert.equal(wrong.status, 401);
  assert.equal(wrong.body?.code, 'invalid_credentials');
  assert.equal(wrong.body?.error, 'Invalid credentials', '旧前端照旧显示原来的 error');
});

test('改密码的错误带 code：新密码太短、旧密码不对', async () => {
  const short = await request('POST', '/api/change-password', { token: bob, body: { oldPassword: 'secret456', newPassword: '123' } });
  assert.equal(short.status, 400);
  assert.equal(short.body?.code, 'password_too_short');
  assert.deepEqual(short.body?.params, { min: 6 });

  const wrongOld = await request('POST', '/api/change-password', { token: bob, body: { oldPassword: 'not-it', newPassword: '1234567' } });
  assert.equal(wrongOld.status, 401);
  assert.equal(wrongOld.body?.code, 'wrong_old_password');
  assert.equal(wrongOld.body?.error, '旧密码错误');
});

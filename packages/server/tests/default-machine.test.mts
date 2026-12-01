import assert from 'node:assert/strict';
import { test, before, after } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import harness from './helpers/task-relay.js';
const require = createRequire(import.meta.url);
let h: Awaited<ReturnType<typeof harness.startTaskRelay>>;
before(async () => {
  h = await harness.startTaskRelay({ users: [['alice', 'demo-pass'], ['bob', 'demo-pass']], machines: ['workbox', 'laptop-a'] });
  await h.machine('workbox', []);
});
after(async () => { await h.stop(); });
const get = (user = 'alice') => h.request('GET', '/api/me', { token: h.jwts[user] });
const save = (body: object, user = 'alice') => h.request('PATCH', '/api/profile', { token: h.jwts[user], body });

test('unset, online and offline catalog for ordinary users, authenticated access', async () => {
  assert.equal((await get()).body.defaultMachine, null);
  const catalog = await h.request('GET', '/api/launch-machines', { token: h.jwts.alice });
  assert.deepEqual(catalog.body, [{ machineId: 'workbox', online: true }, { machineId: 'laptop-a', online: false }]);
  assert.equal((await h.request('GET', '/api/launch-machines')).status, 401);
});

test('save exact ID, preserve other fields, isolate accounts, persist to users.db and second login', async () => {
  assert.equal((await save({ defaultMachine: 'workbox', language: 'en' })).body.defaultMachine, 'workbox');
  await save({ nickname: 'Alice' });
  assert.equal((await get()).body.defaultMachine, 'workbox');
  assert.equal((await get('bob')).body.defaultMachine, null);
  await h.login('alice', 'demo-pass');
  assert.equal((await get()).body.defaultMachine, 'workbox');
  const SQL = await require('sql.js')();
  const db = new SQL.Database(fs.readFileSync(path.join(h.dataDir, 'users.db')));
  assert.deepEqual(db.exec("SELECT default_machine, language FROM users WHERE username = 'alice'")[0].values, [['workbox', 'en']]);
  db.close();
  await h.restart();
  assert.equal((await get()).body.defaultMachine, 'workbox');
});

test('offline defaults are valid; invalid input rejects the entire patch; null clears', async () => {
  assert.equal((await save({ defaultMachine: 'laptop-a' })).status, 200);
  for (const value of [123, {}, [], true, 'missing', ' workbox ']) {
    const response = await save({ defaultMachine: value, nickname: 'Changed' });
    assert.equal(response.status, 400);
    assert.equal(response.body.code, 'invalid_default_machine');
  }
  assert.equal((await get()).body.defaultMachine, 'laptop-a');
  assert.equal((await get()).body.nickname, 'Alice');
  for (const value of [null, '']) {
    assert.equal((await save({ defaultMachine: value })).body.defaultMachine, null);
  }
});

import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import harness from './helpers/task-relay.js';

type Relay = Awaited<ReturnType<typeof harness.startTaskRelay>>;
type Browser = Awaited<ReturnType<Relay['browser']>>;
type Machine = Awaited<ReturnType<Relay['machine']>>;
let h: Relay;
const users: [string, string, string?][] = [['alice', 'demo-pass', 'admin'], ['bob', 'demo-pass']];
const capabilities = ['quota/1'];
const start = 1_800_000_000_000;

function claude(percent: number, fetchedAt: number) {
  return {
    provider: 'claude', accountKey: 'alice', accountLabel: 'Alice', plan: 'Pro', fetchedAt,
    windows: [{ id: 'seven_day', label: '', minutes: 10080, remainingPercent: percent, resetsAt: null }],
  };
}

const send = (machine: Machine, accounts: unknown) => machine.send(JSON.stringify({ type: 'account_quota', accounts }));
const quotaMessages = (ws: Browser) => ws.msgs.filter(m => m.type === 'account_quota');
const latest = (ws: Browser) => quotaMessages(ws).at(-1)?.accounts;

before(async () => {
  h = await harness.startTaskRelay({ users, machines: ['workbox', 'laptop-a', 'gpubox1'] });
});
after(async () => { await h.stop(); });

test('quota snapshots deduplicate visible machines, preserve the last success through errors and restart, and remove signed-out accounts', async () => {
  const workbox = await h.machine('workbox', [], { capabilities });
  const laptop = await h.machine('laptop-a', [], { capabilities });
  const older = await h.machine('gpubox1', []);
  const admin = await h.browser('alice', { ownOnly: true });
  const bob = await h.browser('bob');
  assert.deepEqual(latest(bob), []);
  assert.deepEqual(latest(admin), []);
  send(workbox, [claude(80, start)]);
  await harness.waitFor(() => latest(bob)?.length === 1, 'first quota snapshot');
  const newer = claude(42, start + 1000);
  send(laptop, [{ ...newer, extra: 'discard-me', windows: [{ ...newer.windows[0], extra: 'discard-me' }] }]);
  await harness.waitFor(() => latest(admin)[0]?.machines.length === 2, 'deduplicated machines');
  assert.deepEqual(latest(admin), [{ ...newer, machines: ['laptop-a', 'workbox'], errors: [] }]);

  const expired = { ...newer, windows: [], fetchedAt: start + 2000, error: { code: 'expired', extra: 'discard-me' } };
  send(laptop, [expired]);
  const combined = { ...newer, machines: ['laptop-a', 'workbox'], errors: [{ machineId: 'laptop-a', code: 'expired', fetchedAt: expired.fetchedAt }] };
  await harness.waitFor(() => latest(bob)[0]?.errors.length === 1 && latest(admin)[0]?.errors.length === 1, 'per-machine error');
  assert.deepEqual(latest(bob), [combined]);
  assert.deepEqual(latest(admin), [combined]);

  bob.send(JSON.stringify({ type: 'account_quota_refresh', machineId: 'gpubox1' }));
  const refreshed = (ws: Machine) => ws.msgs.filter(m => m.type === 'account_quota_refresh');
  await harness.waitFor(() => refreshed(laptop).length && refreshed(workbox).length, 'refresh forwarding');
  assert.deepEqual(refreshed(laptop), [{ type: 'account_quota_refresh' }]);
  assert.deepEqual(refreshed(older), []);

  const file = path.join(h.dataDir, 'account-quota.json');
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /discard-me/);
  await h.restart();
  const restoredAdmin = await h.browser('alice');
  const restoredBob = await h.browser('bob');
  assert.deepEqual(latest(restoredBob), [combined]);
  assert.deepEqual(latest(restoredAdmin), [combined]);

  const revoked = await h.request('DELETE', '/api/machines/laptop-a', { token: h.jwts.alice });
  assert.equal(revoked.status, 200);
  await harness.waitFor(() => latest(restoredBob)[0].machines.length === 1, 'removed machine leaves launch catalog');
  assert.deepEqual(latest(restoredBob), [{ ...claude(80, start), machines: ['workbox'], errors: [] }]);
  assert.deepEqual(latest(restoredAdmin), [combined]);

  const reconnected = await h.machine('workbox', [], { capabilities });
  send(reconnected, []);
  await harness.waitFor(() => latest(restoredBob).length === 0
    && latest(restoredAdmin)[0]?.machines.length === 1, 'signed-out machine');
  assert.deepEqual(latest(restoredAdmin), [{ ...combined, machines: ['laptop-a'] }]);
});

test('quota relay validates the whole snapshot and uses authenticated machine identity', async () => {
  const machine = await h.machine('workbox', [], { capabilities });
  const bob = await h.browser('bob');
  const record = { ...claude(20, start), provider: 'codex',
    credits: { hasCredits: true, unlimited: false, balance: '3.25' } };
  const otherProvider = claude(19, start);
  machine.send(JSON.stringify({ type: 'account_quota', machineId: 'laptop-a', accounts: [record, otherProvider] }));
  await harness.waitFor(() => latest(bob).length === 2, 'distinct providers sharing an account key');
  const expected = [otherProvider, record].map(row => ({ ...row, errors: [], machines: ['workbox'] }));
  assert.deepEqual(latest(bob), expected);
  const file = path.join(h.dataDir, 'account-quota.json');
  const saved = fs.readFileSync(file);
  for (const malformed of [null, {}, [record, null], [{ ...record, error: { code: 'unrecognized' } }],
    [{ ...record, windows: [{ ...record.windows[0], remainingPercent: 101 }] }], [{ ...record, accountLabel: [] }],
    [{ ...record, credits: { hasCredits: true, unlimited: false, balance: 4 } }], [record, record]]) {
    send(machine, malformed);
  }
  // An ordered marker on the same connection establishes that the relay consumed the invalid frames.
  const barrier = harness.S('workbox');
  await machine.sessions([barrier]);
  assert.deepEqual(fs.readFileSync(file), saved);
  assert.deepEqual(latest(bob), expected);

  const errorOnly = { ...record, accountKey: 'bob', accountLabel: 'Bob', windows: [], credits: undefined,
    error: { code: 'rate_limited', retryAt: start + 5000 } };
  send(machine, [errorOnly]);
  await harness.waitFor(() => latest(bob)[0]?.accountKey === 'bob', 'error-only account');
  assert.deepEqual(latest(bob)[0].windows, []);
  assert.deepEqual(latest(bob)[0].errors, [{ machineId: 'workbox', ...errorOnly.error, fetchedAt: start }]);
});

test('failed quota persistence retains the durable view, reports a code and accepts the next report', async () => {
  const machine = await h.machine('workbox', [], { capabilities });
  const viewer = await h.browser('bob');
  const base = claude(77, start + 3000);
  send(machine, [base]);
  await harness.waitFor(() => latest(viewer).some((row: typeof base) => row.fetchedAt === base.fetchedAt), 'initial durable quota');
  const file = path.join(h.dataDir, 'account-quota.json');
  const original = fs.readFileSync(file);
  const previous = latest(viewer);
  const updated = claude(50, start + 4000);
  fs.renameSync(file, file + '.saved');
  fs.mkdirSync(file);
  try {
    send(machine, [updated]);
    const err = await harness.waitFor(() => viewer.msgs.find(m => m.type === 'account_quota_error'), 'quota save error');
    assert.deepEqual(err, { type: 'account_quota_error', code: 'quota_save_failed', params: { machineId: 'workbox' } });
    const secondViewer = await h.browser('bob');
    assert.deepEqual(latest(secondViewer), previous);
  } finally {
    fs.rmdirSync(file);
    fs.renameSync(file + '.saved', file);
  }
  assert.deepEqual(fs.readFileSync(file), original);
  send(machine, [updated]);
  await harness.waitFor(() => latest(viewer).some((row: typeof base) => row.fetchedAt === updated.fetchedAt), 'quota persisted after recovery');
});

test('production daemon waits for browser interaction at connect and reconnect before reading local subscriptions', async () => {
  const home = fs.mkdtempSync(path.join(h.dataDir, 'daemon-'));
  const authDir = path.join(home, '.grok');
  fs.mkdirSync(authDir);
  const file = path.join(authDir, 'auth.json');
  const credential = JSON.stringify({ example: {
    auth_mode: 'oidc', oidc_issuer: 'https://auth.x.ai', key: 'unusable-fixture', user_id: 'kai', email: 'kai@example.com',
    create_time: '2020-01-01T00:00:00Z', expires_at: '2020-02-01T00:00:00Z',
  } });
  fs.writeFileSync(file, credential);
  // PATH 只有这个空目录，任何 CLI 都找不到；macOS 的负载采集要 vm_stat，没有它就不报负载，下面等不到
  fs.mkdirSync(path.join(home, 'bin'));
  if (process.platform === 'darwin') fs.symlinkSync('/usr/bin/vm_stat', path.join(home, 'bin', 'vm_stat'));
  const viewer = await h.browser('alice');
  const daemon = fork(new URL('./helpers/quota-daemon.mts', import.meta.url), {
    cwd: home, env: { HOME: home, PATH: path.join(home, 'bin'), ZMX_DIR: path.join(home, 'zmx') },
  });
  const exited = once(daemon, 'exit');
  try {
    daemon.send({ url: `ws://127.0.0.1:${h.port}/ws`, machineToken: h.tokens.gpubox1, machineId: 'gpubox1' });
    const visible = () => latest(viewer).find((r: { provider: string }) => r.provider === 'grok');
    const connection = await harness.waitFor(() => {
      const machine = h.relay.machines.get('gpubox1');
      return machine?.capabilities.includes('quota/1') && machine.stats && machine.ws;
    }, 'production daemon registers and reports stats', 10000);
    assert.equal(visible(), undefined);
    viewer.send(JSON.stringify({ type: 'account_quota_refresh' }));
    const row = await harness.waitFor(visible, 'first interaction collects local quota', 10000);
    assert.equal(row.accountLabel, 'kai@example.com');
    assert.deepEqual(row.machines, ['gpubox1']);
    assert.deepEqual(row.errors, [{ machineId: 'gpubox1', code: 'expired', fetchedAt: row.fetchedAt }]);
    assert.equal(fs.readFileSync(file, 'utf8'), credential);
    fs.unlinkSync(file);
    connection.close(1012, 'restart');
    await harness.waitFor(() => {
      const machine = h.relay.machines.get('gpubox1');
      return machine && machine.ws !== connection && machine.capabilities.includes('quota/1') && machine.stats;
    }, 'production daemon reconnects and reports stats', 20000);
    assert.deepEqual(visible(), row);
    viewer.send(JSON.stringify({ type: 'account_quota_refresh', force: true }));
    await harness.waitFor(() => !visible(), 'next interaction collects sign-out');
    assert.doesNotMatch(fs.readFileSync(path.join(h.dataDir, 'account-quota.json'), 'utf8'), /unusable-fixture/);
  } finally {
    daemon.disconnect();
    await exited;
  }
});

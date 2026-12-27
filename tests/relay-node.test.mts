// 可接任的开发机在 daemon 这一端（lib/relay-node.mts，docs/multi-relay.md 第 8 节）：自检查得出缺什么、加入配置怎么落盘。
// relay 一侧的整条加入链路（标记 → 自检 → 发配置 → 起节点 → 同步 → 接任）在 packages/server/tests/cluster-e2e.test.mts。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { RelayNode, nodeInstalled, nodeUrl, parseJoinConfig, portFree, preflight, writeNodeFiles } from '../lib/relay-node.mts';
import type { NodeSetup } from '../lib/relay-node.mts';

const SERVER_DIR = path.resolve(import.meta.dirname, '..', 'packages', 'server');
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

const setup = (over: Partial<NodeSetup> = {}): NodeSetup => ({
  dir: path.join(tmp('hare-node-'), 'relay-node'), serverDir: SERVER_DIR, platform: 'launchd',
  host: '127.0.0.1', port: 7383, serviceFile: null, ...over,
});

test('自检：这份仓库的 relay 依赖、前端都在 → 没问题；缺依赖、缺前端、Node 太旧、没 tailnet 地址、不支持的系统都说出来', () => {
  assert.deepEqual(preflight(setup()), []);
  const empty = tmp('hare-node-srv-');
  const problems = preflight(setup({ serverDir: empty, platform: null, host: null, nodeVersion: '20.19.0' }));
  assert.equal(problems.length, 5, problems.join('\n'));
  assert.match(problems.join('\n'), /没有现成的服务托管/);
  assert.match(problems.join('\n'), /Node 是 20\.19\.0，relay 要 ≥ 22\.18/);
  assert.match(problems.join('\n'), /缺 relay 依赖 express、sql\.js、bcryptjs、jsonwebtoken、web-push/);
  assert.match(problems.join('\n'), /没有前端构建产物/);
  assert.match(problems.join('\n'), /没有 tailnet 地址/);
});

test('自检：本机已经装着别的 relay 服务（不是本节点的）→ 不能加入；本节点自己装的不算', () => {
  const s = setup();
  const serviceFile = path.join(tmp('hare-node-svc-'), 'com.hare.relay.plist');
  fs.writeFileSync(serviceFile, '<plist/>');
  assert.match(preflight({ ...s, serviceFile }).join('\n'), /已经装了别的 relay 服务/);
  writeNodeFiles(s.dir, joinConfig());
  assert.deepEqual(preflight({ ...s, serviceFile }), []);
});

function joinConfig(over: Record<string, unknown> = {}) {
  return {
    self: 'm-laptop-c', member: true, secret: 'k'.repeat(40), pollMs: 1000, failoverMs: 8000, startupMs: 3000,
    nodes: [{ id: 'a', url: 'http://100.64.0.1:3000' }, { id: 'b', url: 'http://100.64.0.2:3000' }],
    members: [{ id: 'm-laptop-c', machineId: 'laptop-c', url: 'http://100.64.0.3:7383/', joinedAt: 1 }],
    ...over,
  };
}

test('加入配置落盘：cluster.json（带 member: true、不含名单）和成员名单都是 0600，目录 0700；配置不对就不写', () => {
  const dir = path.join(tmp('hare-node-files-'), 'relay-node');
  assert.equal(nodeInstalled(dir), false);
  assert.deepEqual(writeNodeFiles(dir, joinConfig()), { self: 'm-laptop-c' });
  assert.equal(nodeInstalled(dir), true);
  const cluster = JSON.parse(fs.readFileSync(path.join(dir, 'cluster.json'), 'utf8'));
  assert.equal(cluster.member, true);
  assert.equal(cluster.members, undefined);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'cluster-members.json'), 'utf8')).members.map((m: { id: string }) => m.id), ['m-laptop-c']);
  for (const f of ['cluster.json', 'cluster-members.json']) assert.equal(fs.statSync(path.join(dir, f)).mode & 0o777, 0o600, f);
  assert.equal(fs.statSync(dir).mode & 0o777, 0o700);

  assert.throws(() => parseJoinConfig(joinConfig({ secret: 'short' })), /缺集群密钥/);
  assert.throws(() => parseJoinConfig(joinConfig({ self: 'a' })), /self 不对/);
  assert.throws(() => parseJoinConfig(joinConfig({ members: [] })), /成员名单里没有本机/);
});

test('端口：被占着就不空；nodeUrl 拼出 relay 地址', async () => {
  const s = net.createServer().listen(0, '127.0.0.1');
  await once(s, 'listening');
  const port = (s.address() as net.AddressInfo).port;
  assert.equal(await portFree('127.0.0.1', port), false);
  s.close();
  await once(s, 'close');
  assert.equal(await portFree('127.0.0.1', port), true);
  assert.equal(nodeUrl({ host: '100.64.0.3', port: 7383 }), 'http://100.64.0.3:7383');
  assert.equal(nodeUrl({ host: 'fd7a::3', port: 7383 }), 'http://[fd7a::3]:7383');
});

test('退出还没做完，又被标成可接任、又连上一次 relay：等它退完再自检，不说自己还在跑', async () => {
  const node = setup({ port: 0 });
  const said: unknown[] = [];
  let open = true;
  const relayNode = new RelayNode({
    setup: () => node,
    send: msg => said.push(msg.state),
    entry: { open: () => { open = true; }, close: () => { open = false; }, holds: () => open },
    // 真的装卸要动这台机器的 launchd / systemd；这里只有它们要花时间这一点
    service: { install: () => delay(200), uninstall: () => delay(200) },
    log: () => {},
  });
  const config = { self: 'm-workbox', secret: 's'.repeat(32), nodes: [{ id: 'a' }, { id: 'b' }], members: [{ id: 'm-workbox' }] };
  await relayNode.join(config);
  const left = relayNode.leave();
  const ready = relayNode.prepare();
  relayNode.onConnected();
  await Promise.all([left, ready]);
  await relayNode.join(config);
  assert.deepEqual(said, ['running', 'left', 'ready', 'running']);
  assert.ok(relayNode.installed);
});

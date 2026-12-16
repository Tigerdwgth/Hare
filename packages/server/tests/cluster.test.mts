// packages/server/tests/cluster.test.mts
// 多入口 relay（docs/multi-relay.md）的各个部件：配置校验、节点签名、选主规则、数据文件同步、HTTP / WebSocket 转发。
// 转发用真 HTTP 服务和真 WebSocket（ws 库）在本机端口上跑，不替换任何网络层。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { parseClusterConfig, signRequest, verifyRequest } from '../cluster-config.mts';
import type { ClusterConfig } from '../cluster-config.mts';
import { decide } from '../cluster-election.mts';
import type { NodeStatus, PeerView, Role, SelfState } from '../cluster-election.mts';
import { backupDataFiles, FollowerFiles, LeaderFiles, SYNCED_FILES } from '../cluster-sync.mts';
import { proxyHttp, proxyUpgrade, VIA_HEADER } from '../cluster-proxy.mts';
import { mergeNodes, memberId, readMembers, writeMembers } from '../cluster-members.mts';
import { Cluster } from '../cluster.mts';
import { ClusterJoin } from '../cluster-join.mts';

const SECRET = 's'.repeat(40);
const cfgFor = (self: string, extra: Record<string, unknown> = {}): ClusterConfig => parseClusterConfig({
  self, secret: SECRET, failoverMs: 8000, startupMs: 3000,
  nodes: [{ id: 'a', url: 'http://127.0.0.1:3001' }, { id: 'b', url: 'http://127.0.0.1:3002' }, { id: 'c', url: 'http://127.0.0.1:3003' }],
  ...extra,
});

test('配置：缺项、重复、地址带路径都报出是哪一项', () => {
  const base = { self: 'a', secret: SECRET, nodes: [{ id: 'a', url: 'http://h1:3000' }, { id: 'b', url: 'http://h2:3000' }] };
  assert.equal(parseClusterConfig(base).pollMs, 1000);
  assert.throws(() => parseClusterConfig({ ...base, secret: 'short' }), /secret 至少/);
  assert.throws(() => parseClusterConfig({ ...base, self: 'z' }), /self 必须是 nodes 里的一个 id/);
  assert.throws(() => parseClusterConfig({ ...base, nodes: [base.nodes[0]] }), /至少要两台/);
  assert.throws(() => parseClusterConfig({ ...base, nodes: [base.nodes[0], { id: 'a', url: 'http://h3:1' }] }), /a 重复了/);
  assert.throws(() => parseClusterConfig({ ...base, nodes: [base.nodes[0], { id: 'b', url: 'http://h2:3000/ws' }] }), /不带路径/);
  assert.throws(() => parseClusterConfig({ ...base, nodes: [base.nodes[0], { id: 'b', url: 'ftp://h2' }] }), /不带路径/);
  assert.equal(parseClusterConfig({ ...base, nodes: [base.nodes[0], { id: 'b', url: 'https://relay.example.com/' }] }).nodes[1]?.url, 'https://relay.example.com');
});

test('签名：同密钥、同路径、时间窗内才认；换路径、换密钥、过期、冒充名单外的节点都不认', () => {
  const a = cfgFor('a');
  const now = 1_700_000_000_000;
  const h = signRequest(a, 'GET', '/api/cluster/status', now);
  assert.equal(verifyRequest(cfgFor('b'), h, 'GET', '/api/cluster/status', now + 1000), 'a');
  assert.equal(verifyRequest(cfgFor('b'), h, 'GET', '/api/cluster/manifest', now), null);
  assert.equal(verifyRequest(cfgFor('b', { secret: 't'.repeat(40) }), h, 'GET', '/api/cluster/status', now), null);
  assert.equal(verifyRequest(cfgFor('b'), h, 'GET', '/api/cluster/status', now + 61_000), null);
  const forged = h.replace(/^a\./, 'x.');
  assert.equal(verifyRequest(cfgFor('b'), forged, 'GET', '/api/cluster/status', now), null);
  assert.equal(verifyRequest(cfgFor('b'), undefined, 'GET', '/api/cluster/status', now), null);
});

const peer = (id: string, role: Role, seenAt: number, hasData = true, leader: string | null = role === 'leader' ? id : null): [string, PeerView] =>
  [id, { status: { id, role, leader, term: 1, hasData } as NodeStatus, seenAt }];
const me = (over: Partial<SelfState> = {}): SelfState => ({ role: 'candidate', leader: null, hasData: true, bootAt: 0, leaderSeenAt: 0, ...over });

test('选主：有主就跟（不抢主），启动先等，主失联满 failoverMs 后由排最前的有数据节点接任', () => {
  const now = 100_000;
  // 已经有主（排在后面的 c）：排第一的 a 启动后也只是跟随
  assert.deepEqual(decide(cfgFor('a'), me(), new Map([peer('c', 'leader', now)]), now), { action: 'follow', leader: 'c' });
  // 刚启动、谁也没看到：先等 startupMs
  assert.deepEqual(decide(cfgFor('a'), me({ bootAt: now - 1000 }), new Map(), now), { action: 'wait' });
  // 等完了、没有主、自己排第一：接任
  assert.deepEqual(decide(cfgFor('a'), me({ bootAt: now - 5000 }), new Map([peer('b', 'candidate', now)]), now), { action: 'promote' });
  // 排在前面的 a 活着且有数据：b 等它
  assert.deepEqual(decide(cfgFor('b'), me({ bootAt: now - 5000 }), new Map([peer('a', 'candidate', now)]), now), { action: 'wait' });
  // a 没有数据（刚加入还没同步过）：b 接任
  assert.deepEqual(decide(cfgFor('b'), me({ bootAt: now - 5000 }), new Map([peer('a', 'candidate', now, false)]), now), { action: 'promote' });
  // 自己没有数据：永远不接任
  assert.deepEqual(decide(cfgFor('c'), me({ bootAt: 0, hasData: false }), new Map(), now), { action: 'wait' });
  // 跟随中主失联：failoverMs 内先等它回来（重启一次 relay 不换主），过了才接任
  const following = me({ role: 'follower', leader: 'a', leaderSeenAt: now - 3000 });
  const lost = new Map([peer('a', 'leader', now - 9000), peer('c', 'follower', now, true, 'a')]);
  assert.deepEqual(decide(cfgFor('b'), following, lost, now), { action: 'wait' });
  assert.deepEqual(decide(cfgFor('b'), { ...following, leaderSeenAt: now - 9000 }, lost, now), { action: 'promote' });
  // 跟随中主还在：stay
  assert.deepEqual(decide(cfgFor('b'), following, new Map([peer('a', 'leader', now)]), now), { action: 'stay' });
});

test('选主：两台都在当主（网络隔开又连通）时排在后面的让位，排在前面的不动', () => {
  const now = 50_000;
  assert.deepEqual(decide(cfgFor('b'), me({ role: 'leader', leader: 'b' }), new Map([peer('a', 'leader', now)]), now), { action: 'demote', leader: 'a' });
  assert.deepEqual(decide(cfgFor('a'), me({ role: 'leader', leader: 'a' }), new Map([peer('b', 'leader', now)]), now), { action: 'stay' });
  // 两台主都看得到时，跟随者跟排在前面的那台
  assert.deepEqual(decide(cfgFor('c'), me(), new Map([peer('b', 'leader', now), peer('a', 'leader', now)]), now), { action: 'follow', leader: 'a' });
});

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('同步：跟随者按清单取回变了的文件、删掉主那边没有的，白名单外的文件不碰；jwt-secret 取的是主当前用的密钥', async () => {
  const leaderDir = tmpDir('hare-cluster-l-');
  const followerDir = tmpDir('hare-cluster-f-');
  try {
    fs.writeFileSync(path.join(leaderDir, 'users.db'), Buffer.from([1, 2, 3, 0, 255]));
    fs.writeFileSync(path.join(leaderDir, 'tasks.jsonl'), '{"op":"new"}\n');
    fs.writeFileSync(path.join(leaderDir, 'package.json'), '{}');   // 数据目录就是代码目录时的代码文件：不同步
    fs.writeFileSync(path.join(followerDir, 'migrations.jsonl'), 'stale\n');
    fs.writeFileSync(path.join(followerDir, 'cluster.json'), '{"self":"b"}');
    const leader = new LeaderFiles(leaderDir, () => 'leader-jwt');
    const follower = new FollowerFiles(followerDir);
    const fetchFile = async (name: string) => {
      const f = leader.read(name);
      if (!f) throw new Error(`没有 ${name}`);
      return f;
    };
    const changed = await follower.apply(leader.manifest(3), fetchFile);
    assert.deepEqual(changed.sort(), ['jwt-secret', 'migrations.jsonl', 'tasks.jsonl', 'users.db']);
    assert.deepEqual([...fs.readFileSync(path.join(followerDir, 'users.db'))], [1, 2, 3, 0, 255]);
    assert.equal(fs.readFileSync(path.join(followerDir, 'jwt-secret'), 'utf8'), 'leader-jwt');
    assert.equal(fs.statSync(path.join(followerDir, 'users.db')).mode & 0o777, 0o600);
    assert.ok(!fs.existsSync(path.join(followerDir, 'migrations.jsonl')));
    assert.ok(!fs.existsSync(path.join(followerDir, 'package.json')));
    assert.equal(fs.readFileSync(path.join(followerDir, 'cluster.json'), 'utf8'), '{"self":"b"}');
    // 没变就什么都不取
    assert.deepEqual(await follower.apply(leader.manifest(3), async () => { throw new Error('不该取'); }), []);
    // 主改了一个文件：只取这一个
    fs.appendFileSync(path.join(leaderDir, 'tasks.jsonl'), '{"op":"upd"}\n');
    assert.deepEqual(await follower.apply(leader.manifest(3), fetchFile), ['tasks.jsonl']);
    assert.equal(leader.read('../users.db'), null);
    assert.equal(leader.read('package.json'), null);
    // 让位前的备份：只有数据文件
    const backup = backupDataFiles(followerDir);
    assert.ok(backup);
    assert.deepEqual(fs.readdirSync(backup).sort(), ['tasks.jsonl', 'users.db']);
    assert.ok(SYNCED_FILES.includes('project-folders.json'));
  } finally {
    fs.rmSync(leaderDir, { recursive: true, force: true });
    fs.rmSync(followerDir, { recursive: true, force: true });
  }
});

async function listen(server: http.Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

test('转发：HTTP 请求和 WebSocket 原样到主（带 via 头），主的回话原样回来；主连不上回 502', async () => {
  const seen: http.IncomingHttpHeaders[] = [];
  const leader = http.createServer((req, res) => {
    seen.push(req.headers);
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.writeHead(201, { 'content-type': 'application/json', 'x-from': 'leader' });
      res.end(JSON.stringify({ path: req.url, method: req.method, body }));
    });
  });
  const wss = new WebSocketServer({ server: leader });
  wss.on('connection', (ws, req) => {
    ws.send(JSON.stringify({ hello: req.url, via: req.headers[VIA_HEADER], token: req.headers['x-machine-token'] }));
    ws.on('message', (m) => ws.send(`echo:${m}`));
  });
  const leaderPort = await listen(leader);
  const target = { url: `http://127.0.0.1:${leaderPort}`, selfId: 'b' };
  const entry = http.createServer((req, res) => proxyHttp(target, req, res));
  entry.on('upgrade', (req, socket, head) => proxyUpgrade(target, req, socket, head));
  const entryPort = await listen(entry);
  const dead = http.createServer((req, res) => proxyHttp({ url: 'http://127.0.0.1:1', selfId: 'b' }, req, res));
  const deadPort = await listen(dead);
  try {
    const r = await fetch(`http://127.0.0.1:${entryPort}/api/login?x=1`, { method: 'POST', body: '{"u":1}', headers: { authorization: 'Bearer t' } });
    assert.equal(r.status, 201);
    assert.equal(r.headers.get('x-from'), 'leader');
    assert.deepEqual(await r.json(), { path: '/api/login?x=1', method: 'POST', body: '{"u":1}' });
    assert.equal(seen[0]?.[VIA_HEADER], 'b');
    assert.equal(seen[0]?.authorization, 'Bearer t');

    const ws = new WebSocket(`ws://127.0.0.1:${entryPort}/ws?token=abc`, { headers: { 'x-machine-token': 'mt' } });
    const msgs: string[] = [];
    ws.on('message', (m) => msgs.push(String(m)));
    await once(ws, 'open');
    ws.send('ping-1');
    const end = Date.now() + 3000;
    while (msgs.length < 2 && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(JSON.parse(msgs[0] as string), { hello: '/ws?token=abc', via: 'b', token: 'mt' });
    assert.equal(msgs[1], 'echo:ping-1');
    ws.close();

    const bad = await fetch(`http://127.0.0.1:${deadPort}/api/x`);
    assert.equal(bad.status, 502);
    assert.equal((await bad.json()).code, 'relay_switching');
  } finally {
    wss.close();
    for (const s of [leader, entry, dead]) { s.closeAllConnections(); s.close(); }
  }
});

// ── 可接任的开发机（docs/multi-relay.md 第 8 节） ───────────────────────────

test('成员名单：固定节点在前、成员按加入先后；和固定节点同名的不要；坏条目跳过', () => {
  const dir = tmpDir('hare-members-');
  assert.equal(memberId('laptop a/1'), 'm-laptop-a-1');
  writeMembers(dir, [
    { id: 'm-late', machineId: 'late', url: 'http://100.64.0.9:7383/', joinedAt: 20 },
    { id: 'm-early', machineId: 'early', url: 'http://100.64.0.8:7383/', joinedAt: 10 },
  ]);
  assert.equal(fs.statSync(path.join(dir, 'cluster-members.json')).mode & 0o777, 0o600);
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'cluster-members.json'), 'utf8'));
  raw.members.push({ id: 'm-bad', machineId: 'other', url: 'http://x/', joinedAt: 1 });
  fs.writeFileSync(path.join(dir, 'cluster-members.json'), JSON.stringify(raw));
  assert.deepEqual(readMembers(dir).map((m) => m.id), ['m-late', 'm-early']);
  const fixed = cfgFor('a').nodes;
  assert.deepEqual(mergeNodes(fixed, readMembers(dir)).map((n) => n.id), [...fixed.map((n) => n.id), 'm-early', 'm-late']);
});

test('选主：不在节点表里的节点（被移出的开发机）只跟随，永远不接任；当着主就让位', () => {
  const cfg = parseClusterConfig({ self: 'm-gone', member: true, secret: SECRET, nodes: [{ id: 'a', url: 'http://127.0.0.1:1' }, { id: 'b', url: 'http://127.0.0.1:2' }] });
  const now = 100_000;
  assert.deepEqual(decide(cfg, me({ role: 'follower', leader: 'a', leaderSeenAt: 0 }), new Map(), now), { action: 'wait' });
  assert.deepEqual(decide(cfg, me(), new Map([peer('b', 'leader', now)]), now), { action: 'follow', leader: 'b' });
  assert.deepEqual(decide(cfg, me({ role: 'leader', leader: 'm-gone' }), new Map([peer('a', 'leader', now)]), now), { action: 'demote', leader: 'a' });
  assert.throws(() => parseClusterConfig({ self: 'a', member: true, secret: SECRET, nodes: cfg.nodes }), /不能和 nodes 里的固定节点同名/);
});

test('加入流程（主上的 ClusterJoin）：只给标了的机器发配置；没标却在跑的、取消标记的都让它退出并移出名单', () => {
  const dir = tmpDir('hare-join-');
  const cluster = new Cluster({ cfg: cfgFor('a'), dataDir: dir, jwtSecret: () => 'j'.repeat(40), onPromote: async () => {}, onDemote: () => {}, log: () => {} });
  const standby = new Set<string>();
  const sent: Array<[string, Record<string, unknown>]> = [];
  const join = new ClusterJoin({
    cluster, send: (id, msg) => sent.push([id, msg]), isStandby: (id) => standby.has(id), canRunNode: () => true, log: () => {},
  });
  const types = (id: string) => sent.filter(([to]) => to === id).map(([, m]) => m.type);
  let nodesChanged = 0;
  cluster.onNodesChanged(() => { nodesChanged++; });

  // 没标：上线不自检，自己说能跑也不给配置
  join.onMachineRegistered('x');
  join.handle('x', { type: 'relay_node_status', state: 'ready', url: 'http://100.64.0.5:7383' });
  assert.deepEqual(types('x'), []);
  assert.deepEqual(cluster.members(), []);

  // 标了：自检 → 能跑 → 进名单（节点表里排在固定节点后面）→ 配置里有密钥和名单
  standby.add('c');
  join.setStandby('c', true);
  join.handle('c', { type: 'relay_node_status', state: 'ready', url: 'http://100.64.0.6:7383' });
  assert.deepEqual(types('c'), ['relay_node_prepare', 'relay_node_join']);
  const config = sent.find(([, m]) => m.type === 'relay_node_join')![1].config as { secret: string; self: string; members: unknown[] };
  assert.equal(config.secret, SECRET);
  assert.equal(config.self, 'm-c');
  assert.equal(config.members.length, 1);
  assert.deepEqual(cluster.cfg.nodes.map((n) => n.id).slice(-1), ['m-c']);
  assert.equal(join.status('c')?.state, 'joining');
  assert.equal(nodesChanged, 1, '节点表变了要通知（主据此给开发机重发地址表）');
  // 名单里的成员签名各台都认
  const memberCfg = parseClusterConfig({ self: 'm-c', member: true, secret: SECRET, nodes: cfgFor('a').nodes });
  assert.equal(verifyRequest(cluster.cfg, signRequest(memberCfg, 'GET', '/api/cluster/manifest'), 'GET', '/api/cluster/manifest'), 'm-c');

  // 自检没过：记下原因，不进名单
  standby.add('d');
  join.setStandby('d', true);
  join.handle('d', { type: 'relay_node_status', state: 'unavailable', error: '缺 relay 依赖 express' });
  assert.equal(join.status('d')?.error, '缺 relay 依赖 express');
  assert.deepEqual(cluster.members().map((m) => m.machineId), ['c']);

  // 没标的机器上还跑着节点（取消标记时它不在线）：让它退出
  join.handle('x', { type: 'relay_node_status', state: 'running', url: 'http://100.64.0.5:7383' });
  assert.deepEqual(types('x'), ['relay_node_leave']);

  // 取消标记：移出名单、让它退出；它退干净后报 left
  standby.delete('c');
  join.setStandby('c', false);
  assert.deepEqual(cluster.members(), []);
  assert.equal(types('c').at(-1), 'relay_node_leave');
  join.handle('c', { type: 'relay_node_status', state: 'left' });
  assert.equal(join.status('c')?.state, 'left');
  assert.ok(!cluster.cfg.nodes.some((n) => n.id === 'm-c'), '节点表里也没有了');
  assert.equal(verifyRequest(cluster.cfg, signRequest(memberCfg, 'GET', '/api/cluster/manifest'), 'GET', '/api/cluster/manifest'), null, '移出后不再认它的签名');
  assert.equal(nodesChanged, 2);
});

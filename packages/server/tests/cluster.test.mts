// packages/server/tests/cluster.test.mts
// 多入口 relay（docs/multi-relay.md）的各个部件：配置校验、节点签名、选主规则、数据文件同步、HTTP / WebSocket 转发。
// 转发用真 HTTP 服务和真 WebSocket（ws 库）在本机端口上跑，不替换任何网络层。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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
  // 节点 id 里带点（完整主机名）
  const nodes = [{ id: 'a', url: 'http://127.0.0.1:3001' }, { id: 'm-laptop-a.local', url: 'http://127.0.0.1:3002' }];
  const dotted = signRequest(cfgFor('m-laptop-a.local', { nodes }), 'GET', '/api/cluster/status', now);
  assert.equal(verifyRequest(cfgFor('a', { nodes }), dotted, 'GET', '/api/cluster/status', now), 'm-laptop-a.local');
  assert.equal(verifyRequest(cfgFor('a', { nodes }), dotted.replace('.local', '.other'), 'GET', '/api/cluster/status', now), null);
});

test('对端不给状态（401）：每次变化记一行，不是每轮都记', async () => {
  let status = 401;
  const peer = http.createServer((_req, res) => { res.writeHead(status).end(JSON.stringify({ id: 'a', role: 'candidate', leader: null, term: 0, hasData: false })); });
  const dir = tmpDir('hare-refused-');
  const logs: string[] = [];
  const nodes = [{ id: 'a', url: `http://127.0.0.1:${await listen(peer)}` }, { id: 'b', url: 'http://127.0.0.1:3002' }];
  const b = new Cluster({
    cfg: parseClusterConfig({ self: 'b', secret: SECRET, nodes }), dataDir: dir, jwtSecret: () => 'j'.repeat(40),
    onPromote: async () => {}, onDemote: () => {}, log: (line) => logs.push(line),
  });
  try {
    for (const next of [401, 401, 200, 200, 403]) { status = next; await b.tick(); }
    assert.deepEqual(logs, ['a 不给状态：HTTP 401', 'a 又给状态了', 'a 不给状态：HTTP 403']);
  } finally {
    peer.closeAllConnections(); peer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('节点地址是 IPv6：连得上（方括号只在网址里，连接时要的是裸地址）', async (t) => {
  if (!Object.values(os.networkInterfaces()).flat().some((a) => a?.address === '::1')) { t.skip('这台机器没有 IPv6'); return; }
  const peer = http.createServer((_req, res) => { res.end(JSON.stringify({ id: 'a', role: 'leader', leader: 'a', term: 1, hasData: true })); });
  peer.listen(0, '::1');
  await once(peer, 'listening');
  const dir = tmpDir('hare-v6-');
  const nodes = [{ id: 'a', url: `http://[::1]:${(peer.address() as AddressInfo).port}` }, { id: 'b', url: 'http://127.0.0.1:3002' }];
  const b = new Cluster({
    cfg: parseClusterConfig({ self: 'b', secret: SECRET, nodes }), dataDir: dir, jwtSecret: () => 'j'.repeat(40),
    onPromote: async () => {}, onDemote: () => {}, log: () => {},
  });
  try {
    await b.tick();
    assert.equal(b.leader, 'a');
  } finally {
    peer.closeAllConnections(); peer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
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
    fs.writeFileSync(path.join(leaderDir, 'migrations.jsonl'), '{"op":"new"}\n');
    fs.writeFileSync(path.join(leaderDir, 'package.json'), '{}');   // 数据目录就是代码目录时的代码文件：不同步
    fs.writeFileSync(path.join(followerDir, 'project-folders.json'), 'stale\n');
    fs.writeFileSync(path.join(followerDir, 'cluster.json'), '{"self":"b"}');
    const leader = new LeaderFiles(leaderDir, () => 'leader-jwt');
    const follower = new FollowerFiles(followerDir);
    const fetchFile = async (name: string) => {
      const f = leader.read(name);
      if (!f) throw new Error(`没有 ${name}`);
      return f;
    };
    const changed = await follower.apply(leader.manifest(3), fetchFile);
    assert.deepEqual(changed.sort(), ['jwt-secret', 'migrations.jsonl', 'project-folders.json', 'users.db']);
    assert.deepEqual([...fs.readFileSync(path.join(followerDir, 'users.db'))], [1, 2, 3, 0, 255]);
    assert.equal(fs.readFileSync(path.join(followerDir, 'jwt-secret'), 'utf8'), 'leader-jwt');
    assert.equal(fs.statSync(path.join(followerDir, 'users.db')).mode & 0o777, 0o600);
    assert.ok(!fs.existsSync(path.join(followerDir, 'project-folders.json')));
    assert.ok(!fs.existsSync(path.join(followerDir, 'package.json')));
    assert.equal(fs.readFileSync(path.join(followerDir, 'cluster.json'), 'utf8'), '{"self":"b"}');
    // 没变就什么都不取
    assert.deepEqual(await follower.apply(leader.manifest(3), async () => { throw new Error('不该取'); }), []);
    // 主改了一个文件：只取这一个
    fs.appendFileSync(path.join(leaderDir, 'migrations.jsonl'), '{"op":"upd"}\n');
    assert.deepEqual(await follower.apply(leader.manifest(3), fetchFile), ['migrations.jsonl']);
    assert.equal(leader.read('../users.db'), null);
    assert.equal(leader.read('package.json'), null);
    // 让位前的备份：只有数据文件
    const backup = backupDataFiles(followerDir);
    assert.ok(backup);
    assert.deepEqual(fs.readdirSync(backup).sort(), ['migrations.jsonl', 'users.db']);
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

// ── 两个进程内的真 Cluster，各挂一个真 HTTP 服务（签名、清单、取文件都走真请求），手动 tick ─────────

interface Pair {
  a: Cluster; b: Cluster; dirs: { a: string; b: string };
  /** a（主）收到的每个请求的路径（含 query） */
  seen: string[];
  /** a 回每个请求时实际写到 socket 上的字节数（HTTP 头 + 内容） */
  sent: Array<{ url: string; bytes: number }>;
  /** a 扮成旧版主：status / 清单里不带哈希（old = true），取文件时不认增量参数（oldFile = true） */
  legacy: { old: boolean; oldFile: boolean };
  manifestRequests: () => number;
  close: () => Promise<void>;
}

async function clusterPair(): Promise<Pair> {
  const dirs = { a: tmpDir('hare-pair-a-'), b: tmpDir('hare-pair-b-') };
  fs.writeFileSync(path.join(dirs.a, 'users.db'), crypto.randomBytes(64 * 1024));
  fs.writeFileSync(path.join(dirs.a, 'migrations.jsonl'), '{"op":"new","id":1}\n');
  const seen: string[] = [];
  const sent: Array<{ url: string; bytes: number }> = [];
  const legacy = { old: false, oldFile: false };
  const nodes: Array<{ id: string; url: string }> = [];
  const make = (self: 'a' | 'b') => new Cluster({
    cfg: parseClusterConfig({ self, secret: SECRET, nodes, startupMs: 1, failoverMs: 60_000 }),
    dataDir: dirs[self], jwtSecret: () => 'j'.repeat(40), onPromote: async () => {}, onDemote: () => {}, log: () => {},
  });
  let a: Cluster | null = null;
  let b: Cluster | null = null;
  const serverA = http.createServer((req, res) => {
    seen.push(req.url || '');
    const start = req.socket.bytesWritten;
    const requested = req.url || '';
    res.on('finish', () => sent.push({ url: requested, bytes: req.socket.bytesWritten - start }));
    const url = new URL(req.url || '/', 'http://local');
    if (legacy.old && (url.pathname === '/api/cluster/status' || url.pathname === '/api/cluster/manifest')) {
      // 旧版主的回复里没有这两个字段
      const end = res.end.bind(res) as (body: string) => void;
      (res as unknown as { end: (body: string) => void }).end = (body: string) => {
        const j = JSON.parse(body);
        delete j.manifestHash;
        delete j.hash;
        end(JSON.stringify(j));
      };
    }
    if (legacy.oldFile && url.pathname === '/api/cluster/file' && url.searchParams.has('from')) {
      // 旧版主不认 from / prefix：按只带 name 的请求处理（签名覆盖 query，按改过的路径重签）
      req.url = `/api/cluster/file?name=${encodeURIComponent(url.searchParams.get('name') || '')}`;
      req.headers['x-hare-cluster'] = signRequest(b!.cfg, 'GET', req.url);
    }
    a!.handleRequest(req, res);
  });
  const serverB = http.createServer((req, res) => { b!.handleRequest(req, res); });
  nodes.push({ id: 'a', url: `http://127.0.0.1:${await listen(serverA)}` }, { id: 'b', url: `http://127.0.0.1:${await listen(serverB)}` });
  a = make('a');
  b = make('b');
  await new Promise((r) => setTimeout(r, 5));   // 过了 startupMs
  await a.tick();
  assert.equal(a.role, 'leader');
  await b.tick();
  assert.equal(b.role, 'follower');
  return {
    a, b, dirs, seen, sent, legacy,
    manifestRequests: () => seen.filter((u) => u.startsWith('/api/cluster/manifest')).length,
    close: async () => {
      for (const s of [serverA, serverB]) { s.closeAllConnections(); s.close(); }
      fs.rmSync(dirs.a, { recursive: true, force: true });
      fs.rmSync(dirs.b, { recursive: true, force: true });
    },
  };
}

const fileSha = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const same = (p: Pair, name: string) => fs.existsSync(path.join(p.dirs.b, name)) && fileSha(path.join(p.dirs.a, name)) === fileSha(path.join(p.dirs.b, name));

test('清单哈希：主的文件没变时跟随者连续多轮不取清单；本地文件丢了照样补回；主一改下一轮就对齐', async () => {
  const p = await clusterPair();
  try {
    assert.ok(same(p, 'users.db') && same(p, 'migrations.jsonl'), '第一轮同步到了');
    assert.equal(p.manifestRequests(), 1);
    const statusBefore = p.seen.filter((u) => u.startsWith('/api/cluster/status')).length;
    for (let i = 0; i < 10; i++) await p.b.tick();
    assert.equal(p.manifestRequests(), 1, '主没变：10 轮都没取清单');
    assert.equal(p.seen.filter((u) => u.startsWith('/api/cluster/status')).length, statusBefore + 10, '状态照常每轮问');
    assert.ok(p.b.lastSyncAt > 0);

    // 跟随者本地的文件被删：拿上次的清单在本地核对，补回来，仍不取清单
    fs.rmSync(path.join(p.dirs.b, 'users.db'));
    await p.b.tick();
    assert.ok(same(p, 'users.db'));
    assert.equal(p.manifestRequests(), 1);

    // 主追加一行、改写 users.db（大小不变）：各一轮就对齐
    fs.appendFileSync(path.join(p.dirs.a, 'migrations.jsonl'), '{"op":"upd","id":1}\n');
    await p.b.tick();
    assert.ok(same(p, 'migrations.jsonl'));
    assert.equal(p.manifestRequests(), 2);
    fs.writeFileSync(path.join(p.dirs.a, 'users.db'), crypto.randomBytes(64 * 1024));
    await p.b.tick();
    assert.ok(same(p, 'users.db'));
    assert.equal(p.manifestRequests(), 3);
  } finally {
    await p.close();
  }
});

test('清单哈希：新跟随者配旧主（status 不带 manifestHash）每轮照旧取清单，照样同步', async () => {
  const p = await clusterPair();
  try {
    p.legacy.old = true;
    const before = p.manifestRequests();
    for (let i = 0; i < 3; i++) await p.b.tick();
    assert.equal(p.manifestRequests(), before + 3);
    fs.appendFileSync(path.join(p.dirs.a, 'migrations.jsonl'), '{"op":"upd","id":2}\n');
    await p.b.tick();
    assert.ok(same(p, 'migrations.jsonl'));
    // 主升级回新版：下一轮取一次带哈希的清单，之后又不取了
    p.legacy.old = false;
    await p.b.tick();
    const settled = p.manifestRequests();
    for (let i = 0; i < 3; i++) await p.b.tick();
    assert.equal(p.manifestRequests(), settled);
  } finally {
    await p.close();
  }
});

test('压缩缓存：同一份内容几台跟随者取只压一次；文件变了重新压', () => {
  const dir = tmpDir('hare-gzip-');
  try {
    fs.writeFileSync(path.join(dir, 'users.db'), crypto.randomBytes(32 * 1024));
    const leader = new LeaderFiles(dir, () => 'leader-jwt');
    const first = leader.read('users.db')!;
    assert.equal(leader.read('users.db')!.body, first.body, '同一个 Buffer：没有再压一次');
    fs.writeFileSync(path.join(dir, 'users.db'), crypto.randomBytes(32 * 1024));
    const next = leader.read('users.db')!;
    assert.notEqual(next.body, first.body);
    assert.equal(next.sha256, fileSha(path.join(dir, 'users.db')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** 一行记录（随机内容，压缩不了多少），约 300 字节 */
const logLine = (i: number) => `${JSON.stringify({ op: 'upd', id: i, note: crypto.randomBytes(128).toString('hex') })}\n`;

/** 跑一轮，返回这一轮取 name 的请求（路径、主写回去的字节数） */
async function syncRound(p: Pair, name: string): Promise<{ url: string; bytes: number }> {
  const before = p.sent.length;
  await p.b.tick();
  const got = p.sent.slice(before).filter((s) => s.url.startsWith(`/api/cluster/file?name=${name}`));
  assert.equal(got.length, 1, `这一轮取了一次 ${name}`);
  return got[0]!;
}

test('只追加的日志：主追加一行，跟随者只取新增的那行；压实 / 截短 / 前面被改写时退回整份；旧主不认参数时整份替换', async () => {
  const p = await clusterPair();
  const logFile = path.join(p.dirs.a, 'migrations.jsonl');
  const log = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => logLine(from + i)).join('');
  try {
    // ~300KB 的日志：本地比主短，但前面整个不一样 → 带了参数，前缀对不上，回整份
    fs.writeFileSync(logFile, log(0, 1000));
    const full = await syncRound(p, 'migrations.jsonl');
    assert.ok(same(p, 'migrations.jsonl'));
    assert.match(full.url, /from=\d+&prefix=[0-9a-f]{64}/);

    // 追加一行：只回这一行
    const line = logLine(5000);
    fs.appendFileSync(logFile, line);
    const inc = await syncRound(p, 'migrations.jsonl');
    assert.ok(same(p, 'migrations.jsonl'));
    assert.match(inc.url, /from=\d+&prefix=[0-9a-f]{64}/);
    assert.ok(inc.bytes < Buffer.byteLength(line) + 400, `增量回了 ${inc.bytes} 字节（一行 ${Buffer.byteLength(line)} 字节）`);
    assert.ok(full.bytes > 50 * inc.bytes, `整份 ${full.bytes} 字节，增量 ${inc.bytes} 字节`);
    // 再追加几行：仍然只回新增的
    fs.appendFileSync(logFile, log(6000, 6003));
    const inc3 = await syncRound(p, 'migrations.jsonl');
    assert.ok(same(p, 'migrations.jsonl'));
    assert.ok(inc3.bytes < 3 * Buffer.byteLength(line) + 400);

    // 压实：主的日志变短（本地比主长）→ 不带参数，整份
    fs.writeFileSync(logFile, log(10, 12));
    const compacted = await syncRound(p, 'migrations.jsonl');
    assert.ok(same(p, 'migrations.jsonl'));
    assert.ok(!compacted.url.includes('from='));
    // 截掉末尾半行（append-log 重放时截残行）后再追加：长度可能比本地长，前缀对不上 → 整份
    fs.writeFileSync(logFile, log(10, 11) + log(20, 23));
    await syncRound(p, 'migrations.jsonl');
    assert.ok(same(p, 'migrations.jsonl'));

    // 旧版主：不认 from / prefix，回整份；跟随者整份替换
    p.legacy.oldFile = true;
    fs.appendFileSync(logFile, logLine(7000));
    const legacy = await syncRound(p, 'migrations.jsonl');
    assert.ok(same(p, 'migrations.jsonl'));
    assert.match(legacy.url, /from=/, '跟随者照样带了参数');
  } finally {
    await p.close();
  }
});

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
import { duplexPair } from 'node:stream';
import { connect, Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import WebSocket, { WebSocketServer } from 'ws';
import { parseClusterConfig, signRequest, verifyRequest } from '../cluster-config.mts';
import type { ClusterConfig } from '../cluster-config.mts';
import { decide, freshest } from '../cluster-election.mts';
import type { Contender, NodeStatus, PeerView, Role, SelfState } from '../cluster-election.mts';
import { append, compareHistory, exclusiveMs, losesWrites, MAX_REIGNS, solidTerm } from '../cluster-history.mts';
import type { History, Reign } from '../cluster-history.mts';
import { Election, parseState } from '../cluster-state.mts';
import type { ClusterState } from '../cluster-state.mts';
import { backupDataFiles, FollowerFiles, LeaderFiles, SYNCED_FILES } from '../cluster-sync.mts';
import { proxyHttp, proxyUpgrade, VIA_HEADER } from '../cluster-proxy.mts';
import { mergeNodes, memberId, readMembers, writeMembers } from '../cluster-members.mts';
import { Cluster } from '../cluster.mts';
import { StateStore } from '../cluster-store.mts';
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
    onPromote: async () => {}, onDemote: () => {}, onPromoteFailed: () => {}, log: (line) => logs.push(line),
  });
  try {
    for (const next of [401, 401, 200, 200, 403]) { status = next; await b.tick(); }
    assert.deepEqual(logs, ['a 不给状态：HTTP 401', 'a 又给状态了', 'a 不给状态：HTTP 403']);
  } finally {
    peer.closeAllConnections(); peer.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** 旧版节点报的状态（没有 history） */
const peer = (id: string, role: Role, seenAt: number, hasData = true, leader: string | null = role === 'leader' ? id : null): [string, PeerView] =>
  [id, { status: { id, role, leader, term: 1, hasData }, seenAt, askedAt: seenAt }];
/** 旧版的主，第 term 届 */
const led = (id: string, term: number, seenAt: number): [string, PeerView] => { const [, p] = peer(id, 'leader', seenAt); return [id, { ...p, status: { ...p.status, term } }]; };
/** 一份来历：'x:5 a:30 b:10?' = x 写了 5 秒，a 接着写了 30 秒，b 没人作证就当主又写了 10 秒。id 就是名字加上在第几段，届数是第几段 */
const past = (text: string): History => text.split(' ').filter(Boolean).map((part, i) => {
  const [, by, seconds, cold] = /^([a-z]+):(\d+)(\??)$/.exec(part) as unknown as [string, string, string, string];
  return { id: `${by}${i}`, by, term: i + 1, ms: Number(seconds) * 1000, ...(cold && { cold: true as const }) };
});
const newer = (id: string, role: Role, seenAt: number, history: History | null, over: Partial<NodeStatus> = {}): [string, PeerView] =>
  [id, { status: { id, role, leader: role === 'leader' ? id : null, term: history?.at(-1)?.term ?? 0, hasData: !!history, history, ...(role === 'leader' && { served: history?.at(-1)?.ms ?? 0 }), ...over }, seenAt, askedAt: seenAt }];
const me = (over: Partial<SelfState> = {}): SelfState => ({
  role: 'candidate', leader: null, bootAt: 0, leaderSeenAt: 0, history: past('x:0'), lost: false, failed: 0, healthyAt: 0,
  fresh: false, quick: false, kin: new Set(), servingSince: 0, cleared: new Set(), held: new Set(), leavingSince: null, ...over,
});

/** 三台：a、b、c；多写 12 秒（1.5 × failoverMs）以内不算分岔 */
const CFG = cfgFor('a');
test('来历：接着写的比原来的新；分了岔先看是哪一种，再看排名，除非一边写得比另一边的两倍还久（docs/multi-relay.md 第 3 节的表）', () => {
  const cmp = (x: string, y: string) => { const d = Math.sign(compareHistory(past(x), past(y), CFG)); assert.equal(Math.sign(compareHistory(past(y), past(x), CFG)), -d || 0, `${x} 和 ${y} 反过来比`); return d; };
  assert.equal(cmp('a:100', 'a:90'), 1);
  assert.equal(cmp('a:100', 'a:100'), 0);
  assert.equal(cmp('a:100 b:1', 'a:110'), 1, '换过主的新，原来的主多出没来得及同步的几秒不算');
  // 隔开：原来的主接着写，另一边接了班
  assert.equal(cmp('a:8500', 'a:100 c:8390'), 1);
  assert.equal(cmp('a:5000', 'a:100 c:8390'), 1, '中间停过一阵也一样');
  assert.equal(cmp('a:3000', 'a:100 c:8390'), -1, '早早停掉、写得不到另一边的一半：另一边留下');
  assert.equal(cmp('x:100 a:5 b:900', 'x:100 c:910'), 1, '原来的主没了，两边各自接任：差几秒不算，看排名');
  assert.equal(cmp('x:100 b:900', 'x:100 c:1790'), 1);
  assert.equal(cmp('x:100 b:900', 'x:100 c:1810'), -1);
  assert.equal(cmp('a:400 a:8000?', 'a:100 c:8390'), 1, '隔开之后原来的主这边单独重启过，写的照样整个算它的');
  assert.equal(cmp('a:100 b:10 b:8000?', 'a:100 c:8390'), 1, '正当接过任的那边也一样');
  // 拿着换主之前的旧数据自己当了主
  assert.equal(cmp('a:101 a:8000?', 'a:100 b:60 b:7000'), -1);
  assert.equal(cmp('a:101 a:8000?', 'a:100 b:4100'), -1);
  // 单独启动的，一半以上的节点都来跟了它：和原来的主一样，再比排名
  const joined = (text: string, ids: string[]) => { const h = past(text); return [...h.slice(0, -1), { ...h.at(-1)!, with: Object.fromEntries(ids.map((id) => [id, 0])) }]; };
  assert.ok(compareHistory(joined('a:101 a:8000?', ['b']), past('a:100 c:8390'), CFG) > 0);
  assert.ok(compareHistory(joined('a:101 a:8000?', ['m-gone']), past('a:100 c:8390'), CFG) < 0, '不在节点表里的不算');
  assert.ok(compareHistory(joined('x:100 a:5 b:8000', ['a']), past('x:130 c:8390'), CFG) > 0, '多出没同步到的那一段也一样');
  const late = past('a:101 a:8000?').map((r) => (r.cold ? { ...r, with: { b: 7_993_000 } } : r));
  assert.ok(compareHistory(late, past('a:100 c:8390'), CFG) < 0, '刚连通才转过来跟它的不算');
  // 四台里正好一半（主和一个跟随者）也算，少于两台不算
  const four: ClusterConfig = { ...CFG, nodes: [...CFG.nodes, { id: 'd', url: 'http://d.example' }] };
  assert.ok(compareHistory(past('x:100 b:900'), joined('x:100 c:910', ['d']), four) < 0);
  assert.ok(compareHistory(past('x:100 b:900'), joined('x:100 c:910', []), four) > 0);
  assert.equal(cmp('a:101 a:8000?', 'a:100 b:60'), 1, '另一边整个停着，只有它在服务');
  assert.equal(cmp('a:100 b:10 b:100?', 'a:100 a:120?'), 1, '正当接过任的，后来自己单独重启过也比拿着旧数据的新');
  // 对不上共同的任期：核对过的届数大的
  assert.equal(cmp('x:5 a:5 b:5', 'y:900 c:900'), 1);
  assert.equal(cmp('x:5 a:5? b:5?', 'y:900 c:900'), -1);
  assert.equal(cmp('', 'x:0'), -1);

  assert.ok(losesWrites(past('a:100 b:1'), past('a:900')) && losesWrites(past('a:100'), past('a:90')) && losesWrites(past('a:1'), past('b:900')));
  assert.ok(!losesWrites(past('a:100'), past('a:100 b:1')) && !losesWrites(past(''), past('a:1')));
  assert.equal(exclusiveMs(past('a:100 b:7'), past('a:90')), 17_000);
  assert.equal(solidTerm(past('a:1 b:1 c:1? d:1')), 2);

  // 旧版主写了多久各台量的不一样，不说明谁多写了；只有对没人作证接着写的才算数
  const seen = (seconds: number, tail: Reign[] = []): History => [{ id: 'b@2', by: 'b', term: 2, ms: seconds * 1000, old: true }, ...tail];
  const next = (cold: boolean): Reign[] => [{ id: 'd3', by: 'd', term: 3, ms: 5000, ...(cold && { cold: true as const }) }];
  // 选主时不看这段时长，备份要看：量到的多就是可能多写了；由别的节点接着写的，量到的不比它多也算（断开的那台可能量得更久）
  for (const measured of [60, 600, 1800]) for (const cold of [false, true]) assert.ok(losesWrites(seen(600), seen(measured, next(cold))), `旧版主写了 600 秒，断开的 d 量到 ${measured} 秒`);
  const itself = (seconds: number): History => seen(seconds, [{ id: 'b3', by: 'b', term: 3, ms: 5000 }]);
  assert.ok(losesWrites(seen(601), itself(600)) && !losesWrites(seen(600), itself(600)) && !losesWrites(seen(600), seen(600)), '旧版主自己升级之后接着写的，量到的不比它多就不用');
  assert.ok(compareHistory(seen(1800), seen(600, next(false)), CFG) < 0, '早早看着它、后来离线的，比不过晚来但正当接任的');
  assert.ok(compareHistory(seen(1800), seen(600, next(true)), CFG) > 0);
  // 从旧版主那一任岔开、两边都接着写了：旧版主（b）在岔开之后又写了多久没人知道，写得久的一边不能凭时长留下，不管量到的是多是少
  const after = (seconds: number, by: string, ms: number, over: Partial<Reign> = {}) => seen(seconds, [{ id: `${by}3`, by, term: 3, ms: ms * 1000, ...over }]);
  const wins = (x: History, y: History, why: string) => assert.ok(compareHistory(x, y, CFG) > 0 && compareHistory(y, x, CFG) < 0, why);
  for (const measured of [60, 9000]) {
    wins(after(600, 'b', 1), after(measured, 'a', 5000), 'b 升级之后接着写的，刚起来、还没有人跟满也一样，哪怕另一边排得更前');
    wins(after(600, 'c', 60, { with: { b: 0 } }), after(measured, 'a', 5000), 'b 没了、由别的节点接任的：有一半节点在的那边');
    wins(after(600, 'a', 5), after(measured, 'c', 5000), '都没有就看排名');
    wins(after(600, 'a', 5), after(measured, 'c', 5000, { cold: true }), '单独启动的排在正当接任的后面');
  }
  wins(after(600, 'b', 5000, { cold: true }), after(600, 'c', 60), 'b 升级时没人作证，但它自己写了多久是清楚的');
});

test('来历：掐到最近几十任之后，跟得上的照样对得上共同的任期，离开太久的按届数比', () => {
  let long: History = [];
  const at: History[] = [];
  for (let term = 1; term <= 100; term++) at.push(long = append(long, { id: `t${term}`, by: 'ab'[term % 2]!, term, ms: 1000 }));
  assert.equal(long.length, MAX_REIGNS);
  for (const behind of [1, 10, 31, 40, 99]) assert.ok(compareHistory(long, at[99 - behind]!, CFG) > 0, `落后 ${behind} 任`);
  // 落后很多、自己又单独当了很久主：还是比不过
  const cold: Reign = { id: 'cold', by: 'a', term: 2, ms: 1e9, cold: true };
  assert.ok(compareHistory(long, append(at[0]!, cold), CFG) > 0);
});

test('挑接任的：看到同样一批节点，每台得出同一个结论，不管数据岔成几份（两两比较会绕成圈）', () => {
  const list = (texts: string[]): Contender[] => texts.map((t, i) => ({ id: 'abc'[i]!, history: past(t), fresh: false }));
  const ring = list(['a:100', 'a:80 b:30', 'a:80 b:15 c:28']);
  const beats = (i: number, j: number) => compareHistory(ring[i]!.history, ring[j]!.history, CFG) > 0;
  assert.ok(beats(0, 1) && beats(1, 2) && beats(2, 0), '这三份两两比较是一个圈');
  let seed = 7;
  const random = (n: number) => { seed = (seed * 48271) % 2147483647; return seed % n; };
  const cfg = cfgFor('a');
  for (let i = 0; i < 3000; i++) {
    const contenders = i ? list(Array.from({ length: 3 }, () => ['a:80', 'b:40', 'c:30'].slice(0, 1 + random(3)).map((p) => p.replace(/\d+/, (n) => String(Number(n) + random(60))) + (random(4) ? '' : '?')).join(' '))) : ring;
    const winners = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]].map((order) => freshest(cfg, order.map((k) => contenders[k]!))!.id);
    assert.equal(new Set(winners).size, 1, JSON.stringify(contenders));
  }
});

test('选主：有主就跟（不抢主），启动先等，主失联满 failoverMs 后由排最前的有数据节点接任', () => {
  const now = 100_000;
  // 已经有主（排在后面的 c）：排第一的 a 启动后也只是跟随
  assert.deepEqual(decide(cfgFor('a'), me(), new Map([led('c', 2, now)]), now), { action: 'follow', leader: 'c' });
  // 旧版接班的届数一定比自己核对过的大；一样大的不是接着这份写的，自己又排得更前：不跟
  assert.deepEqual(decide(cfgFor('a'), me(), new Map([led('c', 1, now)]), now), { action: 'promote' });
  assert.deepEqual(decide(cfgFor('c'), me(), new Map([led('a', 1, now)]), now), { action: 'follow', leader: 'a' });
  // 刚启动、每台都答过话、没有主、自己排第一：过了 startupMs 接任
  const all = (at: number) => new Map([peer('b', 'candidate', at), peer('c', 'candidate', at)]);
  assert.deepEqual(decide(cfgFor('a'), me({ bootAt: now - 1000 }), all(now), now), { action: 'wait' });
  assert.deepEqual(decide(cfgFor('a'), me({ bootAt: now - 5000 }), all(now), now), { action: 'promote' });
  // 还有没答过话的（网络没起来，或主正在重启）：等满 isolatedMs（默认 19 秒）；自己就是主、只停了一下的不用
  for (const seen of [new Map(), new Map([peer('b', 'candidate', now)])]) {
    assert.deepEqual(decide(cfgFor('a'), me({ bootAt: now - 18_000 }), seen, now), { action: 'wait' });
    assert.deepEqual(decide(cfgFor('a'), me({ bootAt: now - 19_000 }), seen, now), { action: 'promote' });
    assert.deepEqual(decide(cfgFor('a'), me({ bootAt: now - 3000, quick: true }), seen, now), { action: 'promote' });
  }
  // 有跟随者还认自己是主（主重启回来）：不用等，排在前面的有数据也不让。跟随者自己没有数据、接任失败过的不算
  const restarted = me({ bootAt: now, history: past('b:9') });
  assert.deepEqual(decide(cfgFor('b'), restarted, new Map([peer('a', 'follower', now, true, 'b')]), now), { action: 'promote' });
  assert.deepEqual(decide(cfgFor('b'), restarted, new Map([newer('a', 'follower', now, null, { leader: 'b', failed: 2 })]), now), { action: 'wait' });
  // 排在前面的 a 活着且有数据：b 等它；a 没有数据（刚加入还没同步过）：b 接任
  const waited = me({ bootAt: now - 20_000 });
  assert.deepEqual(decide(cfgFor('b'), waited, new Map([peer('a', 'candidate', now)]), now), { action: 'wait' });
  assert.deepEqual(decide(cfgFor('b'), waited, new Map([peer('a', 'candidate', now, false)]), now), { action: 'promote' });
  // 自己没有数据：永远不接任
  assert.deepEqual(decide(cfgFor('c'), me({ history: null }), new Map(), now), { action: 'wait' });
  // 跟随中主失联：failoverMs 内先等它回来（重启一次 relay 不换主），过了才接任
  const following = me({ role: 'follower', leader: 'a', leaderSeenAt: now - 3000, fresh: true });
  const lost = new Map([peer('a', 'leader', now - 9000), peer('c', 'follower', now, true, 'a')]);
  assert.deepEqual(decide(cfgFor('b'), following, lost, now), { action: 'wait' });
  assert.deepEqual(decide(cfgFor('b'), { ...following, leaderSeenAt: now - 9000 }, lost, now), { action: 'promote' });
  // 跟随中主还在：stay
  assert.deepEqual(decide(cfgFor('b'), following, new Map([peer('a', 'leader', now)]), now), { action: 'stay' });
});

test('选主：数据新的先接任，一样新才看排名；看到拿着旧数据当主的不跟', () => {
  const now = 100_000;
  const waited = (history: string, over: Partial<SelfState> = {}) => me({ bootAt: now - 20_000, history: past(history), ...over });
  // 排第一的 a 数据旧：等数据新的 c 接任，c 不等 a
  assert.deepEqual(decide(cfgFor('a'), waited('x:10'), new Map([newer('c', 'candidate', now, past('x:50'))]), now), { action: 'wait' });
  assert.deepEqual(decide(cfgFor('c'), waited('x:50'), new Map([newer('a', 'candidate', now, past('x:10'))]), now), { action: 'promote' });
  // 一样新：数据是谁当主时写的谁先（主重启回来），再看谁一直跟到主失联，再看排名
  assert.deepEqual(decide(cfgFor('a'), waited('c:5'), new Map([newer('c', 'candidate', now, past('c:5'))]), now), { action: 'wait' });
  assert.deepEqual(decide(cfgFor('a'), waited('x:5'), new Map([newer('c', 'follower', now, past('x:5'), { leader: 'x', fresh: true })]), now), { action: 'wait' });
  assert.deepEqual(decide(cfgFor('b'), waited('x:5'), new Map([newer('a', 'candidate', now, past('x:5'))]), now), { action: 'wait' });
  // 旧版的只报届数：刚启动的看届数；一直跟到主失联的不看，它可能是自己试着接任加上去的
  const old = (id: string, term: number): [string, PeerView] => { const p = peer(id, 'candidate', now); return [id, { ...p[1], status: { ...p[1].status, term } }]; };
  assert.deepEqual(decide(cfgFor('a'), waited('x:5'), new Map([old('c', 2)]), now), { action: 'wait' });
  assert.deepEqual(decide(cfgFor('a'), waited('x:5', { role: 'follower', leader: 'x', fresh: true }), new Map([old('c', 7)]), now), { action: 'promote' });
  // a 拿着旧数据当了主：数据比它新的 c 不跟它，自己接任；只多几秒的照样跟
  const stale = new Map([newer('a', 'leader', now, past('x:10 a:60?'))]);
  assert.deepEqual(decide(cfgFor('c'), waited('x:10 b:50'), stale, now), { action: 'promote' });
  assert.deepEqual(decide(cfgFor('c'), waited('x:16'), stale, now), { action: 'follow', leader: 'a' });
});

test('选主：两台都在当主时，新版之间由排在前面的裁定，另一台等裁定；等不到就先预告再让位；有旧版在按排名', () => {
  const now = 50_000;
  const leading = (id: string, history: string, over: Partial<SelfState> = {}) => me({ role: 'leader', leader: id, history: past(history), ...over });
  const rival = (id: string, history: string, over: Partial<NodeStatus> = {}, askedAt = now) => {
    const [, view] = newer(id, 'leader', now, past(history), over);
    return new Map([[id, { ...view, askedAt }]]);
  };
  assert.deepEqual(decide(cfgFor('a'), leading('a', 'x:1 a:10'), rival('b', 'x:1 b:50'), now), { action: 'demote', leader: 'b', why: 'older' });
  assert.deepEqual(decide(cfgFor('a'), leading('a', 'x:1 a:50'), rival('b', 'x:1 b:10'), now), { action: 'stay', over: ['b'] });
  // 裁定过的、对方已经预告让位的，都不能再反悔：对方可能已经让了
  assert.deepEqual(decide(cfgFor('a'), leading('a', 'x:1 a:10', { held: new Set(['b']) }), rival('b', 'x:1 b:50'), now), { action: 'stay', over: ['b'] });
  assert.deepEqual(decide(cfgFor('a'), leading('a', 'x:1 a:10'), rival('b', 'x:1 b:50', { leaving: 'a' }), now), { action: 'stay', over: ['b'] });
  // 只凭刚问来的状态让位：问得太早的，对方可能已经改了主意
  assert.deepEqual(decide(cfgFor('a'), leading('a', 'x:1 a:10'), rival('b', 'x:1 b:50', {}, now - 8000), now), { action: 'stay', over: [] });
  assert.deepEqual(decide(cfgFor('a'), leading('a', 'x:1 a:10', { servingSince: now }), rival('b', 'x:1 b:50', {}, now - 1000), now), { action: 'stay', over: [] }, '开始服务之前问来的：对方可能已经让位退出了');
  // b 自己不判断，等 a 裁定
  assert.deepEqual(decide(cfgFor('b'), leading('b', 'x:1 b:10'), rival('a', 'x:1 a:50'), now), { action: 'stay' });
  assert.deepEqual(decide(cfgFor('b'), leading('b', 'x:1 b:10'), rival('a', 'x:1 a:50', { over: ['b'] }), now), { action: 'demote', leader: 'a', why: 'older' });
  assert.deepEqual(decide(cfgFor('b'), leading('b', 'x:1 b:10'), rival('a', 'x:1 a:50', { over: ['b'] }, now - 8000), now), { action: 'stay' });
  // a 一直不裁定（它连不上 b）：预告满 failoverMs 之后问来的状态里 a 还是主，才按排名让位
  assert.deepEqual(decide(cfgFor('b'), leading('b', 'x:1 b:90', { leavingSince: now - 9000 }), rival('a', 'x:1 a:5', {}, now - 1500), now), { action: 'stay' });
  assert.deepEqual(decide(cfgFor('b'), leading('b', 'x:1 b:90', { leavingSince: now - 9000 }), rival('a', 'x:1 a:5', {}, now - 1000), now), { action: 'demote', leader: 'a', why: 'rank' });
  assert.deepEqual(decide(cfgFor('b'), leading('b', 'x:1 b:90', { leavingSince: now - 1000 }), rival('a', 'x:1 a:5', { over: ['b'] }), now), { action: 'demote', leader: 'a', why: 'rank' }, 'a 是看到预告才裁定的，没比数据');
  // 对方是旧版：它只认排名，照它的规则来
  assert.deepEqual(decide(cfgFor('b'), leading('b', 'b:9'), new Map([peer('a', 'leader', now)]), now), { action: 'demote', leader: 'a', why: 'rank' });
  assert.deepEqual(decide(cfgFor('a'), leading('a', 'a:0'), new Map([peer('b', 'leader', now)]), now), { action: 'stay' });
  // 数据没和它核对过：旧版的主届数比自己核对过的大（可能接过班）就让，哪怕自己排得更前；已经让它看到过自己的不让
  assert.deepEqual(decide(cfgFor('a'), leading('a', 'x:9 a:9?'), new Map([led('b', 2, now)]), now), { action: 'demote', leader: 'b', why: 'stale' });
  assert.deepEqual(decide(cfgFor('a'), leading('a', 'x:9 a:9?', { cleared: new Set(['b']) }), new Map([led('b', 2, now)]), now), { action: 'stay' });
  assert.deepEqual(decide(cfgFor('a'), leading('a', 'x:9 a:9?'), new Map([led('b', 1, now)]), now), { action: 'stay' }, '一样大：不是接着这份写的');
  const same = [{ id: 'b@1', by: 'b', term: 1, ms: 9000, old: true as const }, ...past('x:9 a:9?').slice(1)];
  assert.deepEqual(decide(cfgFor('a'), me({ role: 'leader', leader: 'a', history: same }), new Map([led('b', 1, now)]), now), { action: 'demote', leader: 'b', why: 'stale' }, '就是它自己那一任，一直没停过');
  // 没核对过的主看到数据更新的就让；比过数据、已经让过位的不算，它也不去挑战在服务的主（没有主时照样参加比较）
  const beaten = (lost: boolean) => new Map([newer('b', 'candidate', now, past('x:9 b:50'), { lost })]);
  assert.deepEqual(decide(cfgFor('a'), leading('a', 'x:9 a:9?'), beaten(false), now), { action: 'demote', leader: 'b', why: 'stale' });
  assert.deepEqual(decide(cfgFor('a'), leading('a', 'x:9 a:9?'), beaten(true), now), { action: 'stay' });
  assert.deepEqual(decide(cfgFor('a'), leading('a', 'x:9 a:9?', { servingSince: now + 1 }), beaten(false), now), { action: 'stay' }, '开始服务之前问来的不算');
  // 数据更新的那台自己就在当主、没看到过这边是主：直接让；只是排得更前的不用让，照两台主的规则来
  assert.deepEqual(decide(cfgFor('b'), leading('b', 'x:9 b:9?'), rival('a', 'x:9 a:50'), now), { action: 'demote', leader: 'a', why: 'stale' });
  assert.deepEqual(decide(cfgFor('b'), leading('b', 'x:9 b:9?', { cleared: new Set(['a']) }), rival('a', 'x:9 a:50'), now), { action: 'stay' });
  assert.deepEqual(decide(cfgFor('b'), leading('b', 'x:9 b:9?'), rival('a', 'x:9 a:9?'), now), { action: 'stay' });
  // 跟着那台主的入口不算数：那台主可能正要让位
  const follows = newer('c', 'follower', now, past('x:9 a:50'), { leader: 'a' });
  assert.deepEqual(decide(cfgFor('b'), leading('b', 'x:9 b:9?', { cleared: new Set(['a']) }), new Map([...rival('a', 'x:9 a:50'), follows]), now), { action: 'stay' });
  // 只是排得更前：自己这边还有跟随者在等才不跟它，独自回来的跟
  const visible = rival('b', 'x:9 b:50');
  assert.deepEqual(decide(cfgFor('a'), me({ history: past('x:9 a:50'), bootAt: now - 20_000 }), visible, now), { action: 'follow', leader: 'b' });
  assert.deepEqual(decide(cfgFor('a'), me({ history: past('x:9 a:50'), bootAt: now - 20_000, quick: true }), visible, now), { action: 'follow', leader: 'b' });
  assert.deepEqual(decide(cfgFor('a'), me({ history: past('x:9 a:50'), bootAt: now }), new Map([...visible, newer('c', 'follower', now, past('x:9 a:50'), { leader: 'a' })]), now), { action: 'promote' });
  const back = (lost: boolean) => decide(cfgFor('b'), me({ history: past('x:9 b:50'), lost }), rival('a', 'x:9 a:9'), now).action;
  assert.deepEqual([back(false), back(true)], ['promote', 'follow']);
  const behind = (lost: boolean) => decide(cfgFor('a'), me({ history: past('x:9 y:9 a:9'), lost }), new Map([peer('b', 'leader', now)]), now).action;
  assert.deepEqual([behind(false), behind(true)], ['promote', 'follow'], '旧版的主也一样');
  assert.deepEqual(decide(cfgFor('b'), me({ history: past('x:9 b:50'), lost: true }), new Map([newer('a', 'candidate', now, past('x:9'))]), now), { action: 'promote' });
  // 旧版的 b 跟着没核对过、先不说自己是主的 c：届数是从 c 那里来的，直接和 c 比；c 看不到时才看 b 的届数
  const follower = [...new Map([peer('b', 'follower', now, true, 'c')])].map(([id, p]): [string, PeerView] => [id, { ...p, status: { ...p.status, term: 7 } }]);
  assert.deepEqual(decide(cfgFor('a'), leading('a', 'x:9 a:50?'), new Map([...follower, newer('c', 'candidate', now, past('x:9 c:5?'))]), now), { action: 'stay' });
  assert.deepEqual(decide(cfgFor('a'), leading('a', 'x:9 a:50?'), new Map(follower), now), { action: 'demote', leader: 'b', why: 'stale' });
  // 几台主都看得到时，刚启动的跟会留下的那台
  assert.deepEqual(decide(cfgFor('c'), me(), new Map([peer('b', 'leader', now), peer('a', 'leader', now)]), now), { action: 'follow', leader: 'a' });
  assert.deepEqual(decide(cfgFor('c'), me(), new Map([...rival('a', 'x:1 a:10'), ...rival('b', 'x:1 b:50')]), now), { action: 'follow', leader: 'b' });
});

const stamp = () => ({ wall: 0, up: 0 });

test('只停了一下的主认得出自己：两种时钟都对得上才算；机器重启过、时钟倒退、停得久、数据没核对过的都不算', () => {
  const led = { reign: 'a1', wall: 1_000_000, up: 500_000, ms: 12_000 };
  const base = { term: 3, history: past('x:1 a:9'), strikes: 0, yielded: false, lost: false, saved: false, led };
  const after = (now: { wall: number; up: number }, state: Partial<typeof base> = {}) => {
    const e = new Election({ cfg: cfgFor('a'), state: { ...base, ...state }, hasData: () => true, save: () => true, stamp: () => now, now: 0 });
    const did = [2999, 3000].map((t) => e.step(t).action).join(' ');
    written = e.state.history.at(-1)!.ms;
    return did;
  };
  let written = 0;
  assert.equal(after({ wall: 1_013_900, up: 513_900 }), 'wait promote');
  assert.equal(written, 12_000, '停之前写到哪，按最后一次记时钟时的算');
  assert.equal(after({ wall: 1_014_000, up: 513_900 }), 'wait wait', '停了 14 秒以上：别的节点可能已经接任');
  assert.equal(after({ wall: 1_005_000, up: 5000 }), 'wait wait', '机器重启过（开机时系统时间还没对准）');
  assert.equal(after({ wall: 900_000, up: 505_000 }), 'wait wait');
  assert.equal(after({ wall: 1_005_000, up: 505_000 }, { history: past('x:1 b:9') }), 'wait wait');
  assert.equal(after({ wall: 1_005_000, up: 505_000 }, { history: past('x:1 a:9?') }), 'wait wait');
  assert.equal(after({ wall: 1_005_000, up: 505_000 }, { yielded: true }), 'wait wait');
  assert.equal(after({ wall: 1_005_000, up: 505_000 }, { lost: true }), 'wait wait');
});

test('主崩溃重启：接着自己那一任，每次最多少记最后一秒；停着的时间不算在写', () => {
  const clock = { wall: 1_000_000, up: 500_000 };
  let disk = { term: 3, history: past('x:1 a:0'), strikes: 0, yielded: false, lost: false, saved: false, led: { ...clock, reign: 'a1', ms: 0 } } as ClusterState;
  for (let crash = 0; crash < 20; crash++) {
    const e = new Election({ cfg: cfgFor('a'), state: parseState(JSON.parse(JSON.stringify(disk)), 'a'), hasData: () => true, save: (s) => { disk = s; return true; }, stamp: () => ({ ...clock }), now: 0 });
    const pass = (ms: number) => { clock.wall += ms; clock.up += ms; };
    e.step(0);
    pass(3000);
    assert.equal(e.step(3000).action, 'promote');
    assert.ok(e.promoting(3000));
    e.serving(3000);
    for (let t = 4000; t <= 10_000; t += 1000) { pass(1000); e.beat(); e.step(t); }
    pass(11_000);
  }
  assert.equal(disk.history.length, 2);
  assert.equal(disk.led!.ms, 20 * 6000);
});

test('让位之后：退出之前不再拿自己的数据去比；重新起来后，比过数据的照实说，按排名让的、覆盖到一半的按最旧的算', () => {
  let disk = { term: 2, history: past('x:1 b:9'), strikes: 0, yielded: false, lost: false, saved: false } as ClusterState;
  const start = () => new Election({ cfg: cfgFor('b'), state: parseState(JSON.parse(JSON.stringify(disk)), 'b'), hasData: () => true, save: (s) => { disk = s; return true; }, stamp, now: 0 });
  const original = disk;
  const claims = (why: 'older' | 'rank', a: PeerView) => {
    disk = original;
    const e = start();
    e.observe(newer('c', 'follower', 0, past('x:1 b:9'), { leader: 'b' })[1].status, true, 0, 0);
    assert.equal(e.step(0).action, 'promote');
    assert.ok(e.promoting(0));
    e.serving(0);
    e.observe(a.status, true, 0, 0);
    e.demoted('a', why);
    assert.deepEqual(e.wire('a').history, [], '正要退出');
    e.backedUp();
    return start().wire('a').history!.map((r) => r.by).join(' ');
  };
  const [, a] = newer('a', 'leader', 0, past('x:1 a:50'));
  assert.equal(claims('older', a), 'x b');
  assert.ok(start().wire('a').lost);
  const again = start();
  again.overwriting();
  assert.deepEqual(start().wire('a').history, [], '覆盖到一半');
  assert.equal(claims('older', a), 'x b');
  const lead = start();
  lead.observe(newer('c', 'follower', 0, past('x:1 b:9'), { leader: 'b' })[1].status, true, 0, 0);
  assert.equal(lead.step(0).action, 'promote');
  assert.ok(lead.promoting(0));
  lead.serving(0);
  assert.ok(!lead.wire('a').lost && !start().wire('a').lost, '自己又当了主');
  assert.equal(claims('rank', a), '');
  assert.equal(claims('older', peer('a', 'leader', 0)[1]), '', '旧版的主不报来历，没法比');
});

test('刚开始服务的主不凭接任之前问来的状态裁定：那台主可能已经让位、退出了', () => {
  const a = new Election({ cfg: cfgFor('a'), state: { ...parseState({ term: 2 }, 'a'), history: past('x:10 a:50') }, hasData: () => true, save: () => true, stamp, now: 0 });
  const see = (at: number) => {
    a.observe(newer('b', 'candidate', at, null)[1].status, true, at, at);
    a.observe(newer('c', 'leader', at, past('x:10 c:20?'))[1].status, true, at, at);
  };
  see(3000);
  assert.equal(a.step(3000).action, 'promote');
  assert.ok(a.promoting(3000));
  a.serving(4000);
  assert.deepEqual(a.step(4000), { action: 'stay', over: [] });
  see(5000);
  assert.deepEqual(a.step(5000), { action: 'stay', over: ['c'] });
});

test('进程被挂起过（笔记本睡眠）：醒来的主先不说自己是主，看到旧版的新主就让位；醒来的跟随者重新等一遍，不马上接任', () => {
  const election = (self: string) => new Election({ cfg: cfgFor(self), state: parseState({ term: 4 }, self), hasData: () => true, save: () => true, stamp, now: 0 });
  const status = (id: string, over: Partial<NodeStatus> = {}): NodeStatus => ({ id, role: 'follower', leader: 'a', term: 4, hasData: true, ...over });
  const lead = () => {
    const a = election('a');
    a.observe(status('b'), true, 0, 0);
    a.observe(status('c'), true, 0, 0);
    assert.equal(a.step(0).action, 'promote', '跟随者还认它：重启回来接着当');
    assert.ok(a.promoting(0));
    a.serving(1000);
    assert.equal(a.wire('b').role, 'leader');
    return a;
  };
  const a = lead();
  a.resumed(3_600_000, 3_599_000);
  assert.equal(a.wire('b').role, 'candidate');
  a.observe(status('b', { role: 'leader', leader: 'b', term: 6 }), true, 3_600_100, 3_600_000);
  assert.deepEqual(a.step(3_600_100), { action: 'demote', leader: 'b', why: 'stale' });
  assert.ok(a.state.history.at(-1)!.ms < 60_000, '睡着的时间不算在当主');
  // 醒来后先不服务，也不认停下之前问的；问完一轮，跟随者还认它、没有另外的主就接着自己那一任
  const woken = (peers: NodeStatus[]) => {
    const e = lead();
    const before = e.state.history;
    e.resumed(3_600_000, 3_599_000);
    assert.ok(!e.ready);
    e.observe(status('c', { role: 'leader', leader: 'c', term: 9 }), true, 3_600_050, 1000);
    for (const p of peers) e.observe(p, true, 3_600_100, 3_600_000);
    const d = e.step(3_600_100);
    return { did: d.action, same: e.state.history.length === before.length, lone: e.lone, ready: e.ready };
  };
  assert.deepEqual(woken([status('b')]), { did: 'stay', same: true, lone: false, ready: true });
  assert.deepEqual(woken([]), { did: 'stay', same: false, lone: true, ready: true }, '一台都问不到');
  assert.deepEqual(woken([status('b', { leader: null, role: 'candidate' })]), { did: 'stay', same: false, lone: true, ready: true });
  assert.equal(woken([status('b'), status('c', { role: 'leader', leader: 'c', term: 6 })]).did, 'demote');
  assert.deepEqual(woken([status('b'), status('c', { leader: null, role: 'candidate', promoting: true })]), { did: 'stay', same: true, lone: false, ready: false }, '等它见分晓，先不服务');
  // 单独启动的主：每台都问过了，但有一台正在接任，这份就还不算最新的
  const lone = new Election({ cfg: cfgFor('a'), state: parseState(null, 'a'), hasData: () => true, save: () => true, stamp, now: 0 });
  assert.equal(lone.step(19_000).action, 'promote');
  assert.ok(lone.promoting(19_000));
  lone.serving(20_000);
  const seen = (now: number, over: Partial<NodeStatus>) => {
    for (const p of [status('b'), status('c', over)]) lone.observe({ ...p, leader: null, role: 'candidate', term: 0, hasData: false }, true, now, now);
    assert.equal(lone.step(now).action, 'stay');
    return lone.lone;
  };
  assert.ok(seen(30_000, { promoting: true }));
  assert.ok(!seen(31_000, {}));
  // 只停了十秒：没有节点来得及接任，不用重新核对
  const brief = lead();
  brief.resumed(11_000, 10_000);
  assert.equal(brief.wire('b').role, 'leader');

  const b = election('b');
  b.observe(status('a', { role: 'leader' }), true, 0, 0);
  assert.equal(b.step(0).action, 'follow');
  b.resumed(3_600_000, 3_600_000);
  assert.equal(b.step(3_600_000).action, 'wait');
  assert.equal(b.step(3_618_000).action, 'wait');
  assert.equal(b.step(3_619_000).action, 'promote');
});

test('状态文件：旧版写的新版读得了，新版写的旧版读得了，坏的当没有', () => {
  const flags = { strikes: 0, yielded: false, lost: false, saved: false };
  // 旧版写的只有 term：先当自己是那一任的主，没核对过
  assert.deepEqual(parseState({ term: 7 }, 'a'), { term: 7, history: [{ id: 'a@7', by: 'a', term: 7, ms: 0, old: true, cold: true }], ...flags });
  // 没有文件：原来的单机 relay，数据是自己的
  for (const raw of [null, 'x', { term: -1 }]) assert.deepEqual(parseState(raw, 'a'), { term: 0, history: [{ id: 'a@0', by: 'a', term: 0, ms: 0, old: true }], ...flags });
  const state = { term: 8, history: past('x:1 b:9 a:5?').map((r) => ({ ...r, with: { b: 3000 } })), strikes: 2, yielded: true, lost: true, saved: true, led: { reign: 'a2', wall: 5, up: 6, ms: 7 } };
  assert.deepEqual(parseState(JSON.parse(JSON.stringify(state)), 'a'), state);
  assert.deepEqual(parseState({ term: 8, history: [{ id: 'x' }] }, 'a').history, parseState({ term: 8 }, 'a').history);
  // 旧版读法（main 的 #loadTerm）：只取 term，要求是非负整数
  const t = JSON.parse(JSON.stringify(state)).term;
  assert.ok(Number.isSafeInteger(t) && t === 8);
  // 旧版试着接任过届数就会加一，不能证明数据新：升上来之后排在核对过的后面；都没核对过时才看届数
  const upgraded = (term: number, self: string) => parseState({ term }, self).history;
  assert.ok(compareHistory(upgraded(10, 'a'), past('b:1'), CFG) < 0);
  assert.ok(compareHistory(upgraded(10, 'a'), upgraded(9, 'b'), CFG) > 0);
});

test('状态文件落盘：没变不重写，每秒的时钟单独一个文件；读不了、不见了用上一份并记下来，旧版写的只有届数的照它的算', () => {
  const dir = tmpDir('hare-state-');
  const file = (name: string) => path.join(dir, name);
  const logs: string[] = [];
  const store = () => new StateStore(dir, (line) => logs.push(line));
  const clock = { reign: 'a2', wall: 5, up: 6, ms: 7 };
  const state = (seconds: number): ClusterState => ({ term: 8, history: past(`x:1 b:9 a:${seconds}`), strikes: 0, yielded: false, lost: false, saved: false, led: clock });
  try {
    assert.equal(store().load('a').term, 0);
    assert.deepEqual(logs, [], '第一次以集群方式启动');
    const s = store();
    assert.ok(s.save(state(5)) && s.save(state(13)));
    const { ino } = fs.statSync(file('cluster-state.json'));
    assert.ok(s.save({ ...state(13), led: { ...clock, wall: 1005 } }));
    assert.equal(fs.statSync(file('cluster-state.json')).ino, ino, '只有时钟变了');
    assert.deepEqual(store().load('a'), { ...state(13), led: { ...clock, wall: 1005 } });
    assert.deepEqual(fs.readdirSync(dir).sort(), ['cluster-clock.json', 'cluster-state.json', 'cluster-state.last.json']);

    const good = fs.readFileSync(file('cluster-state.json'), 'utf8');
    for (const damaged of ['', good.slice(0, good.length / 2), '\0'.repeat(200), 'null', null]) {
      if (damaged === null) fs.rmSync(file('cluster-state.json')); else fs.writeFileSync(file('cluster-state.json'), damaged);
      logs.length = 0;
      const again = store();
      assert.deepEqual(again.load('a').history, state(5).history);
      assert.match(logs.join(), /cluster-state\.json (读不了|不见了).*用上一份/);
      again.save(state(13));
      assert.deepEqual(JSON.parse(fs.readFileSync(file('cluster-state.last.json'), 'utf8')).history, state(5).history, '坏的那份不当上一份留着');
    }
    fs.writeFileSync(file('cluster-state.json'), '{"term":9}');
    assert.deepEqual(store().load('a').history, parseState({ term: 9 }, 'a').history, '回退过旧版：不拿回退之前的来历');
    fs.writeFileSync(file('cluster-clock.json'), '{"reign":"a2","wall"');
    assert.equal(store().load('a').led, undefined);
    for (const name of ['cluster-state.json', 'cluster-state.last.json']) fs.writeFileSync(file(name), 'x');
    logs.length = 0;
    assert.equal(store().load('a').term, 0);
    assert.match(logs.join(), /也没有能用的上一份/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('记时钟的文件比状态文件旧、说的是另一任：不拿它的时长', () => {
  const start = (led: ClusterState['led']) => new Election({ cfg: cfgFor('a'), state: { ...parseState({ term: 3 }, 'a'), history: past('x:1 a:9'), led }, hasData: () => true, save: () => true, stamp, now: 0 }).state.history.at(-1)!.ms;
  assert.equal(start({ reign: 'a1', wall: 0, up: 0, ms: 12_000 }), 12_000);
  assert.equal(start({ reign: 'a1', wall: 0, up: 0, ms: 5000 }), 9000);
  assert.equal(start({ reign: 'a0', wall: 0, up: 0, ms: 90_000 }), 9000);
});

test('从旧版升上来：同步过一次主就换成主那边的来历，不再惦记自己当过第几届；主没变化时不重写状态文件；没同步过的由别的节点的来历作证', () => {
  const saves: string[] = [];
  const a = new Election({ cfg: cfgFor('a'), state: parseState({ term: 1 }, 'a'), hasData: () => true, save: (s) => { saves.push(JSON.stringify(s)); return true; }, stamp, now: 0 });
  // 旧版的主 b：每轮的状态都一样
  const b: NodeStatus = { id: 'b', role: 'leader', leader: 'b', term: 2, hasData: true };
  for (let t = 0; t < 7000; t += 1000) { a.observe(b, true, t, t); a.step(t); a.synced(b, 2, t); }
  assert.equal(saves.length, 1, '一次同步写一次');
  assert.deepEqual(JSON.parse(saves[0]!).history, [{ id: 'b@2', by: 'b', term: 2, ms: 0, old: true }]);
  // a 接任之后，来了一台只见过 a 当第 1 届的：a 的来历不动
  a.step(16_000);
  assert.equal(a.step(24_000).action, 'promote');
  assert.ok(a.promoting(24_000));
  a.serving(24_000);
  const mine = a.state.history.map((x) => x.id);
  a.observe({ id: 'c', role: 'candidate', leader: null, term: 1, hasData: true, history: [{ id: 'a@1', by: 'a', term: 1, ms: 0, old: true }] }, true, 25_000, 25_000);
  assert.equal(a.step(25_000).action, 'stay');
  assert.deepEqual(a.state.history.map((x) => x.id), mine);

  // 主升级后第一次启动：跟随者的来历里有它那一任，接上更早的
  const lead = new Election({ cfg: cfgFor('a'), state: parseState({ term: 5 }, 'a'), hasData: () => true, save: () => true, stamp, now: 0 });
  const known: History = [...past('x:9'), { id: 'a@5', by: 'a', term: 5, ms: 40_000, old: true }];
  lead.observe({ id: 'b', role: 'follower', leader: 'a', term: 5, hasData: true, history: known, fresh: true }, true, 0, 0);
  assert.equal(lead.step(0).action, 'promote');
  assert.deepEqual(lead.state.history, known);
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
  assert.deepEqual(decide(cfg, me({ role: 'leader', leader: 'm-gone' }), new Map([peer('a', 'leader', now)]), now), { action: 'demote', leader: 'a', why: 'rank' });
  assert.throws(() => parseClusterConfig({ self: 'a', member: true, secret: SECRET, nodes: cfg.nodes }), /不能和 nodes 里的固定节点同名/);
});

test('加入流程（主上的 ClusterJoin）：只给标了的机器发配置；没标却在跑的、取消标记的都让它退出并移出名单', () => {
  const dir = tmpDir('hare-join-');
  const cluster = new Cluster({ cfg: cfgFor('a'), dataDir: dir, jwtSecret: () => 'j'.repeat(40), onPromote: async () => {}, onDemote: () => {}, onPromoteFailed: () => {}, log: () => {} });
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
  fs.writeFileSync(path.join(dirs.a, 'tasks.jsonl'), '{"op":"new","id":1}\n');
  const seen: string[] = [];
  const sent: Array<{ url: string; bytes: number }> = [];
  const legacy = { old: false, oldFile: false };
  const nodes: Array<{ id: string; url: string }> = [];
  const make = (self: 'a' | 'b') => new Cluster({
    cfg: parseClusterConfig({ self, secret: SECRET, nodes, startupMs: 1, failoverMs: 60_000, isolatedMs: 1 }),
    dataDir: dirs[self], jwtSecret: () => 'j'.repeat(40), onPromote: async () => {}, onDemote: () => {}, onPromoteFailed: () => {}, log: () => {},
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
    assert.ok(same(p, 'users.db') && same(p, 'tasks.jsonl'), '第一轮同步到了');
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
    fs.appendFileSync(path.join(p.dirs.a, 'tasks.jsonl'), '{"op":"upd","id":1}\n');
    await p.b.tick();
    assert.ok(same(p, 'tasks.jsonl'));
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
    fs.appendFileSync(path.join(p.dirs.a, 'tasks.jsonl'), '{"op":"upd","id":2}\n');
    await p.b.tick();
    assert.ok(same(p, 'tasks.jsonl'));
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

/** 一行任务记录（随机内容，压缩不了多少），约 300 字节 */
const taskLine = (i: number) => `${JSON.stringify({ op: 'upd', id: i, note: crypto.randomBytes(128).toString('hex') })}\n`;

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
  const tasks = path.join(p.dirs.a, 'tasks.jsonl');
  const log = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => taskLine(from + i)).join('');
  try {
    // ~300KB 的日志：本地比主短，但前面整个不一样 → 带了参数，前缀对不上，回整份
    fs.writeFileSync(tasks, log(0, 1000));
    const full = await syncRound(p, 'tasks.jsonl');
    assert.ok(same(p, 'tasks.jsonl'));
    assert.match(full.url, /from=\d+&prefix=[0-9a-f]{64}/);

    // 追加一行：只回这一行
    const line = taskLine(5000);
    fs.appendFileSync(tasks, line);
    const inc = await syncRound(p, 'tasks.jsonl');
    assert.ok(same(p, 'tasks.jsonl'));
    assert.match(inc.url, /from=\d+&prefix=[0-9a-f]{64}/);
    assert.ok(inc.bytes < Buffer.byteLength(line) + 400, `增量回了 ${inc.bytes} 字节（一行 ${Buffer.byteLength(line)} 字节）`);
    assert.ok(full.bytes > 50 * inc.bytes, `整份 ${full.bytes} 字节，增量 ${inc.bytes} 字节`);
    // 再追加几行：仍然只回新增的
    fs.appendFileSync(tasks, log(6000, 6003));
    const inc3 = await syncRound(p, 'tasks.jsonl');
    assert.ok(same(p, 'tasks.jsonl'));
    assert.ok(inc3.bytes < 3 * Buffer.byteLength(line) + 400);

    // 压实：主的日志变短（本地比主长）→ 不带参数，整份
    fs.writeFileSync(tasks, log(10, 12));
    const compacted = await syncRound(p, 'tasks.jsonl');
    assert.ok(same(p, 'tasks.jsonl'));
    assert.ok(!compacted.url.includes('from='));
    // 截掉末尾半行（append-log 重放时截残行）后再追加：长度可能比本地长，前缀对不上 → 整份
    fs.writeFileSync(tasks, log(10, 11) + log(20, 23));
    await syncRound(p, 'tasks.jsonl');
    assert.ok(same(p, 'tasks.jsonl'));

    // 旧版主：不认 from / prefix，回整份；跟随者整份替换
    p.legacy.oldFile = true;
    fs.appendFileSync(tasks, taskLine(7000));
    const legacy = await syncRound(p, 'tasks.jsonl');
    assert.ok(same(p, 'tasks.jsonl'));
    assert.match(legacy.url, /from=/, '跟随者照样带了参数');
  } finally {
    await p.close();
  }
});

// ── 几个真 Cluster 连成的小集群：真 HTTP、真数据目录，网络能掐断，进程能退出重启 ─────────────────────

const TIMING = { pollMs: 30, failoverMs: 400, startupMs: 60, isolatedMs: 700 };

class Net {
  readonly root = tmpDir('hare-net-');
  readonly servers: Record<string, http.Server> = {};
  readonly nodes: Array<{ id: string; url: string }> = [];
  readonly running: Record<string, Cluster | undefined> = {};
  readonly logs: Record<string, string[]> = {};
  /** 退出过的节点和原因 */
  readonly exits: Array<{ id: string; why: string }> = [];
  /** 连不上别人、别人也连不上的节点 */
  readonly cut = new Set<string>();
  /** 接任时抛错的节点 */
  readonly broken = new Set<string>();
  /** 扮成旧版的节点：状态由这里答，/api/build 回 serving ? 200 : 503 */
  readonly legacy: Record<string, { status: NodeStatus; serving: boolean }> = {};

  /** 谁都连不上它，它连得上别人 */
  readonly deaf = new Set<string>();
  /** 连着旧版节点的连接；hungUp 里的已经断了，再用就出错 */
  readonly sockets = new Set<Duplex>();
  readonly hungUp = new Set<Duplex>();

  static async of(...ids: string[]): Promise<Net> {
    const net = new Net();
    for (const id of ids) {
      net.logs[id] = [];
      fs.mkdirSync(net.dir(id));
      net.servers[id] = http.createServer((req, res) => {
        const from = String(req.headers['x-hare-cluster'] ?? '').split('.')[0]!;
        const old = net.legacy[id];
        if (net.cut.has(id) || net.cut.has(from) || net.deaf.has(id) || (!net.running[id] && !old)) return void req.socket.destroy();
        if (old) {
          if (net.hungUp.has(req.socket)) return void req.socket.destroy();
          net.sockets.add(req.socket);
          if (req.url === '/api/cluster/status') return void res.end(JSON.stringify(old.status));
          return void res.writeHead(old.serving ? 200 : 503).end('{}');
        }
        if (!net.running[id]!.handleRequest(req, res)) res.end(`served by ${id}`);
      });
      net.nodes.push({ id, url: `http://127.0.0.1:${await listen(net.servers[id]!)}` });
    }
    return net;
  }

  dir(id: string) { return path.join(this.root, id); }
  write(id: string, text: string) { fs.writeFileSync(path.join(this.dir(id), 'users.db'), text); }
  read(id: string) { return fs.readFileSync(path.join(this.dir(id), 'users.db'), 'utf8'); }
  state(id: string) { return JSON.parse(fs.readFileSync(path.join(this.dir(id), 'cluster-state.json'), 'utf8')); }
  backups(id: string): string[] {
    const dir = path.join(this.dir(id), 'cluster-backup');
    return fs.existsSync(dir) ? fs.readdirSync(dir).map((d) => fs.readFileSync(path.join(dir, d, 'users.db'), 'utf8')) : [];
  }

  start(id: string): Cluster {
    const exit = (why: string) => { this.running[id] = undefined; this.exits.push({ id, why }); };
    const c = new Cluster({
      cfg: parseClusterConfig({ self: id, secret: SECRET, nodes: this.nodes, ...TIMING }), dataDir: this.dir(id), jwtSecret: () => 'j'.repeat(40),
      onPromote: async () => { if (this.broken.has(id)) throw new Error('project-folders.json 的版本不认识'); },
      onDemote: (leader) => exit(`让位给 ${leader}`), onPromoteFailed: (error) => exit(error.message),
      log: (line) => this.logs[id]!.push(line),
    });
    this.running[id] = c;
    c.start();
    return c;
  }

  stop(id: string) { this.running[id]?.stop(); this.running[id] = undefined; }

  async until(what: string, ok: () => boolean, ms = 8000): Promise<void> {
    for (const end = Date.now() + ms; !ok(); await new Promise((r) => setTimeout(r, 10))) {
      assert.ok(Date.now() < end, `超时：${what}\n${JSON.stringify({ logs: this.logs, exits: this.exits }, null, 1)}`);
    }
  }

  /** 从 requester 的角度问 id 一次状态 */
  async ask(id: string, requester: string): Promise<NodeStatus> {
    const cfg = parseClusterConfig({ self: requester, secret: SECRET, nodes: this.nodes });
    const url = this.nodes.find((n) => n.id === id)!.url;
    return (await fetch(`${url}/api/cluster/status`, { headers: { 'x-hare-cluster': signRequest(cfg, 'GET', '/api/cluster/status') } })).json();
  }

  close() {
    for (const id of Object.keys(this.running)) this.stop(id);
    for (const s of Object.values(this.servers)) { s.closeAllConnections(); s.close(); }
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}

test('真 Cluster：旧主拿着换主之前的数据、隔着网络启动又当了主，连通后让位，新主的数据不丢', async () => {
  const net = await Net.of('a', 'b');
  try {
    net.write('a', 'before failover');
    net.start('a');
    net.start('b');
    await net.until('b 同步到数据', () => fs.existsSync(path.join(net.dir('b'), 'users.db')) && net.running.b?.lastSyncAt !== 0);
    net.stop('a');
    await net.until('b 接任', () => !!net.running.b!.serving);
    net.write('b', 'after failover');
    net.cut.add('a');
    net.start('a');
    await net.until('a 以为没有主，自己当了', () => !!net.running.a!.serving);
    assert.match(net.logs.a!.join('\n'), /数据还没和 b 核对过/);
    net.cut.delete('a');
    await net.until('a 让位', () => net.exits.length > 0);
    assert.deepEqual(net.exits, [{ id: 'a', why: '让位给 b' }]);
    assert.ok(net.running.b!.serving, 'b 一直是主');
    assert.equal(net.read('b'), 'after failover');
    assert.deepEqual(net.backups('a'), ['before failover']);
    net.start('a');
    await net.until('a 跟上 b 的数据', () => net.read('a') === 'after failover');
    assert.equal(net.backups('a').length, 1, '让位时备份过了，不再备份一次');
  } finally { net.close(); }
});

test('真 Cluster：接任时起不来的节点不再当主、不挡下一台，重启后也不抢，覆盖数据之前先备份；同步过之后又能接任', async () => {
  const net = await Net.of('a', 'b', 'c');
  try {
    net.write('a', 'v1');
    for (const id of ['a', 'b', 'c']) net.start(id);
    await net.until('都同步到', () => ['b', 'c'].every((id) => fs.existsSync(path.join(net.dir(id), 'users.db')) && net.running[id]?.lastSyncAt !== 0));
    await net.until('a 和每台核对过，跟随者抄到了', () => ['a', 'b', 'c'].every((id) => net.state(id).history.every((r: Reign) => !r.cold)));
    net.broken.add('b');
    net.stop('a');
    await net.until('b 接任失败后退出', () => net.exits.length > 0);
    assert.deepEqual(net.exits, [{ id: 'b', why: 'project-folders.json 的版本不认识' }]);
    assert.ok(net.state('b').strikes >= 2, '记在盘上');
    // 重新拉起：它排得比 c 前，但不接任，也不让 c 等
    net.write('b', 'v1 on b');
    net.start('b');
    const wire = await net.ask('b', 'c');
    assert.deepEqual({ role: wire.role, hasData: wire.hasData, history: wire.history }, { role: 'candidate', hasData: false, history: null });
    await net.until('c 接任', () => !!net.running.c!.serving);
    net.write('c', 'v2 on c');
    await net.until('b 跟上 c', () => net.read('b') === 'v2 on c');
    assert.deepEqual(net.backups('b'), ['v1 on b']);
    assert.equal(net.exits.length, 1, 'b 没有再试着接任');
    assert.equal(net.state('b').strikes, 0, '同步过另一台主，记号清掉');
    // 修好了，c 走了：b 又能接任
    net.broken.delete('b');
    net.stop('c');
    await net.until('b 接任', () => !!net.running.b!.serving);
    assert.equal((await net.ask('b', 'a')).role, 'leader');
  } finally { net.close(); }
});

test('真 Cluster：只有一台、一直起不来：隔一阵再试，不是退出一次就永远停着', async () => {
  const net = await Net.of('a', 'b');
  try {
    net.write('a', 'v1');
    net.broken.add('a');
    net.start('a');
    await net.until('第一次失败', () => net.exits.length === 1);
    const at = Date.now();
    net.start('a');
    await net.until('再试一次', () => net.exits.length === 2);
    assert.ok(Date.now() - at >= 3 * TIMING.isolatedMs, '隔了 3 × isolatedMs');
    assert.match(net.logs.a!.join('\n'), /上次接任没有成功/);
    net.broken.delete('a');
    net.start('a');
    await net.until('修好后自己恢复', () => !!net.running.a?.serving);
    assert.equal(net.read('a'), 'v1');
    assert.deepEqual(net.backups('a'), []);
  } finally { net.close(); }
});

test('真 Cluster：状态文件写不进去（磁盘满）时不接任、不退出，也不挡别人；能写了自己恢复', async () => {
  const net = await Net.of('a', 'b');
  try {
    net.write('a', 'v1');
    // 目录占着状态文件的位置：改名替换必定失败
    fs.mkdirSync(path.join(net.dir('a'), 'cluster-state.json', 'x'), { recursive: true });
    net.start('a');
    await net.until('记下写不了', () => net.logs.a!.some((l) => l.startsWith('写不了 cluster-state.json')));
    const wire = await net.ask('a', 'b');
    assert.deepEqual({ role: wire.role, hasData: wire.hasData }, { role: 'candidate', hasData: false });
    assert.deepEqual(net.exits, []);
    fs.rmSync(path.join(net.dir('a'), 'cluster-state.json'), { recursive: true });
    await net.until('a 当主', () => !!net.running.a!.serving);
  } finally { net.close(); }
});

test('真 Cluster：主的状态文件断电时坏了，它单独服务的数据照样比后回来的入口新', async () => {
  const net = await Net.of('a', 'b');
  try {
    net.write('a', 'v1');
    net.start('a');
    net.start('b');
    await net.until('b 同步过', () => fs.existsSync(path.join(net.dir('b'), 'users.db')) && net.running.b!.role === 'follower');
    await new Promise((r) => setTimeout(r, 3 * TIMING.failoverMs));
    net.stop('b');
    net.stop('a');
    fs.writeFileSync(path.join(net.dir('a'), 'cluster-state.json'), '');
    const a = net.start('a');
    await net.until('a 当主', () => a.serving);
    net.write('a', 'v2');
    await new Promise((r) => setTimeout(r, 3 * TIMING.failoverMs));
    net.start('b');
    await net.until('b 跟上 a', () => net.read('b') === 'v2');
    assert.equal(net.read('a'), 'v2');
    assert.deepEqual(net.exits, []);
    assert.match(net.logs.a!.join('\n'), /cluster-state\.json 读不了.*用上一份/);
  } finally { net.close(); }
});

test('真 Cluster：谁都连不上 b、b 连得上别人：冷启动的主一直没问到过它，b 自己比过数据、说一声，就跟上了', async () => {
  const net = await Net.of('a', 'b');
  try {
    net.write('a', 'v1');
    net.start('a');
    net.start('b');
    await net.until('b 同步到数据', () => net.running.b?.lastSyncAt !== 0);
    net.deaf.add('b');
    net.stop('a');
    net.stop('b');
    await new Promise((r) => setTimeout(r, 3 * TIMING.failoverMs));
    net.start('a');
    await net.until('a 单独当主', () => !!net.running.a!.serving);
    net.write('a', 'v2');
    assert.deepEqual([(await net.ask('a', 'b')).role, (await net.ask('a', 'b')).unchecked], ['candidate', true]);
    net.start('b');
    await net.until('b 跟上 a', () => net.read('b') === 'v2');
    await net.until('a 算核对过了', () => net.logs.a!.at(-1) === '数据和每台都核对过了');
    assert.equal((await net.ask('a', 'b')).role, 'leader');
    assert.deepEqual([net.exits, net.running.b!.leader], [[], 'a']);
  } finally { net.close(); }
});

test('真 Cluster 配旧版节点：单独当了主的节点先问清楚再让旧版看到自己是主；旧版报主却回 503 的不跟', async () => {
  const net = await Net.of('a', 'b');
  try {
    net.write('a', 'old data');
    net.cut.add('b');
    net.start('a');
    await net.until('a 单独当主', () => !!net.running.a!.serving);
    // 旧版的 b 是主：它一看到排在前面的 a 报 leader 就会让位。a 没问过它之前只报 candidate
    net.running.a!.stop();   // 停掉定时器，a 的角色不变，由下面手动走
    net.cut.delete('b');
    net.legacy.b = { status: { id: 'b', role: 'leader', leader: 'b', term: 9, hasData: true }, serving: true };
    assert.equal((await net.ask('a', 'b')).role, 'candidate');
    assert.equal((await fetch(net.nodes[0]!.url)).status, 200, '本机照常服务');
    await net.running.a!.tick();
    assert.deepEqual(net.exits, [{ id: 'a', why: '让位给 b' }]);
    assert.deepEqual(net.backups('a'), ['old data']);

    // b 报主、但对请求回 503（旧版接任失败后就停在这个样子）：a 不跟它，等过 isolatedMs 自己接任
    net.legacy.b.serving = false;
    net.start('a');
    await net.until('a 接任', () => !!net.running.a?.serving);
    assert.ok(!net.logs.a!.includes('跟随 b'));
  } finally { net.close(); }
});

test('真 Cluster：跟随之前的备份做不成时不覆盖本机数据，隔一阵才再试，不留半份、日志只记一次；能备份了自己恢复', async () => {
  const net = await Net.of('a', 'b');
  const tasks = path.join(net.dir('a'), 'tasks.jsonl');
  try {
    net.write('a', 'old leader');
    fs.writeFileSync(tasks, '{"op":"new"}\n');
    net.start('a');
    net.start('b');
    await net.until('b 同步到数据', () => fs.existsSync(path.join(net.dir('b'), 'users.db')) && net.running.b?.lastSyncAt !== 0);
    net.stop('a');
    await net.until('b 接任', () => !!net.running.b!.serving);
    net.write('b', 'new leader');
    fs.chmodSync(tasks, 0o000);   // 复制到一半失败：users.db 已经复制过去了
    net.start('a');
    await net.until('a 跟上 b', () => net.running.a!.role === 'follower');
    await new Promise((r) => setTimeout(r, 30 * TIMING.pollMs));
    const root = path.join(net.dir('a'), 'cluster-backup');
    assert.deepEqual(fs.readdirSync(root), [], '没有半份的备份');
    assert.equal(net.read('a'), 'old leader', '没备份成就不覆盖');
    assert.deepEqual(net.logs.a!.filter((l) => l.includes('备份')), ['出错（恢复前不再重复记）：备份本机数据失败（tasks.jsonl）：EACCES']);
    fs.chmodSync(tasks, 0o600);
    await net.until('a 同步到 b 的数据', () => net.read('a') === 'new leader');
    assert.deepEqual(net.backups('a'), ['old leader']);
  } finally { fs.existsSync(tasks) && fs.chmodSync(tasks, 0o600); net.close(); }
});

test('真 Cluster：主所在的进程卡住过了换主的时间，醒来第一次有人来问就不说自己是主，看到旧版的新主就让位', async () => {
  const net = await Net.of('a', 'b');
  try {
    net.write('a', 'before sleep');
    net.legacy.b = { status: { id: 'b', role: 'follower', leader: 'a', term: 0, hasData: true }, serving: true };
    net.start('a');
    await net.until('a 当主', () => !!net.running.a!.serving);
    assert.equal((await net.ask('a', 'b')).role, 'leader');
    // 真的把整个进程堵住：a 的定时器这段时间响不了。旧版的 b 在这期间接了任
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2 * TIMING.failoverMs + 200);
    net.legacy.b.status = { id: 'b', role: 'leader', leader: 'b', term: 9, hasData: true };
    const seen = net.running.a!.status('b').role;
    assert.equal(seen, 'leader', '还没有请求或定时器来过，a 自己不知道');
    assert.equal((await net.ask('a', 'b')).role, 'candidate');
    await net.until('a 让位', () => net.exits.length > 0);
    assert.deepEqual(net.exits, [{ id: 'a', why: '让位给 b' }]);
    assert.match(net.logs.a!.join('\n'), /睡眠、进程被挂起/);
    assert.deepEqual(net.backups('a'), ['before sleep']);
  } finally { net.close(); }
});

test('真 Cluster：卡住过的主醒来，第一个用户请求回 503、直接连着的 WebSocket 断开，问完一轮才接着服务；跟随者还认它就还是原来那一任，已经换了主就让位并写明新主', async () => {
  for (const taken of [false, true]) {
    const net = await Net.of('a', 'b', 'c');
    try {
      net.write('a', 'before pause');
      const a = net.start('a');
      const follower: NodeStatus = { id: 'b', role: 'follower', leader: 'a', term: 1, hasData: true, history: [] };
      for (const id of ['b', 'c']) net.legacy[id] = { status: { ...follower, id }, serving: true };
      await net.until('a 当主', () => a.serving);
      const before = net.state('a').history as Reign[];
      const [near] = duplexPair();
      assert.equal(a.handleUpgrade({ headers: {}, url: '/ws' } as http.IncomingMessage, near, Buffer.alloc(0)), false, '主自己处理');
      // 用户的请求在卡住期间就到了，醒来第一个处理的就是它
      const user = connect(Number(new URL(net.nodes[0]!.url).port), '127.0.0.1');
      const get = 'GET / HTTP/1.1\r\nhost: a\r\n\r\n';
      user.write(get);
      assert.match(String((await once(user, 'data'))[0]), /^HTTP\/1.1 200 /);
      user.write(get);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2 * TIMING.failoverMs + 100);
      // 停得久了，对方早把留着复用的连接关掉了
      for (const s of net.sockets) net.hungUp.add(s);
      if (taken) {
        const history = [...before, { id: 'c-next', by: 'c', term: 9, ms: 500 }];
        net.legacy.c = { status: { id: 'c', role: 'leader', leader: 'c', term: 9, hasData: true, history, served: 600 }, serving: true };
        net.legacy.b = { status: { ...follower, leader: 'c', history }, serving: true };
      }
      assert.ok(a.serving, '还没有请求或定时器来过，a 自己不知道');
      if (taken) {
        const [late, client] = duplexPair();
        assert.equal(a.handleUpgrade({ headers: {}, url: '/ws' } as http.IncomingMessage, late, Buffer.alloc(0)), true, '不自己处理');
        assert.match(String((await once(client, 'data'))[0]), /^HTTP\/1.1 503 /);
      } else {
        const req = Object.assign(new http.IncomingMessage(new Socket()), { url: '/', method: 'GET' });
        const res = new http.ServerResponse(req);
        assert.deepEqual([a.handleRequest(req, res), res.statusCode], [true, 503]);
      }
      assert.match(String((await once(user, 'data'))[0]), /^HTTP\/1.1 503 /);
      user.destroy();
      assert.ok(near.destroyed);
      const logs = () => net.logs.a!.join('\n');
      if (taken) {
        await net.until('a 让位', () => { assert.ok(!a.serving, '问完之前没有再服务过'); return net.exits.length > 0; });
        assert.deepEqual(net.exits, [{ id: 'a', why: '让位给 c' }]);
        assert.match(logs(), /c 那边可能接着往下写过：让位|c 也在当主，留下的是它：让位/);
      } else {
        await net.until('a 接着服务', () => a.serving);
        assert.equal((await fetch(net.nodes[0]!.url)).status, 200);
        assert.deepEqual((net.state('a').history as Reign[]).map((r) => r.id), before.map((r) => r.id));
        assert.doesNotMatch(logs(), /核对过$/m);
      }
    } finally { net.close(); }
  }
});

test('真 Cluster：卡住时正问着一轮，醒来不拿这一轮当问过，下一轮问完才接着原来那一任', async () => {
  const net = await Net.of('a', 'b');
  try {
    net.write('a', 'v1');
    const status: NodeStatus = { id: 'b', role: 'follower', leader: 'a', term: 1, hasData: true, history: [] };
    let block = false;
    net.legacy.b = { get status() {
      if (block) { block = false; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2 * TIMING.failoverMs + 100); }
      return status;
    }, serving: true };
    const a = net.start('a');
    await net.until('a 当主', () => a.serving);
    const before = (net.state('a').history as Reign[]).map((r) => r.id);
    block = true;
    await net.until('a 醒来', () => net.logs.a!.some((l) => l.includes('先不服务')));
    await net.until('a 接着服务', () => a.serving);
    assert.deepEqual((net.state('a').history as Reign[]).map((r) => r.id), before);
  } finally { net.close(); }
});

test('真 Cluster：决定让位之后、进程退出之前，来问状态的看到的已经不是主', async () => {
  const net = await Net.of('a', 'b');
  try {
    net.write('b', 'v1');
    net.legacy.a = { status: { id: 'a', role: 'candidate', leader: null, term: 0, hasData: false }, serving: true };
    const b = net.start('b');
    await net.until('b 当主', () => b.serving);
    net.legacy.a.status = { id: 'a', role: 'leader', leader: 'a', term: 5, hasData: true };
    await net.until('b 让位', () => net.exits.length > 0);
    // 退出要半秒（index.js 的 onDemote）：这期间 http 服务还在
    net.running.b = b;
    assert.equal((await net.ask('b', 'a')).role, 'candidate');
    net.running.b = undefined;
  } finally { net.close(); }
});

test('被移出名单的开发机：对外说自己没有数据，没有主时别的节点不等它', () => {
  const cfg = parseClusterConfig({ self: 'm-gone', member: true, secret: SECRET, nodes: cfgFor('a').nodes });
  const gone = new Election({ cfg, state: parseState({ term: 5, history: past('x:900') }, 'm-gone'), hasData: () => true, save: () => true, stamp, now: 0 });
  const wire = gone.wire('b');
  assert.deepEqual([wire.hasData, wire.history], [false, null]);
  assert.equal(gone.step(100_000).action, 'wait');
});

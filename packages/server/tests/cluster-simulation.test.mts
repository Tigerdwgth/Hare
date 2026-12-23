// packages/server/tests/cluster-simulation.test.mts
// 选主规则的确定性模拟（docs/multi-relay.md 第 3 节）：2–5 个节点，随机的崩溃、重启、网络隔开与恢复、慢启动、接任失败，
// 每个节点跑新规则（cluster-state.mts，和 cluster.mts 用的同一份代码）或旧规则（fixtures/old-cluster-election.mts）。
// 网络、磁盘、时间都在这里模拟；数据是真的写入历史（谁当主时写了多久），所以「旧数据盖掉新数据」是按内容查的，不是按印记查的。
// 种子固定，失败信息里带种子：SIM_SEED=<模式>:<种子> 单独重放那一次并打印过程；SIM_RUNS=20 把段数放大 20 倍。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseClusterConfig } from '../cluster-config.mts';
import type { ClusterConfig } from '../cluster-config.mts';
import type { NodeStatus, PeerView } from '../cluster-election.mts';
import type { ClusterState } from '../cluster-state.mts';
import { Election, parseState } from '../cluster-state.mts';
import { decide as oldDecide } from './fixtures/old-cluster-election.mts';
import type { Role as OldRole } from './fixtures/old-cluster-election.mts';

const POLL = 1000;
const FAILOVER = 8000;
const STARTUP = 3000;
const ISOLATED = 2 * FAILOVER + STARTUP;
/** 退出后多久重新拉起（systemd RestartSec=10）加上进程起来的时间 */
const RESPAWN = 11_500;
const STEP = 100;
/** 不再出事之后最多多久就得有主：刚启动的等 isolatedMs，加上接任前的一轮等待 */
const QUIET = ISOLATED + 2 * FAILOVER;
const REPLAY = process.env.SIM_SEED;
const RUNS = Number(process.env.SIM_RUNS ?? 1);

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 数据 = 一段段写入：第几次当主写的、写了多久。前面一样的部分是共同的历史。 */
type Data = ReadonlyArray<{ lead: number; ms: number }>;

/** a 有、b 没有的写入一共多久。 */
function exclusive(a: Data, b: Data): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i]!.lead === b[i]!.lead && a[i]!.ms === b[i]!.ms) i++;
  let ms = a.slice(i).reduce((sum, w) => sum + w.ms, 0);
  if (a[i] && b[i] && a[i]!.lead === b[i]!.lead) ms -= Math.min(a[i]!.ms, b[i]!.ms);
  return ms;
}

/** 磁盘：进程没了还在的东西。state 是 cluster-state.json 的原文，新旧版本都从这里读。 */
interface Disk { data: Data | null; state: string | null; backups: Data[] }

interface Runner {
  serving: boolean;
  /** 从主那里跟数据、或者没有主：跟的是谁 */
  following: string | null;
  status(requester: string, now: number): NodeStatus;
  observe(status: NodeStatus, serving: boolean, now: number): void;
  asked(now: number): void;
  /** 问完一轮之后的决定；返回要做的事 */
  apply(now: number): { action: 'promote' } | { action: 'demote'; leader: string } | null;
  promoted(ok: boolean, now: number): void;
  /** 跟 from 对齐了一轮 */
  sync(from: NodeStatus, data: Data, now: number): void;
}

/** 旧版 cluster.mts 的行为：一决定接任就报 leader；每次接任届数 +1；状态文件只有 term；接任失败后停在那里。 */
class OldRunner implements Runner {
  serving = false;
  #role: OldRole = 'candidate';
  #leader: string | null = null;
  #term: number;
  #seenAt: number;
  readonly #bootAt: number;
  readonly #peers = new Map<string, PeerView>();
  readonly #cfg: ClusterConfig;
  readonly #disk: Disk;

  constructor(cfg: ClusterConfig, disk: Disk, now: number) {
    this.#cfg = cfg;
    this.#disk = disk;
    const t = disk.state ? JSON.parse(disk.state).term : 0;
    this.#term = Number.isSafeInteger(t) && t >= 0 ? t : 0;
    this.#bootAt = this.#seenAt = now;
  }

  get following() { return this.#role === 'follower' ? this.#leader : null; }
  #save(term: number) { this.#term = term; this.#disk.state = JSON.stringify({ term }); }
  status(): NodeStatus {
    return { id: this.#cfg.self, role: this.#role, leader: this.#leader, term: this.#term, hasData: this.#role === 'leader' || !!this.#disk.data };
  }
  observe(status: NodeStatus, _serving: boolean, now: number) { this.#peers.set(status.id, { status, seenAt: now }); }
  asked() {}
  apply(now: number) {
    const self = { role: this.#role, leader: this.#leader, hasData: this.status().hasData, bootAt: this.#bootAt, leaderSeenAt: this.#seenAt };
    const d = oldDecide(this.#cfg, self, this.#peers, now);
    if (d.action === 'stay') this.#seenAt = now;
    if (d.action === 'follow') {
      this.#role = 'follower';
      this.#leader = d.leader;
      this.#seenAt = now;
      const seen = this.#peers.get(d.leader)?.status.term ?? 0;
      if (seen > this.#term) this.#save(seen);
    }
    if (d.action === 'promote') {
      this.#save(Math.max(this.#term, ...[...this.#peers.values()].map((p) => p.status.term)) + 1);
      this.#role = 'leader';
      this.#leader = this.#cfg.self;
      return { action: 'promote' as const };
    }
    if (d.action === 'demote') {
      if (this.#disk.data) this.#disk.backups.push(this.#disk.data);
      return { action: 'demote' as const, leader: d.leader };
    }
    return null;
  }
  promoted(ok: boolean) { this.serving = ok; }
  sync(from: NodeStatus, data: Data) {
    this.#disk.data = data;
    if (from.term > this.#term) this.#save(from.term);
  }
}

class NewRunner implements Runner {
  readonly #e: Election;
  readonly #disk: Disk;

  constructor(cfg: ClusterConfig, disk: Disk, now: number) {
    this.#disk = disk;
    this.#e = new Election({
      cfg, now, state: parseState(disk.state && JSON.parse(disk.state), cfg.self), hasData: () => !!disk.data,
      save: (s: ClusterState) => { disk.state = JSON.stringify(s); return true; },
    });
  }

  get serving() { return this.#e.role === 'leader' && this.#e.ready; }
  get following() { return this.#e.role === 'follower' ? this.#e.leader : null; }
  get lone() { return this.#e.lone; }
  get failed() { return this.#e.failed; }
  status(requester: string) { return this.#e.wire(requester); }
  observe(status: NodeStatus, serving: boolean, now: number) { this.#e.observe(status, serving, now); }
  asked(now: number) { this.#e.asked(now); }
  apply(now: number) {
    const d = this.#e.step(now);
    if (d.action === 'promote') { this.#e.promoting(now); return { action: 'promote' as const }; }
    if (d.action === 'demote') {
      this.#disk.backups.push(this.#disk.data!);
      this.#e.demoted(true);
      return { action: 'demote' as const, leader: d.leader };
    }
    return null;
  }
  promoted(ok: boolean, now: number) { if (ok) this.#e.serving(now); else this.#e.promoteFailed(now); }
  sync(from: NodeStatus, data: Data) {
    if (this.#e.needsBackup(from)) { this.#disk.backups.push(this.#disk.data!); this.#e.backedUp(); }
    this.#disk.data = data;
    this.#e.synced(from, from.term);
  }
}

interface Node {
  id: string;
  old: boolean;
  cfg: ClusterConfig;
  disk: Disk;
  run: Runner | null;
  /** 不在跑时：什么时候起来 */
  bootAt: number;
  nextTick: number;
  /** 问完一轮、还没用上的结果什么时候生效 */
  applyAt: number;
  readyAt: number;
  slowMs: number;
  /** 接任会失败（盘满 / 数据载不进来），直到同步过别人的数据或被修好 */
  broken: boolean;
  lead: number;
  /** 上一轮问到过一台有数据、没接任失败过的 */
  sawHealthy: boolean;
  /** 连续跟着一台不在服务的主多久了 */
  deadLeadSince: number;
}

interface Options { oldNodes: boolean[]; seed: number }

class Sim {
  readonly random: () => number;
  readonly nodes: Node[];
  now = 1_000_000;
  /** 节点 → 所在的网络块；同一块里互相连得上 */
  net: number[];
  leads = 0;
  failures = 0;
  /** 主异常退出的次数 */
  crashes = 0;
  /** 当过主的里面有旧版节点，或刚从旧版升上来、还没同步过就接任的（数据有多新无从知道） */
  unmarkedLed = false;
  /** 上一次有节点停、起、接任成败，或网络变了 */
  #lastEvent = 0;
  /** 出现过旧版节点：旧版不报印记，跟随者手里比主新的那点数据认不出来，备份只查接任失败过的 */
  hadOld: boolean;
  problems: string[] = [];
  demotions: Array<{ at: number; from: string; to: string }> = [];
  readonly log: string[] = [];

  constructor(o: Options) {
    this.random = rng(o.seed);
    this.hadOld = o.oldNodes.includes(true);
    const ids = o.oldNodes.map((_, i) => String.fromCharCode(97 + i));
    this.net = ids.map(() => 0);
    this.nodes = ids.map((id, i) => ({
      id, old: o.oldNodes[i]!, disk: { data: null, state: null, backups: [] }, run: null, bootAt: this.now, nextTick: 0, applyAt: 0, readyAt: 0,
      slowMs: 0, broken: false, sawHealthy: false, lead: 0, deadLeadSince: 0,
      cfg: parseClusterConfig({
        self: id, secret: 's'.repeat(40), pollMs: POLL, failoverMs: FAILOVER, startupMs: STARTUP,
        nodes: ids.map((n, k) => ({ id: n, url: `http://192.0.2.${k + 1}:3000` })),
      }),
    }));
  }

  /** 出了一件事。 */
  say(line: string) {
    this.#lastEvent = this.now;
    if (REPLAY) this.log.push(`${((this.now - 1_000_000) / 1000).toFixed(1)}s ${line}`); }
  bad(line: string) { this.problems.push(`${((this.now - 1_000_000) / 1000).toFixed(1)}s ${line}`); this.say(`!! ${line}`); }
  int(min: number, max: number) { return Math.floor(min + this.random() * (max - min)); }
  up(n: Node) { return n.run !== null; }
  linked(a: Node, b: Node) { return this.net[this.nodes.indexOf(a)] === this.net[this.nodes.indexOf(b)]; }
  serving(): Node[] { return this.nodes.filter((n) => n.run?.serving); }
  node(id: string): Node { return this.nodes.find((n) => n.id === id)!; }

  down(n: Node, bootIn: number, why: string) {
    if (n.run?.serving && why !== '让位') this.crashes++;
    this.say(`${n.id} 停（${why}），${(bootIn / 1000).toFixed(1)}s 后起来`);
    n.run = null;
    n.readyAt = n.applyAt = 0;
    n.bootAt = this.now + bootIn;
  }

  #boot(n: Node) {
    this.say(`${n.id} 启动${n.old ? '（旧版）' : ''} ${n.disk.state ?? ''}`);
    n.run = n.old ? new OldRunner(n.cfg, n.disk, this.now) : new NewRunner(n.cfg, n.disk, this.now);
    n.nextTick = this.now + this.int(0, POLL / STEP) * STEP;
    n.deadLeadSince = 0;
  }

  /** 问一轮：每台连得上的答这一刻的状态，过一小会儿才用上。 */
  #poll(n: Node) {
    const seen: Array<[NodeStatus, boolean]> = [];
    n.sawHealthy = false;
    for (const p of this.nodes) {
      if (p === n || !p.run || !this.linked(n, p)) continue;
      p.run.asked(this.now);
      n.sawHealthy ||= !!p.disk.data && !(p.run instanceof NewRunner && p.run.failed);
      seen.push([p.run.status(n.id, this.now), p.run.serving]);
    }
    for (const [status, serving] of seen) n.run!.observe(status, serving, this.now);
    n.applyAt = this.now + (this.random() < 0.05 ? this.int(5, 20) : this.int(0, 3)) * STEP;
  }

  #apply(n: Node) {
    n.applyAt = 0;
    const run = n.run!;
    const failed = run instanceof NewRunner && run.failed;
    const d = run.apply(this.now);
    if (d?.action === 'promote') {
      if (failed && n.sawHealthy) this.bad(`R3 ${n.id} 上次接任失败，能接任的节点就在旁边，还没同步过又去接任`);
      this.say(`${n.id} 接任`);
      n.readyAt = this.now + n.slowMs + this.int(5, 20) * STEP;
    } else if (d?.action === 'demote') {
      this.say(`${n.id} 让位给 ${d.leader}`);
      const back = this.demotions.find((x) => x.from === d.leader && x.to === n.id && this.now - x.at < FAILOVER);
      if (back) this.bad(`R4 ${n.id} 和 ${d.leader} 互相让位`);
      this.demotions.push({ at: this.now, from: n.id, to: d.leader });
      this.down(n, RESPAWN, '让位');
    } else if (run.following) this.#sync(n, run.following);
  }

  #sync(n: Node, leader: string) {
    const l = this.node(leader);
    if (!l.run || !this.linked(n, l)) return;
    const from = l.run.status(n.id, this.now);
    if (from.role !== 'leader') return;
    const before = n.disk.data;
    const after = l.disk.data!;
    const failed = n.run instanceof NewRunner && n.run.failed;
    n.run!.sync(from, after, this.now);
    n.broken = false;
    if (before) {
      const lost = exclusive(before, after);
      const holders = failed ? [n] : this.nodes;
      const kept = holders.some((h) => [...h.disk.backups, ...(h !== n && h.disk.data ? [h.disk.data] : [])].some((d) => exclusive(before, d) <= 3 * POLL));
      // 主失联前最后一两秒没同步到是写明的代价；更多的就必须还留在某台的数据或备份里，接任失败过的那台必须自己先备份
      if (!n.old && lost > 3 * POLL && !kept && (failed || !this.hadOld)) this.bad(`R3 ${n.id} 的 ${lost} ms 写入被 ${leader} 的数据盖掉，没有备份`);
    }
  }

  step() {
    this.now += STEP;
    for (const n of this.nodes) {
      if (!n.run) { if (this.now >= n.bootAt) this.#boot(n); continue; }
      if (n.run.serving) {
        const last = n.disk.data!.at(-1)!;
        n.disk.data = [...n.disk.data!.slice(0, -1), { lead: last.lead, ms: last.ms + STEP }];
      }
      if (n.readyAt) {
        if (this.now < n.readyAt) continue;
        n.readyAt = 0;
        const unmarked = n.old || JSON.parse(n.disk.state!).mark?.by === null;
        n.run.promoted(!n.broken, this.now);
        if (n.broken) {
          this.failures++;
          this.say(`${n.id} 接任失败`);
          if (!n.old) this.down(n, RESPAWN, '接任失败');
          continue;
        }
        n.lead = ++this.leads;
        this.unmarkedLed ||= unmarked;
        n.disk.data = [...n.disk.data!, { lead: n.lead, ms: 0 }];
        this.say(`${n.id} 开始服务`);
        continue;
      }
      if (n.applyAt) { if (this.now >= n.applyAt) this.#apply(n); }
      else if (this.now >= n.nextTick) { n.nextTick = this.now + POLL; this.#poll(n); }
    }
    this.#checkFollowing();
    this.#checkServing();
  }

  /** 一阵子没再出事之后，每一块网络里只要有能接任的节点就得有主在服务。 */
  #checkServing() {
    if (this.now - this.#lastEvent !== QUIET) return;
    for (const group of new Set(this.net)) {
      const nodes = this.nodes.filter((n, i) => n.run && this.net[i] === group);
      const able = nodes.filter((n) => n.disk.data && !(n.run instanceof NewRunner && n.run.failed));
      if (able.length && !nodes.some((n) => n.run!.serving)) this.bad(`R2 ${QUIET / 1000} 秒没再出事，[${nodes.map((n) => n.id)}] 里还没有主`);
    }
  }

  /** 新节点不会一直把一台不在服务的节点当主跟着：主那边看到的角色得是真的。 */
  #checkFollowing() {
    for (const n of this.nodes) {
      const l = n.run?.following ? this.node(n.run.following) : null;
      const dead = !n.old && l && l.run && this.linked(n, l) && !l.run.serving && l.run.status(n.id, this.now).role === 'leader';
      if (!dead) { n.deadLeadSince = 0; continue; }
      n.deadLeadSince ||= this.now;
      // 旧版一决定接任就报自己是主：新节点给它 isolatedMs 起好
      if (this.now - n.deadLeadSince === (l.old ? ISOLATED : 0) + 5 * POLL) this.bad(`R4 ${n.id} 一直跟着没在服务的 ${l.id}`);
    }
  }

  run(ms: number) { for (const end = this.now + ms; this.now < end;) this.step(); }
  heal() { this.net = this.nodes.map(() => 0); this.say('网络全通'); }
  split() {
    const groups = this.int(2, 4);
    this.net = this.nodes.map(() => this.int(0, groups));
    this.say(`网络隔开 ${this.net.join('')}`);
  }

  /** 全部连通、不再出事之后：限定时间内只剩一台在服务，其余都跟着它，之后不再变。返回留下的那台。 */
  settle(within: number): Node | null {
    const ok = () => {
      const s = this.serving();
      return s.length === 1 && this.nodes.every((n) => !n.readyAt && (n === s[0] || n.run?.following === s[0]!.id)) ? s[0]! : null;
    };
    // 连着 5 秒都是同一台才算数：正好在换主的那一刻，前后两台都可能看着像稳定的
    let leader = ok();
    let since = this.now;
    for (const end = this.now + within; this.now < end && !(leader && this.now - since >= 5 * POLL); this.step()) {
      const now = ok();
      if (now?.lead !== leader?.lead || now !== leader) { leader = now; since = this.now; }
    }
    if (!leader || ok() !== leader) { this.bad(`${within / 1000} 秒内没有稳定下来：在服务的有 [${this.serving().map((n) => n.id)}]，${this.nodes.map((n) => `${n.id}→${n.run?.following}`)}`); return null; }
    const lead = leader.lead;
    this.run(30_000);
    if (ok()?.lead !== lead) this.bad(`稳定之后主又变了：${leader.id} → ${this.serving().map((n) => n.id)}`);
    return leader;
  }
}

/** 起一个集群：first（默认 a）是原来的单机 relay（有数据），其余是空的；等它稳定。 */
function cluster(o: Options, first = 0): Sim {
  const sim = new Sim(o);
  sim.nodes[first]!.disk.data = [{ lead: 0, ms: 60_000 }];
  sim.settle(120_000);
  sim.run(sim.int(0, 60) * 1000);
  return sim;
}

/** 随机出一阵事：崩溃、长短不一的停机、网络隔开与恢复、慢启动、接任失败。 */
function chaos(sim: Sim, events: number, upgrades = false) {
  for (let i = 0; i < events; i++) {
    const n = sim.nodes[sim.int(0, sim.nodes.length)]!;
    const r = sim.random();
    if (upgrades && r < 0.15 && sim.up(n)) { n.old = !n.old; sim.hadOld = true; n.broken = false; sim.down(n, sim.int(2, 20) * 1000, n.old ? '回退到旧版' : '升级到新版'); }
    else if (r < 0.3 && sim.up(n)) sim.down(n, sim.random() < 0.5 ? RESPAWN : sim.int(1, 120) * 1000, '崩溃');
    else if (r < 0.4) for (const each of sim.nodes) { if (sim.up(each)) sim.down(each, RESPAWN + sim.int(0, 60) * STEP, '断电'); }
    else if (r < 0.65) sim.split();
    else if (r < 0.85) sim.heal();
    // 旧版接任失败后会一直报自己是主，谁也救不了，单独一条用例说明
    else if (r < 0.93 && !n.old) { n.broken = true; sim.say(`${n.id} 此后接任会失败`); }
    else { n.slowMs = sim.int(0, 12) * 1000; sim.say(`${n.id} 起得慢 ${n.slowMs}`); }
    sim.run(sim.int(1, 45) * 1000);
  }
}

/** 收尾：网络恢复、都起来、坏的修好，看最后留下谁；返回留下的那份数据比别人少了多少「净服务时长」。 */
function finish(sim: Sim, whose: (n: Node) => boolean = () => true): { behind: number; leader: Node | null; owner: string } {
  sim.heal();
  // 接任失败过的不接任，它的数据只能留在备份里（#sync 里查）
  const had = sim.nodes.filter((n) => whose(n) && !n.broken && !(!n.old && n.disk.state && JSON.parse(n.disk.state).strikes >= 2)).map((n) => ({ id: n.id, data: n.disk.data }));
  for (const n of sim.nodes) { n.broken = false; if (!n.run) n.bootAt = Math.min(n.bootAt, sim.now + RESPAWN); }
  const from = sim.now;
  const leader = sim.settle(180_000);
  if (!leader) return { behind: 0, leader, owner: '' };
  let worst = { behind: 0, owner: '' };
  for (const { id, data } of had) {
    if (!data) continue;
    const lost = exclusive(data, leader.disk.data!);
    const kept = exclusive(leader.disk.data!, data) - (sim.now - from);
    if (lost - Math.max(0, kept) > worst.behind) worst = { behind: lost - Math.max(0, kept), owner: id };
  }
  return { ...worst, leader };
}

type Mode = 'new' | 'mixed' | 'rolling' | 'old';

function* runs(mode: Mode, seeds: number): Generator<{ sim: Sim; seed: number }> {
  for (let seed = 1; seed <= (REPLAY ? 1e6 : seeds * RUNS); seed++) {
    if (REPLAY && REPLAY !== `${mode}:${seed}`) continue;
    const pick = rng(seed * 7919);
    const oldNodes = Array.from({ length: 2 + Math.floor(pick() * 4) }, () => mode === 'old' || (mode !== 'new' && pick() < 0.5));
    if (mode === 'mixed') oldNodes[0] = !oldNodes[1];
    yield { sim: cluster({ oldNodes, seed }), seed };
  }
}

function report(sim: Sim, mode: Mode, seed: number): string {
  return `${mode}:${seed}（${sim.nodes.map((n) => `${n.id}${n.old ? ' 旧' : ' 新'}`).join('，')}）\n${[...sim.problems, ...sim.log].join('\n')}`;
}

/**
 * 两份数据的服务时长差多少以内算不分高下：主每异常退出一次，最多少记一步（failoverMs）；
 * 另外，拿着新数据的节点发现主更旧到自己接任之间，那台主还在往下写（isolatedMs 加一步）。
 */
const close = (sim: Sim) => ISOLATED + FAILOVER + sim.crashes * FAILOVER;

test('全是新版：2000 段随机故障之后都只剩一台主；留下的数据服务得最久；被覆盖的都有备份', () => {
  const seen = { demoted: 0, failed: 0, backups: 0 };
  for (const { sim, seed } of runs('new', 2000)) {
    chaos(sim, 10);
    const { behind, owner, leader } = finish(sim);
    if (REPLAY) console.log(report(sim, 'new', seed));
    assert.deepEqual(sim.problems, [], report(sim, 'new', seed));
    assert.ok(behind <= close(sim), `R1 ${owner} 比留下的 ${leader?.id} 多服务了 ${behind} ms。${report(sim, 'new', seed)}`);
    seen.demoted += sim.demotions.length;
    seen.failed += sim.failures;
    seen.backups += sim.nodes.reduce((sum, n) => sum + n.disk.backups.length, 0);
  }
  if (!REPLAY) assert.ok(seen.demoted > 500 && seen.failed > 200 && seen.backups > 500, `这些情形都真的发生过：${JSON.stringify(seen)}`);
});

test('新旧混跑（版本固定、边跑边升级回退）：不会一起让位、不会长期两台主、没人一直跟着不在服务的主', (t) => {
  let marked = 0;
  let all = 0;
  for (const mode of ['mixed', 'rolling'] as const) {
    for (const { sim, seed } of runs(mode, 1500)) {
      all++;
      chaos(sim, 10, mode === 'rolling');
      // 每一任主的数据都有印记的那些段，新版节点手里的数据和全是新版时一样，留下的不能比它旧；其余的见下面逐个列出的情形
      const { behind, owner, leader } = finish(sim, (n) => !n.old);
      if (!sim.unmarkedLed) {
        marked++;
        assert.ok(behind <= close(sim), `R1 ${owner} 比留下的 ${leader?.id} 多服务了 ${behind} ms。${report(sim, mode, seed)}`);
      }
      if (REPLAY) console.log(report(sim, mode, seed));
      assert.deepEqual(sim.problems, [], report(sim, mode, seed));
    }
  }
  t.diagnostic(`${all} 段里有 ${marked} 段每一任主都有印记，查了留下的数据是不是最新；其余的只查别的几条`);
  if (!REPLAY) assert.ok(marked > 100, `每一任主都有印记的只有 ${marked} 段`);
});

test('同样的模拟跑旧规则：查得出旧数据盖掉新数据（说明上面的检查不是空的）', { skip: !!REPLAY }, () => {
  let lost = 0;
  for (const { sim } of runs('old', 600)) { chaos(sim, 10); if (finish(sim).behind > close(sim)) lost++; }
  assert.ok(lost > 5, `600 段里只查出 ${lost} 段`);
});

// ── 逐个列出的情形：每种新旧搭配、每种排名都跑一遍，做不到的列在期望里 ─────────────────────────

const MINUTE = 60_000;
/** 名字按排名写：'新旧' = a 新、b 旧 */
const label = (oldNodes: boolean[]) => oldNodes.map((o) => (o ? '旧' : '新')).join('');
const versions = (size: number) => Array.from({ length: 2 ** size }, (_, bits) => Array.from({ length: size }, (_, i) => !!(bits >> i & 1)));

test('换主之前的旧数据：那台隔着网络启动（多久之后才连通都一样）、或趁主重启的那十几秒启动，都不盖掉新主的数据；做不到的只有旧版节点拿着旧数据的几种', { skip: !!REPLAY }, () => {
  const lost = { 隔着网络启动: [] as string[], 主正好在重启: [] as string[] };
  for (const oldNodes of versions(2)) {
    for (const stale of [0, 1]) {
      const name = `${label(oldNodes)}，${stale ? '排在后面' : '排在前面'}的拿着旧数据`;
      const lead = 1 - stale;
      // 换过一次主：stale 当过主，lead 接任后又写了半小时
      const failedOver = (seed: number) => {
        const sim = cluster({ oldNodes, seed }, stale);
        sim.down(sim.nodes[stale]!, Infinity, '关机');
        sim.run(30 * MINUTE);
        assert.deepEqual(sim.serving(), [sim.nodes[lead]]);
        return sim;
      };
      const keeps = (sim: Sim) => {
        const had = sim.nodes[lead]!.disk.data!;
        sim.heal();
        sim.run(5 * POLL);
        const leader = sim.settle(3 * MINUTE);
        assert.deepEqual(sim.problems, [], name);
        return exclusive(had, leader!.disk.data!) < 5 * POLL;
      };
      const isolated = [1, 5, 15, 25, 60, 600].map((seconds, i) => {
        const sim = failedOver(i + 1);
        sim.net = [0, 1];
        sim.nodes[stale]!.bootAt = sim.now;
        sim.run(seconds * 1000);
        return keeps(sim);
      });
      if (isolated.includes(false)) lost.隔着网络启动.push(name);
      const during = [0, 2, 6].map((seconds, i) => {
        const sim = failedOver(i + 1);
        sim.down(sim.nodes[lead]!, RESPAWN, '崩溃');
        sim.run(seconds * 1000);
        sim.nodes[stale]!.bootAt = sim.now;
        return keeps(sim);
      });
      if (during.includes(false)) lost.主正好在重启.push(name);
    }
  }
  // 旧版拿着旧数据等 3 秒就当主，又从不让给排在后面的；旧版的主回来看到有主就跟。这两样新版那一侧改不了
  assert.deepEqual(lost, {
    隔着网络启动: ['旧新，排在前面的拿着旧数据', '旧旧，排在前面的拿着旧数据'],
    主正好在重启: ['旧新，排在前面的拿着旧数据', '旧旧，排在前面的拿着旧数据', '旧旧，排在后面的拿着旧数据'],
  });
});

test('旧主隔着网络单独当主多久都一样：新主那边只要还有人接着服务，留下的就是新主的数据', { skip: !!REPLAY }, () => {
  for (const stale of [0, 1, 2]) {
    for (const reign of [1, 5, 30]) {
      for (const alone of [0.5, 10, 120]) {
        // 连通时新主在；新主正好在重启；新主再也不回来，只剩从它那里同步过的跟随者
        for (const then of ['在', '重启', '不在'] as const) {
          const name = `旧主是 ${'abc'[stale]}，新主当了 ${reign} 分钟，旧主单独 ${alone} 分钟，连通时新主${then}`;
          const sim = cluster({ oldNodes: [false, false, false], seed: 11 }, stale);
          sim.down(sim.nodes[stale]!, Infinity, '关机');
          sim.run(2 * FAILOVER + 5 * POLL);
          const now = sim.serving()[0]!;
          sim.run(reign * MINUTE);
          const had = now.disk.data!;
          sim.net[stale] = 1;
          sim.nodes[stale]!.bootAt = sim.now;
          sim.run(alone * MINUTE + ISOLATED);
          if (then !== '在') sim.down(now, then === '重启' ? RESPAWN : Infinity, then);
          sim.heal();
          sim.run(2 * MINUTE);
          assert.equal(sim.serving().length, 1, name);
          assert.ok(exclusive(had, sim.serving()[0]!.disk.data!) < 5 * POLL, name);
        }
      }
    }
  }
  // 新主那边整个停着、只有旧主在服务：两边都写过对方没有的，留下服务得久的那边，另一边有备份
  for (const [reign, alone, left] of [[10, 1, 'b'], [1, 10, 'a']] as const) {
    const sim = cluster({ oldNodes: [false, false], seed: 12 });
    const [a, b] = sim.nodes as [Node, Node];
    sim.down(a, Infinity, '关机');
    sim.run(reign * MINUTE);
    sim.down(b, Infinity, '关机');
    a.bootAt = sim.now;
    sim.run(alone * MINUTE);
    const had = { a: a.disk.data!, b: b.disk.data! };
    b.bootAt = sim.now;
    sim.run(5 * POLL);
    assert.equal(sim.settle(2 * MINUTE)?.id, left);
    const [other, lost] = left === 'a' ? [b, had.b] : [a, had.a];
    assert.ok(other.disk.backups.some((d) => exclusive(lost, d) === 0), '另一边写的在备份里');
  }
});

test('主正常重启或崩溃后被拉起（RestartSec=10）：主不变', { skip: !!REPLAY }, () => {
  const changed: string[] = [];
  for (const oldNodes of versions(3)) {
    for (const lead of [0, 1, 2]) {
      for (const [how, down] of [['重启', 2000], ['崩溃', RESPAWN]] as const) {
        for (let seed = 1; seed <= 5; seed++) {
          const sim = cluster({ oldNodes, seed }, lead);
          sim.down(sim.nodes[lead]!, down, how);
          sim.run(3 * FAILOVER);
          if (sim.serving()[0] !== sim.nodes[lead]) { changed.push(`${label(oldNodes)}，${'abc'[lead]} 是主，${how}`); break; }
        }
      }
    }
  }
  // 旧版的主回来时先等排在前面、有数据的节点：前面有旧版节点，主就换成它（新版节点会让它先来）
  const expected = versions(3).flatMap((oldNodes) => [0, 1, 2]
    .filter((lead) => oldNodes[lead] && oldNodes.slice(0, lead).includes(true))
    .flatMap((lead) => ['重启', '崩溃'].map((how) => `${label(oldNodes)}，${'abc'[lead]} 是主，${how}`)));
  assert.deepEqual(changed, expected);
});

test('逐台升级（先入口、最后主）：每一步都有主，主不变，没有节点让位；再逐台回退也只剩一台主、数据不丢', { skip: !!REPLAY }, () => {
  for (const lead of [0, 1, 2, 3]) {
    const sim = cluster({ oldNodes: [true, true, true, true], seed: lead + 1 }, lead);
    const order = [...sim.nodes.filter((_, i) => i !== lead), sim.nodes[lead]!];
    const restart = (n: Node, old: boolean) => {
      n.old = old;
      sim.down(n, 3000, old ? '回退' : '升级');
      sim.run(90_000);
    };
    for (const n of order) {
      restart(n, false);
      assert.deepEqual(sim.serving(), [sim.nodes[lead]], `主是 ${'abcd'[lead]}，升级 ${n.id} 之后`);
    }
    assert.deepEqual(sim.demotions, []);
    const had = sim.nodes[lead]!.disk.data!;
    for (const n of order) restart(n, true);
    const left = sim.settle(MINUTE);
    assert.deepEqual(sim.problems, []);
    assert.ok(exclusive(had, left!.disk.data!) < 3 * POLL);
  }
});

test('关着机错过升级的旧主：离线升级好再联网，不盖掉新主的数据，哪怕它升级前用旧版单独当过几次主、届数比新主还大', { skip: !!REPLAY }, () => {
  for (const others of versions(2)) {
    const sim = cluster({ oldNodes: [true, ...others], seed: 21 });
    const a = sim.nodes[0]!;
    sim.down(a, Infinity, '关机');
    sim.run(10 * MINUTE);
    const [lead] = sim.serving() as [Node];
    sim.net[0] = 1;
    for (let i = 0; i < 4; i++) { a.bootAt = sim.now; sim.run(20_000); sim.down(a, Infinity, '关机'); }
    a.old = false;
    a.bootAt = sim.now;
    sim.run(MINUTE);
    const term = (n: Node) => JSON.parse(n.disk.state!).term;
    assert.ok(sim.serving().includes(a) && term(a) > term(lead), '离线时自己当着主');
    const had = lead.disk.data!;
    sim.heal();
    sim.run(5 * POLL);
    const left = sim.settle(2 * MINUTE)!;
    assert.deepEqual(sim.problems, []);
    assert.equal(left, lead, label([false, ...others]));
    assert.ok(exclusive(had, left.disk.data!) < 3 * POLL);
  }
});

test('旧版主升级时一台入口都不在：它接着当主，之后回来的入口拿着当时的数据也不顶掉它', { skip: !!REPLAY }, () => {
  for (const lead of [0, 1]) {
    for (const restarts of [0, 1]) {
      const sim = cluster({ oldNodes: [lead === 0, lead === 1], seed: 31 }, lead);
      const [l, f] = [sim.nodes[lead]!, sim.nodes[1 - lead]!];
      sim.run(MINUTE);
      sim.down(f, Infinity, '关机');
      l.old = false;
      sim.down(l, 3000, '升级');
      sim.run(30 * MINUTE);
      if (restarts) { sim.down(l, 3000, '重启'); sim.run(30 * MINUTE); }
      const had = l.disk.data!;
      f.bootAt = sim.now;
      sim.run(5 * POLL);
      assert.equal(sim.settle(MINUTE), l, `主是 ${l.id}，重启 ${restarts} 次`);
      assert.deepEqual([...sim.problems, ...sim.demotions], []);
      assert.ok(exclusive(had, l.disk.data!) < POLL);
    }
  }
});

test('有旧版在、数据有多新比不出来的两种：留下的不一定服务得久，另一边写的都在备份里', { skip: !!REPLAY }, () => {
  const saved = (n: Node, data: Data) => n.disk.backups.some((d) => exclusive(data, d) === 0);
  // 1. 原来的主 a（新版）和旧版的 b 隔开各自当主，c 从 b 那里同步过、接了 b 的班：经过旧版主的数据按届数算更新
  const era = cluster({ oldNodes: [false, true, false], seed: 41 });
  era.net = [0, 1, 1];
  era.run(5 * MINUTE);
  assert.deepEqual(era.serving().map((n) => n.id), ['a', 'b']);
  era.down(era.nodes[1]!, Infinity, '关机');
  era.run(MINUTE);
  const a = era.nodes[0]!.disk.data!;
  era.heal();
  era.run(MINUTE);
  assert.deepEqual(era.serving().map((n) => n.id), ['c']);
  assert.ok(saved(era.nodes[0]!, a));
  // 2. b 趁主不在时升级，还没同步过就接任：它的数据没有印记，按最旧的算，主回来后它让位
  const unmarked = cluster({ oldNodes: [false, true], seed: 42 });
  unmarked.run(20 * MINUTE);
  unmarked.down(unmarked.nodes[0]!, Infinity, '关机');
  unmarked.nodes[1]!.old = false;
  unmarked.down(unmarked.nodes[1]!, 3000, '升级');
  unmarked.run(5 * MINUTE);
  const b = unmarked.nodes[1]!.disk.data!;
  unmarked.nodes[0]!.bootAt = unmarked.now;
  unmarked.run(5 * POLL);
  assert.equal(unmarked.settle(MINUTE)?.id, 'a');
  assert.ok(saved(unmarked.nodes[1]!, b));
});

test('网络隔开后两边各自当了主再连通：只留一台', { skip: !!REPLAY }, () => {
  const stayed: Record<string, string> = {};
  for (const oldNodes of versions(2)) {
    for (const lead of [0, 1]) {
      const sim = cluster({ oldNodes, seed: 7 }, lead);
      sim.net = [0, 1];
      sim.run(10 * MINUTE);
      assert.equal(sim.serving().length, 2);
      sim.heal();
      sim.run(5 * POLL);
      const left = sim.settle(MINUTE);
      assert.deepEqual(sim.problems, []);
      stayed[`${label(oldNodes)}，原来的主是 ${'ab'[lead]}`] = left!.id;
    }
  }
  assert.deepEqual(stayed, {
    // 都是新版：原来的主留下
    '新新，原来的主是 a': 'a', '新新，原来的主是 b': 'b',
    // 有旧版在：旧版只认排名，排在前面的留下
    '旧新，原来的主是 a': 'a', '旧新，原来的主是 b': 'a', '新旧，原来的主是 a': 'a', '新旧，原来的主是 b': 'a',
    '旧旧，原来的主是 a': 'a', '旧旧，原来的主是 b': 'a',
  });
});

test('只剩一台、全部断电后重来：都在几十秒内有主', { skip: !!REPLAY }, () => {
  const worst = { 跟随者只剩自己: 0, 断电后只回来一台: 0, 断电后都回来: 0 };
  const wait = (sim: Sim, name: keyof typeof worst) => {
    const from = sim.now;
    while (!sim.serving().length && sim.now - from < 5 * MINUTE) sim.step();
    worst[name] = Math.max(worst[name], (sim.now - from) / 1000);
  };
  for (const oldNodes of versions(3)) {
    for (let seed = 1; seed <= 5; seed++) {
      const alone = cluster({ oldNodes, seed });
      alone.down(alone.nodes[0]!, Infinity, '关机');
      alone.down(alone.nodes[1]!, Infinity, '关机');
      wait(alone, '跟随者只剩自己');
      const reboot = cluster({ oldNodes, seed });
      for (const n of reboot.nodes) reboot.down(n, Infinity, '断电');
      reboot.nodes[2]!.bootAt = reboot.now;
      reboot.step();
      wait(reboot, '断电后只回来一台');
      const all = cluster({ oldNodes, seed });
      for (const n of all.nodes) all.down(n, RESPAWN, '断电');
      all.run(RESPAWN);
      wait(all, '断电后都回来');
    }
  }
  assert.ok(worst.跟随者只剩自己 < 20 && worst.断电后只回来一台 < 25 && worst.断电后都回来 < 10, JSON.stringify(worst));
});

test('接任失败：交给下一台，自己不挡路；全都起不来时轮流隔一阵再试，修好就恢复', { skip: !!REPLAY }, () => {
  for (const oldNodes of versions(2)) {
    // a 是主；b 新版、排在最前的跟随者，接任会失败；c、d 是后面的
    const sim = cluster({ oldNodes: [false, false, ...oldNodes], seed: 3 });
    sim.nodes[1]!.broken = true;
    sim.down(sim.nodes[0]!, Infinity, '关机');
    sim.run(2 * FAILOVER + 3 * POLL + 20 * POLL);
    assert.equal(sim.failures, 1, label(oldNodes));
    // c、d 的数据一样新；c 等 b 的时候对旧版的 d 报的是「不用等我」，所以旧版的 d 可能先接任
    const next = sim.serving().map((n) => n.id);
    assert.ok(next.length === 1 && (next[0] === 'c' || (next[0] === 'd' && oldNodes[1])), `${label(oldNodes)}：接任的是 ${next}`);
    sim.run(MINUTE);
    assert.equal(sim.nodes[1]!.run?.following, next[0], 'b 重新起来后跟着新主');
    assert.equal(sim.nodes[1]!.disk.backups.length, 1, 'b 自己的数据覆盖之前备份过一次');
    assert.deepEqual(sim.problems, []);
  }
  // 三台都起不来：每台都轮到过，之间隔着一分钟左右；其中一台修好后，轮到它就恢复
  const all = cluster({ oldNodes: [false, false, false], seed: 4 });
  for (const n of all.nodes) { n.broken = true; all.down(n, RESPAWN, '断电'); }
  const tried = new Set<string>();
  for (const end = all.now + 10 * MINUTE; all.now < end;) { all.step(); for (const n of all.nodes) if (n.readyAt) tried.add(n.id); }
  assert.deepEqual([...tried].sort(), ['a', 'b', 'c']);
  assert.ok(all.failures >= 5 && all.failures <= 20, `十分钟里试了 ${all.failures} 次`);
  assert.equal(all.nodes.reduce((sum, n) => sum + n.disk.backups.length, 0), 0, '没有被覆盖就不备份，反复重试不会把盘写满');
  all.nodes[2]!.broken = false;
  assert.equal(all.settle(5 * MINUTE)?.id, 'c');
  assert.deepEqual(all.problems, []);
});

test('旧版节点接任失败后一直报自己是主：新版节点不跟它，照样有主；还跟着它的旧版节点要等它重启', { skip: !!REPLAY }, () => {
  const sim = cluster({ oldNodes: [false, true, false, true], seed: 5 });
  sim.nodes[1]!.broken = true;
  sim.down(sim.nodes[0]!, Infinity, '关机');
  sim.run(2 * MINUTE);
  assert.equal(sim.nodes[1]!.run!.status('c', sim.now).role, 'leader');
  assert.deepEqual(sim.serving(), [sim.nodes[2]], 'c 接任，不让给 b');
  assert.equal(sim.nodes[3]!.run?.following, 'b', '旧版的 d 只看 b 报的角色');
  sim.nodes[1]!.broken = false;
  sim.down(sim.nodes[1]!, RESPAWN, '有人重启了它');
  sim.run(MINUTE);
  assert.deepEqual(sim.serving(), [sim.nodes[2]]);
  assert.deepEqual([sim.nodes[1]!.run?.following, sim.nodes[3]!.run?.following], ['c', 'c']);
  assert.deepEqual(sim.problems, []);
});

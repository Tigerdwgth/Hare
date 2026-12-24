// packages/server/tests/fixtures/cluster-sim.mts
// 选主规则的确定性模拟，给 cluster-simulation*.test.mts 用（docs/multi-relay.md 第 3 节）：2–5 个节点，随机的崩溃、重启、网络隔开与恢复、慢启动、接任失败，
// 每个节点跑新规则（cluster-state.mts，和 cluster.mts 用的同一份代码）或旧规则（fixtures/old-cluster-election.mts）。
// 网络、磁盘、时间都在这里模拟；数据是真的写入历史（谁当主时写了多久、那时几台在用它），所以「旧数据盖掉新数据」是按内容查的，不是按印记查的。
// 事故先从种子里整段排好（plan）再放给集群（play），所以同一个种子在新旧两种规则上出的是同样的事，可以直接比谁丢得多。
// 种子固定，失败信息里带种子：SIM_SEED=<模式>:<种子> 单独重放那一次并打印过程；SIM_RUNS=20 把段数放大 20 倍，SIM_FIRST 从第几个种子开始。
import { parseClusterConfig } from '../../cluster-config.mts';
import type { ClusterConfig } from '../../cluster-config.mts';
import type { NodeStatus, PeerView } from '../../cluster-election.mts';
import type { ClusterState } from '../../cluster-state.mts';
import { Election, parseState } from '../../cluster-state.mts';
import { decide as oldDecide } from './old-cluster-election.mts';
import type { Role as OldRole } from './old-cluster-election.mts';

export const POLL = 1000;
export const FAILOVER = 8000;
const STARTUP = 3000;
export const ISOLATED = 2 * FAILOVER + STARTUP;
/** 退出后多久重新拉起（systemd RestartSec=10）加上进程起来的时间 */
export const RESPAWN = 11_500;
/** 来历里的时长每 failoverMs 才记一次：几台跟随者之间差得不到这么多看不出来，再加问一轮、答得慢 */
const UNSEEN = FAILOVER + 3 * POLL;
/** 让位之后多久进程才退出（index.js 的 onDemote） */
const EXIT = 500;
const STEP = 100;
/** 不再出事之后最多多久就得有主：刚启动的等 isolatedMs，加上接任前的一轮等待 */
const QUIET = ISOLATED + 2 * FAILOVER;
export const REPLAY = process.env.SIM_SEED;
const RUNS = Number(process.env.SIM_RUNS ?? 1);
const FIRST = Number(process.env.SIM_FIRST ?? 1);

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 数据 = 一段段写入：第几次当主写的、写了多久、乘上那时有几台在用它（主自己和跟着它的）。前面一样的部分是共同的历史。 */
export type Data = ReadonlyArray<{ lead: number; ms: number; used?: number }>;

const worth = (d: Data): number => d.reduce((sum, w) => sum + (w.used ?? 0), 0);

/** a 有、b 没有的写入一共多久。 */
export function exclusive(a: Data, b: Data): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i]!.lead === b[i]!.lead && a[i]!.ms === b[i]!.ms) i++;
  let ms = a.slice(i).reduce((sum, w) => sum + w.ms, 0);
  if (a[i] && b[i] && a[i]!.lead === b[i]!.lead) ms -= Math.min(a[i]!.ms, b[i]!.ms);
  return ms;
}

/** 磁盘：进程没了还在的东西。state 是 cluster-state.json 的原文，新旧版本都从这里读。full：状态文件和备份都写不进去。 */
interface Disk { data: Data | null; state: string | null; backups: Data[]; full: boolean }

interface Runner {
  serving: boolean;
  /** 从主那里跟数据、或者没有主：跟的是谁 */
  following: string | null;
  /** accept：提问的那台说它比过数据了 */
  status(requester: string, now: number, accept?: boolean): NodeStatus;
  accepts(id: string, now: number): boolean;
  observe(status: NodeStatus, serving: boolean, now: number, askedAt: number): void;
  /** 问完一轮之后的决定；返回要做的事 */
  apply(now: number): { action: 'promote' } | { action: 'demote'; leader: string } | null;
  promoted(ok: boolean, now: number): void;
  /** 跟 from 对齐了一轮；false = 备份做不成，没有覆盖本机的 */
  sync(from: NodeStatus, data: Data, now: number): boolean;
  /** 有节点来取清单 */
  pulled(id: string): void;
  /** 正常停服务 */
  stop(): void;
  /** 定时器响了：每 pollMs 一次，不管上一轮问完没有 */
  beat(now: number): void;
  /** 挂起了 gap 毫秒醒来，或系统时间往前跳了 gap */
  woke(now: number, gap: number): void;
  /** 这一刻问出去的一轮还算不算数 */
  counts(askedAt: number): boolean;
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
  observe(status: NodeStatus, _serving: boolean, now: number, askedAt: number) { this.#peers.set(status.id, { status, seenAt: now, askedAt }); }
  pulled() {}
  accepts() { return false; }
  stop() {}
  beat() {}
  woke() {}
  counts() { return true; }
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
    return true;
  }
}

class NewRunner implements Runner {
  readonly #e: Election;
  readonly #disk: Disk;
  #now: number;
  #resumedAt = 0;

  constructor(cfg: ClusterConfig, disk: Disk, now: number, clock: () => number) {
    this.#disk = disk;
    this.#now = now;
    this.#e = new Election({
      cfg, now, state: parseState(disk.state && JSON.parse(disk.state), cfg.self), hasData: () => !!disk.data,
      save: (s: ClusterState) => { if (!disk.full) disk.state = JSON.stringify(s); return !disk.full; },
      stamp: () => ({ wall: this.#now + clock(), up: this.#now }),
    });
  }

  get serving() { return this.#e.role === 'leader' && this.#e.ready; }
  get following() { return this.#e.role === 'follower' ? this.#e.leader : null; }
  get lone() { return this.#e.lone; }
  get failed() { return this.#e.failed; }
  status(requester: string, _now?: number, accept?: boolean) { if (accept) this.#e.accepted(requester); return this.#e.wire(requester); }
  accepts(id: string, now: number) { return this.#e.accepts(id, now); }
  observe(status: NodeStatus, serving: boolean, now: number, askedAt: number) { this.#now = now; this.#e.observe(status, serving, now, askedAt); }
  apply(now: number) {
    this.#now = now;
    const d = this.#e.step(now);
    if (d.action === 'promote') return this.#e.promoting(now) ? { action: 'promote' as const } : null;
    if (d.action === 'demote') {
      this.#e.demoted(d.leader, d.why);
      if (!this.#disk.full) { this.#disk.backups.push(this.#disk.data!); this.#e.backedUp(); }
      return { action: 'demote' as const, leader: d.leader };
    }
    return null;
  }
  promoted(ok: boolean, now: number) { this.#now = now; if (ok) this.#e.serving(now); else this.#e.promoteFailed(now); }
  sync(from: NodeStatus, data: Data, now: number) {
    if (this.#disk.full) return false;
    if (this.#e.needsBackup(from)) {
      this.#disk.backups.push(this.#disk.data!);
      this.#e.backedUp();
    }
    this.#e.overwriting();
    this.#disk.data = data;
    this.#e.synced(from, from.term, now);
    return true;
  }
  pulled(id: string) { this.#e.pulled(id); }
  stop() { this.#e.stop(); }
  beat(now: number) { this.#now = now; this.#e.beat(); }
  woke(now: number, gap: number) {
    this.#now = now;
    if (gap > FAILOVER) { this.#resumedAt = now; this.#e.resumed(now, gap); }
  }
  counts(askedAt: number) { return askedAt >= this.#resumedAt; }
}

export interface Node {
  id: string;
  old: boolean;
  cfg: ClusterConfig;
  disk: Disk;
  run: Runner | null;
  /** 不在跑时：什么时候起来 */
  bootAt: number;
  nextTick: number;
  /** 问完一轮、还没用上的结果：什么时候生效，什么时候问的，各台答的是那一刻的状态 */
  applyAt: number;
  askedAt: number;
  answers: Array<[NodeStatus, boolean]>;
  /** 让位之后进程还要一小会儿才退出，这期间照样答状态 */
  exitAt: number;
  beatAt: number;
  /** 系统时间比真的快多少 */
  clock: number;
  /** 挂起到什么时候 */
  asleepUntil: number;
  pausedFor: number;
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

export class Sim {
  readonly random: () => number;
  readonly nodes: Node[];
  now = 1_000_000;
  /** 节点 → 所在的网络块；同一块里互相连得上 */
  net: number[];
  leads = 0;
  failures = 0;
  /** 主异常退出的次数 */
  crashes = 0;
  /** 只有一个方向不通：「a>b」是 a 问不到 b */
  readonly blocked = new Set<string>();
  /** 上一次有节点停、起、接任成败，或网络变了 */
  #lastEvent = 0;
  /** 出现过旧版节点：旧版只看届数和排名，不管写了多久 */
  hadOld: boolean;
  problems: string[] = [];
  /** 有一次是一直等不到裁定、预告之后按排名让的，不比数据 */
  byRank = false;
  demotions: Array<{ at: number; from: string; to: string; old: boolean }> = [];
  readonly log: string[] = [];

  constructor(o: Options) {
    this.random = rng(o.seed);
    this.hadOld = o.oldNodes.includes(true);
    const ids = o.oldNodes.map((_, i) => String.fromCharCode(97 + i));
    this.net = ids.map(() => 0);
    this.nodes = ids.map((id, i) => ({
      id, old: o.oldNodes[i]!, disk: { data: null, state: null, backups: [], full: false }, run: null, bootAt: this.now, nextTick: 0, applyAt: 0, askedAt: 0, answers: [], exitAt: 0, beatAt: 0, clock: 0, asleepUntil: 0, pausedFor: 0, readyAt: 0,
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
  /** 答得了话 */
  awake(n: Node) { return n.run !== null && this.now >= n.asleepUntil; }
  /** a 问得到 b */
  linked(a: Node, b: Node) { return this.net[this.nodes.indexOf(a)] === this.net[this.nodes.indexOf(b)] && !this.blocked.has(`${a.id}>${b.id}`); }
  serving(): Node[] { return this.nodes.filter((n) => n.run?.serving && !n.exitAt); }
  node(id: string): Node { return this.nodes.find((n) => n.id === id)!; }

  down(n: Node, bootIn: number, why: string) {
    if (n.run?.serving && why !== '让位') this.crashes++;
    if (why === '重启' || why === '升级' || why === '回退') n.run?.stop();
    this.say(`${n.id} 停（${why}），${(bootIn / 1000).toFixed(1)}s 后起来`);
    n.run = null;
    n.readyAt = n.applyAt = n.exitAt = n.asleepUntil = 0;
    n.bootAt = this.now + bootIn;
  }

  /** 进程停住 ms 毫秒（SIGSTOP、卡住），之后接着跑。 */
  pause(n: Node, ms: number) {
    this.say(`${n.id} 停住 ${ms / 1000}s`);
    n.asleepUntil = this.now + ms;
  }

  /** 系统时间往前跳。往回跳不模拟：旧版用系统时间计时，跳了多久就停多久，谁也帮不了它。 */
  jump(n: Node, ms: number) {
    this.say(`${n.id} 的系统时间跳了 ${ms / 1000}s`);
    n.clock += ms;
    if (this.awake(n)) n.run!.woke(this.now, ms);
  }

  #boot(n: Node) {
    this.say(`${n.id} 启动${n.old ? '（旧版）' : ''} ${n.disk.state ?? ''}`);
    n.run = n.old ? new OldRunner(n.cfg, n.disk, this.now + n.clock) : new NewRunner(n.cfg, n.disk, this.now, () => n.clock);
    n.nextTick = this.now + this.int(0, POLL / STEP) * STEP;
    n.deadLeadSince = 0;
  }

  /** 问一轮：每台连得上的答这一刻的状态，过一小会儿才用上。 */
  #poll(n: Node) {
    n.answers = [];
    n.askedAt = this.now;
    n.sawHealthy = false;
    for (const p of this.nodes) {
      if (p === n || !p.run || !this.awake(p) || !this.linked(n, p)) continue;
      n.sawHealthy ||= !!p.disk.data && !(p.run instanceof NewRunner && p.run.failed);
      n.answers.push([p.run.status(n.id, this.now, n.run!.accepts(p.id, this.now)), p.run.serving]);
    }
    // 有一台答得慢，这一轮就都晚用上：最多两次请求各等 2 秒（有连不上的才会等满）
    const cutOff = this.nodes.some((p) => p !== n && (!this.linked(n, p) || (p.run && !this.awake(p))));
    n.applyAt = this.now + (this.random() < 0.05 ? this.int(5, cutOff ? 40 : 20) : this.int(0, 3)) * STEP;
  }

  #apply(n: Node) {
    n.applyAt = 0;
    const run = n.run!;
    // 旧版用系统时间计时
    const clock = n.old ? this.now + n.clock : this.now;
    for (const [status, serving] of n.answers) run.observe(status, serving, clock, n.askedAt);
    if (!run.counts(n.askedAt)) return;
    const failed = run instanceof NewRunner && run.failed;
    const leaving = this.nodes.some((p) => run.status(p.id, this.now).leaving);
    const d = run.apply(clock);
    if (d?.action === 'promote') {
      if (failed && n.sawHealthy) this.bad(`R3 ${n.id} 上次接任失败，能接任的节点就在旁边，还没同步过又去接任`);
      this.say(`${n.id} 接任`);
      n.readyAt = this.now + n.slowMs + this.int(5, 20) * STEP;
    } else if (d?.action === 'demote') {
      this.say(`${n.id} 让位给 ${d.leader}`);
      this.byRank ||= leaving;
      const back = this.demotions.find((x) => x.from === d.leader && x.to === n.id && this.now - x.at < FAILOVER);
      // 那台让位之后换成了旧版的不算：旧版不记得自己让过位，看不出来
      if (back && back.old === this.node(d.leader).old) this.bad(`R4 ${n.id} 和 ${d.leader} 互相让位`);
      this.demotions.push({ at: this.now, from: n.id, to: d.leader, old: n.old });
      n.exitAt = this.now + EXIT;
    } else if (run.following) this.#sync(n, run.following);
  }

  #sync(n: Node, leader: string) {
    const l = this.node(leader);
    if (!l.run || !this.awake(l) || !this.linked(n, l)) return;
    const from = l.run.status(n.id, this.now);
    if (from.role !== 'leader') return;
    const before = n.disk.data;
    const after = l.disk.data!;
    const failed = n.run instanceof NewRunner && n.run.failed;
    l.run.pulled(n.id);
    if (!n.run!.sync(from, after, this.now)) return;
    n.broken = false;
    if (before) {
      const lost = exclusive(before, after);
      // 关着的机器上的那一份不算：它可能再也不回来
      const holders = failed ? [n] : this.nodes;
      const kept = holders.some((h) => [...h.disk.backups, ...(h !== n && h.run && h.disk.data ? [h.disk.data] : [])].some((d) => exclusive(before, d) <= UNSEEN));
      // 主失联前最后几秒没同步到是写明的代价；更多的就必须还留在某台的数据或备份里，接任失败过的那台必须自己先备份。
      // 盖过来的是旧版主的除外：它不报来历，它自己跟丢过、接任时漏了一段，别人看不出来
      if (!n.old && lost > UNSEEN && !kept && (failed || !l.old)) this.bad(`R3 ${n.id} 的 ${lost} ms 写入被 ${leader} 的数据盖掉，没有备份`);
    }
  }

  step() {
    this.now += STEP;
    for (const n of this.nodes) {
      if (!n.run) { if (this.now >= n.bootAt) this.#boot(n); continue; }
      if (n.asleepUntil) {
        if (!this.awake(n)) { n.pausedFor += STEP; continue; }
        n.asleepUntil = 0;
        this.say(`${n.id} 醒来`);
        n.run.woke(this.now, n.pausedFor);
        n.pausedFor = 0;
      }
      if (n.exitAt) { if (this.now >= n.exitAt) this.down(n, RESPAWN - EXIT, '让位'); continue; }
      if (this.now >= n.beatAt) { n.beatAt = this.now + POLL; n.run.beat(this.now); }
      if (n.run.serving) {
        const last = n.disk.data!.at(-1)!;
        n.disk.data = [...n.disk.data!.slice(0, -1), { lead: last.lead, ms: last.ms + STEP, used: (last.used ?? 0) + STEP * this.#users(n) }];
      }
      if (n.readyAt) {
        if (this.now < n.readyAt) continue;
        n.readyAt = 0;
        const bad = n.broken || n.disk.full;
        n.run.promoted(!bad, this.now);
        if (bad) {
          this.failures++;
          this.say(`${n.id} 接任失败`);
          if (!n.old) this.down(n, RESPAWN, '接任失败');
          continue;
        }
        n.lead = ++this.leads;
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

  /** 有几台在用这台主：自己和跟着它的。 */
  #users(l: Node): number { return 1 + this.nodes.filter((n) => n !== l && n.run?.following === l.id && this.awake(n) && this.linked(n, l)).length; }

  /** 一阵子没再出事之后，每一块网络里只要有能接任的节点就得有主在服务。 */
  #checkServing() {
    if (this.now - this.#lastEvent !== QUIET) return;
    for (const group of new Set(this.net)) {
      const nodes = this.nodes.filter((n, i) => this.awake(n) && this.net[i] === group);
      const able = nodes.filter((n) => n.disk.data && !(n.run instanceof NewRunner && n.run.failed));
      if (able.length && !nodes.some((n) => n.run!.serving)) this.bad(`R2 ${QUIET / 1000} 秒没再出事，[${nodes.map((n) => n.id)}] 里还没有主`);
    }
  }

  /** 新节点不会一直把一台不在服务的节点当主跟着：主那边看到的角色得是真的。 */
  #checkFollowing() {
    for (const n of this.nodes) {
      const l = n.run?.following ? this.node(n.run.following) : null;
      const dead = !n.old && this.awake(n) && l && l.run && this.awake(l) && this.linked(n, l) && !l.run.serving && l.run.status(n.id, this.now).role === 'leader';
      if (!dead) { n.deadLeadSince = 0; continue; }
      n.deadLeadSince ||= this.now;
      // 旧版一决定接任就报自己是主：新节点给它 isolatedMs 起好
      if (this.now - n.deadLeadSince === (l.old ? ISOLATED : 0) + 5 * POLL) this.bad(`R4 ${n.id} 一直跟着没在服务的 ${l.id}`);
    }
  }

  run(ms: number) { for (const end = this.now + ms; this.now < end;) this.step(); }
  heal() { this.net = this.nodes.map(() => 0); this.blocked.clear(); this.say('网络全通'); }
  split(net: number[]) { this.net = net; this.say(`网络隔开 ${net.join('')}`); }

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
export function cluster(o: Options, first = 0): Sim {
  const sim = new Sim(o);
  sim.nodes[first]!.disk.data = [{ lead: 0, ms: 60_000 }];
  sim.settle(120_000);
  sim.run(sim.int(0, 60) * 1000);
  return sim;
}

type Event =
  | { what: '停'; n: number; ms: number; why: '重启' | '崩溃' }
  | { what: '换版本'; n: number; ms: number }
  | { what: '断电'; ms: Array<number | null> }
  | { what: '隔开'; net: number[] }
  | { what: '全通' }
  | { what: '单向'; from: number; to: number }
  | { what: '停住' | '跳时间' | '起得慢'; n: number; ms: number }
  | { what: '接任会失败' | '盘满'; n: number }
  | { what: '过'; ms: number };

/** 出哪些种类的事：failures 接任失败、盘满（旧版接任失败后谁也救不了，和旧规则比的时候不能有）；upgrades 边跑边升级回退。 */
interface Kinds { failures?: boolean; upgrades?: boolean }

/** 从种子里排出一段事故：崩溃、长短不一的停机、断电、网络隔开与恢复、单向不通、挂起、系统时间跳变、慢启动。 */
export function plan(seed: number, size: number, events: number, { failures, upgrades }: Kinds = {}): Event[] {
  const random = rng(seed * 104_729);
  const int = (min: number, max: number) => Math.floor(min + random() * (max - min));
  const long = () => { const r = random(); return (r < 0.4 ? int(1, 16) : r < 0.75 ? int(10, 120) : int(120, 3600)) * 1000; };
  const list: Event[] = [];
  for (let i = 0; i < events; i++) {
    const n = int(0, size);
    const r = random();
    if (upgrades && r < 0.15) list.push({ what: '换版本', n, ms: int(2, 20) * 1000 });
    else if (r < 0.3) list.push({ what: '停', n, ms: random() < 0.4 ? RESPAWN : long(), why: random() < 0.3 ? '重启' : '崩溃' });
    else if (r < 0.4) { const all = random() < 0.4; list.push({ what: '断电', ms: Array.from({ length: size }, () => (all || random() < 0.7 ? RESPAWN + int(0, 60) * STEP : null)) }); }
    else if (r < 0.62) { const groups = int(2, 4); const one = random() < 0.4 ? n : -1; list.push({ what: '隔开', net: Array.from({ length: size }, (_, k) => (one < 0 ? int(0, groups) : Number(k === one))) }); }
    else if (r < 0.78) list.push({ what: '全通' });
    else if (r < 0.82) list.push({ what: '单向', from: n, to: (n + int(1, size)) % size });
    else if (r < 0.87) list.push({ what: '停住', n, ms: long() });
    else if (r < 0.9) list.push({ what: '跳时间', n, ms: long() });
    else if (r < 0.95 && failures) list.push({ what: '接任会失败', n });
    else if (r < 0.965 && failures) list.push({ what: '盘满', n });
    else list.push({ what: '起得慢', n, ms: int(0, 12) * 1000 });
    list.push({ what: '过', ms: random() < 0.85 ? int(1, 45) * 1000 : long() });
  }
  return list;
}

/** 把排好的事故放给这个集群。正好停着的就不再停一次。 */
export function play(sim: Sim, events: readonly Event[]) {
  for (const e of events) {
    const n = 'n' in e ? sim.nodes[e.n]! : sim.nodes[0]!;
    if (e.what === '过') sim.run(e.ms);
    else if (e.what === '停') { if (sim.up(n)) sim.down(n, e.ms, e.why); }
    else if (e.what === '换版本') { if (sim.up(n)) { n.old = !n.old; sim.hadOld = true; n.broken = n.disk.full = false; sim.down(n, e.ms, n.old ? '回退' : '升级'); } }
    else if (e.what === '断电') e.ms.forEach((ms, i) => { if (ms !== null && sim.up(sim.nodes[i]!)) sim.down(sim.nodes[i]!, ms, '断电'); });
    else if (e.what === '隔开') sim.split(e.net);
    else if (e.what === '全通') sim.heal();
    else if (e.what === '单向') { sim.blocked.add(`${sim.nodes[e.from]!.id}>${sim.nodes[e.to]!.id}`); sim.say(`${sim.nodes[e.from]!.id} 问不到 ${sim.nodes[e.to]!.id}`); }
    else if (e.what === '停住') { if (sim.awake(n)) sim.pause(n, e.ms); }
    else if (e.what === '跳时间') sim.jump(n, e.ms);
    else if (e.what === '起得慢') { n.slowMs = e.ms; sim.say(`${n.id} 起得慢 ${e.ms}`); }
    // 旧版接任失败后会一直报自己是主，谁也救不了，单独一条用例说明
    else if (n.old) continue;
    else if (e.what === '接任会失败') { n.broken = true; sim.say(`${n.id} 此后接任会失败`); }
    else { n.disk.full = true; sim.say(`${n.id} 磁盘满了`); }
  }
}

/**
 * 收尾：网络恢复、都起来、坏的修好，看最后留下谁。
 * kept：留下的数据里一共有多少写入（写了多久 × 那时几台在用）。单看它说明不了规则对不对，要和旧规则在同样的事故里比；
 * dwarfed：被丢掉的那份里，有留下的两倍还多的写入（文档说这时一定留下它）。
 */
export function finish(sim: Sim): { leader: Node | null; kept: number; dwarfed: string[] } {
  sim.heal();
  // 接任失败过的不接任，它的数据只能留在备份里（#sync 里查）
  const had = sim.nodes.filter((n) => n.disk.data && !n.broken && !n.disk.full && !(!n.old && n.disk.state && JSON.parse(n.disk.state).strikes >= 2)).map((n) => ({ id: n.id, data: n.disk.data! }));
  for (const n of sim.nodes) { n.broken = n.disk.full = false; n.asleepUntil &&= sim.now; if (!n.run) n.bootAt = Math.min(n.bootAt, sim.now + RESPAWN); }
  // 收尾之前每一任各写了多久：之后写的不算
  const before = new Map<number, number>();
  for (const n of sim.nodes) for (const w of n.disk.data ?? []) before.set(w.lead, Math.max(w.ms, before.get(w.lead) ?? 0));
  const leader = sim.settle(180_000);
  if (!leader) return { leader, kept: 0, dwarfed: [] };
  const then = leader.disk.data!.flatMap((w) => (before.has(w.lead) ? [{ ...w, ms: Math.min(w.ms, before.get(w.lead)!) }] : []));
  // 主停一次最多少记一步，加上发现那台主更旧到自己接任之间它还在往下写
  const slack = ISOLATED + 2 * FAILOVER + 2 * POLL * sim.crashes;
  const dwarfed = sim.byRank ? [] : had.flatMap(({ id, data }) => {
    const [theirs, own] = [exclusive(data, then), exclusive(then, data)];
    return theirs > 2 * own + slack ? [`R1 ${id} 写了 ${theirs} ms，被 ${leader.id} 写了 ${own} ms 的盖掉`] : [];
  });
  return { leader, kept: worth(leader.disk.data!), dwarfed };
}

export type Mode = 'new' | 'mixed' | 'rolling' | 'old';

/** 第 seed 段：2–5 台（size 指定几台），各是哪个版本，和从同一个种子排出的事故。 */
export function setup(mode: Mode, seed: number, size?: number): { sim: Sim; size: number } {
  const pick = rng(seed * 7919);
  const count = size ?? 2 + Math.floor(pick() * 4);
  const oldNodes = Array.from({ length: count }, () => mode === 'old' || (mode !== 'new' && pick() < 0.5));
  if (mode === 'mixed') oldNodes[0] = !oldNodes[1];
  return { sim: cluster({ oldNodes, seed }), size: count };
}

export function* seeds(mode: string, count: number): Generator<number> {
  for (let seed = FIRST; seed < (REPLAY ? 1e7 : FIRST + count * RUNS); seed++) if (!REPLAY || REPLAY === `${mode}:${seed}`) yield seed;
}

export function report(sim: Sim, mode: string, seed: number): string {
  return `${mode}:${seed}（${sim.nodes.map((n) => `${n.id}${n.old ? ' 旧' : ' 新'}`).join('，')}）\n${[...sim.problems, ...sim.log].join('\n')}`;
}

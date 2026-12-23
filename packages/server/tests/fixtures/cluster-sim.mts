// packages/server/tests/fixtures/cluster-sim.mts
// 选主规则的确定性模拟，给 cluster-simulation.test.mts 用（docs/multi-relay.md 第 3 节）：2–5 个节点，随机的崩溃、重启、网络隔开与恢复、慢启动、接任失败，
// 每个节点跑新规则（cluster-state.mts，和 cluster.mts 用的同一份代码）或旧规则（fixtures/old-cluster-election.mts）。
// 网络、磁盘、时间都在这里模拟；数据是真的写入历史（谁当主时写了多久），所以「旧数据盖掉新数据」是按内容查的，不是按印记查的。
// 种子固定，失败信息里带种子：SIM_SEED=<模式>:<种子> 单独重放那一次并打印过程；SIM_RUNS=20 把段数放大 20 倍。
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
export type Data = ReadonlyArray<{ lead: number; ms: number }>;

/** a 有、b 没有的写入一共多久。 */
export function exclusive(a: Data, b: Data): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i]!.lead === b[i]!.lead && a[i]!.ms === b[i]!.ms) i++;
  let ms = a.slice(i).reduce((sum, w) => sum + w.ms, 0);
  if (a[i] && b[i] && a[i]!.lead === b[i]!.lead) ms -= Math.min(a[i]!.ms, b[i]!.ms);
  return ms;
}

/** mine 是 theirs 换主之前的旧数据：theirs 接着它往下写过，它自己只多出没来得及同步的最后几秒。 */
const replaced = (mine: Data, theirs: Data) => exclusive(theirs, mine) > ISOLATED && exclusive(mine, theirs) <= 3 * POLL && mine.at(-1)!.lead !== theirs.at(-1)!.lead;

/** 磁盘：进程没了还在的东西。state 是 cluster-state.json 的原文，新旧版本都从这里读。full：状态文件和备份都写不进去。 */
interface Disk { data: Data | null; state: string | null; backups: Data[]; full: boolean; misdescribed: boolean }

interface Runner {
  serving: boolean;
  /** 从主那里跟数据、或者没有主：跟的是谁 */
  following: string | null;
  status(requester: string, now: number): NodeStatus;
  observe(status: NodeStatus, serving: boolean, now: number, askedAt: number): void;
  /** 问完一轮之后的决定；返回要做的事 */
  apply(now: number): { action: 'promote' } | { action: 'demote'; leader: string } | null;
  promoted(ok: boolean, now: number): void;
  /** 跟 from 对齐了一轮；false = 备份做不成，没有覆盖本机的 */
  sync(from: NodeStatus, data: Data, now: number): boolean;
  /** 有节点来取清单 */
  pulled(): void;
  /** 正常停服务 */
  stop(): void;
  /** 定时器响了：每 pollMs 一次，不管上一轮问完没有 */
  beat(now: number): void;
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
  stop() {}
  beat() {}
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
    // 回退之前新版写的来历还在，说的却不是这份数据了
    this.#disk.misdescribed = !!JSON.parse(this.#disk.state ?? '{}').history;
    return true;
  }
}

class NewRunner implements Runner {
  readonly #e: Election;
  readonly #disk: Disk;
  #now: number;

  constructor(cfg: ClusterConfig, disk: Disk, now: number) {
    this.#disk = disk;
    this.#now = now;
    this.#e = new Election({
      cfg, now, state: parseState(disk.state && JSON.parse(disk.state), cfg.self), hasData: () => !!disk.data,
      save: (s: ClusterState) => { if (!disk.full) disk.state = JSON.stringify(s); return !disk.full; },
      stamp: () => ({ wall: this.#now, up: this.#now }),
    });
  }

  get serving() { return this.#e.role === 'leader' && this.#e.ready; }
  get following() { return this.#e.role === 'follower' ? this.#e.leader : null; }
  get lone() { return this.#e.lone; }
  get failed() { return this.#e.failed; }
  status(requester: string) { return this.#e.wire(requester); }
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
    this.#disk.misdescribed = false;
    this.#e.synced(from, from.term, now);
    return true;
  }
  pulled() { this.#e.pulled(); }
  stop() { this.#e.stop(); }
  beat(now: number) { this.#now = now; this.#e.beat(); }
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
  /** 这次接任之前没跟着谁 */
  booted: boolean;
  /** 这次接任时有跟随者还认它是主：算原来的主接着写，不算拿着旧数据 */
  attested: boolean;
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
  /** 每一任主：接任时手里是不是换主之前的旧数据（已经有别的节点接着这份数据往下写了，也没有跟随者还认它）；是不是刚启动就当的，不是从跟随者接的 */
  readonly reigns: Array<{ stale: boolean; booted: boolean }> = [{ stale: false, booted: false }];
  /** 当过主的里面有旧版节点，或刚从旧版升上来、还没同步过就接任的（数据有多新无从知道，或状态文件说的不是手里这份） */
  unmarkedLed = false;
  /** 上一次有节点停、起、接任成败，或网络变了 */
  #lastEvent = 0;
  /** 出现过旧版节点：旧版不报印记，跟随者手里比主新的那点数据认不出来，备份只查接任失败过的 */
  hadOld: boolean;
  problems: string[] = [];
  /** 有一次是一直等不到裁定、预告之后按排名让的，不比数据 */
  byRank = false;
  /** 没和每台核对过就碰到旧版的主、让给了它的：谁，那时手里的数据（docs/multi-relay.md 第 3 节：分不清那台是不是正当接过班） */
  readonly loneToOld: Array<{ id: string; data: Data }> = [];
  demotions: Array<{ at: number; from: string; to: string; old: boolean }> = [];
  readonly log: string[] = [];

  constructor(o: Options) {
    this.random = rng(o.seed);
    this.hadOld = o.oldNodes.includes(true);
    const ids = o.oldNodes.map((_, i) => String.fromCharCode(97 + i));
    this.net = ids.map(() => 0);
    this.nodes = ids.map((id, i) => ({
      id, old: o.oldNodes[i]!, disk: { data: null, state: null, backups: [], full: false, misdescribed: false }, run: null, bootAt: this.now, nextTick: 0, applyAt: 0, askedAt: 0, answers: [], exitAt: 0, beatAt: 0, booted: false, attested: false, readyAt: 0,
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
  /** a 问得到 b */
  linked(a: Node, b: Node) { return this.net[this.nodes.indexOf(a)] === this.net[this.nodes.indexOf(b)] && !this.blocked.has(`${a.id}>${b.id}`); }
  serving(): Node[] { return this.nodes.filter((n) => n.run?.serving && !n.exitAt); }
  node(id: string): Node { return this.nodes.find((n) => n.id === id)!; }

  down(n: Node, bootIn: number, why: string) {
    if (n.run?.serving && why !== '让位') this.crashes++;
    if (why === '重启' || why === '升级' || why === '回退') n.run?.stop();
    this.say(`${n.id} 停（${why}），${(bootIn / 1000).toFixed(1)}s 后起来`);
    n.run = null;
    n.readyAt = n.applyAt = n.exitAt = 0;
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
    n.answers = [];
    n.askedAt = this.now;
    n.sawHealthy = false;
    for (const p of this.nodes) {
      if (p === n || !p.run || !this.linked(n, p)) continue;
      n.sawHealthy ||= !!p.disk.data && !(p.run instanceof NewRunner && p.run.failed);
      n.answers.push([p.run.status(n.id, this.now), p.run.serving]);
    }
    // 有一台答得慢，这一轮就都晚用上：最多两次请求各等 2 秒（有连不上的才会等满）
    const cutOff = this.nodes.some((p) => p !== n && !this.linked(n, p));
    n.applyAt = this.now + (this.random() < 0.05 ? this.int(5, cutOff ? 40 : 20) : this.int(0, 3)) * STEP;
  }

  #apply(n: Node) {
    n.applyAt = 0;
    const run = n.run!;
    for (const [status, serving] of n.answers) run.observe(status, serving, this.now, n.askedAt);
    const failed = run instanceof NewRunner && run.failed;
    const leaving = this.nodes.some((p) => run.status(p.id, this.now).leaving);
    const following = run.following;
    const lone = run instanceof NewRunner && run.lone;
    const d = run.apply(this.now);
    if (d?.action === 'promote') {
      if (failed && n.sawHealthy) this.bad(`R3 ${n.id} 上次接任失败，能接任的节点就在旁边，还没同步过又去接任`);
      this.say(`${n.id} 接任`);
      n.booted = !following;
      n.attested = this.nodes.some((o) => o !== n && o.run?.following === n.id && this.linked(n, o));
      n.readyAt = this.now + n.slowMs + this.int(5, 20) * STEP;
    } else if (d?.action === 'demote') {
      this.say(`${n.id} 让位给 ${d.leader}`);
      this.byRank ||= leaving;
      if (lone && this.node(d.leader).old) this.loneToOld.push({ id: n.id, data: n.disk.data! });
      const back = this.demotions.find((x) => x.from === d.leader && x.to === n.id && this.now - x.at < FAILOVER);
      // 那台让位之后换成了旧版的不算：旧版不记得自己让过位，看不出来
      if (back && back.old === this.node(d.leader).old) this.bad(`R4 ${n.id} 和 ${d.leader} 互相让位`);
      this.demotions.push({ at: this.now, from: n.id, to: d.leader, old: n.old });
      n.exitAt = this.now + EXIT;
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
    l.run.pulled();
    if (!n.run!.sync(from, after, this.now)) return;
    n.broken = false;
    if (before) {
      const lost = exclusive(before, after);
      // 关着的机器上的那一份不算：它可能再也不回来
      const holders = failed ? [n] : this.nodes;
      const kept = holders.some((h) => [...h.disk.backups, ...(h !== n && h.run && h.disk.data ? [h.disk.data] : [])].some((d) => exclusive(before, d) <= UNSEEN));
      // 主失联前最后几秒没同步到是写明的代价；更多的就必须还留在某台的数据或备份里，接任失败过的那台必须自己先备份
      if (!n.old && lost > UNSEEN && !kept && (failed || !this.hadOld)) this.bad(`R3 ${n.id} 的 ${lost} ms 写入被 ${leader} 的数据盖掉，没有备份`);
    }
  }

  step() {
    this.now += STEP;
    for (const n of this.nodes) {
      if (!n.run) { if (this.now >= n.bootAt) this.#boot(n); continue; }
      if (n.exitAt) { if (this.now >= n.exitAt) this.down(n, RESPAWN - EXIT, '让位'); continue; }
      if (this.now >= n.beatAt) { n.beatAt = this.now + POLL; n.run.beat(this.now); }
      if (n.run.serving) {
        const last = n.disk.data!.at(-1)!;
        n.disk.data = [...n.disk.data!.slice(0, -1), { lead: last.lead, ms: last.ms + STEP }];
      }
      if (n.readyAt) {
        if (this.now < n.readyAt) continue;
        n.readyAt = 0;
        const unmarked = n.old || n.disk.misdescribed || JSON.parse(n.disk.state!).history?.some((h: { old?: true; cold?: true }) => h.old && h.cold);
        const bad = n.broken || n.disk.full;
        n.run.promoted(!bad, this.now);
        if (bad) {
          this.failures++;
          this.say(`${n.id} 接任失败`);
          if (!n.old) this.down(n, RESPAWN, '接任失败');
          continue;
        }
        n.lead = ++this.leads;
        this.reigns.push({ booted: n.booted, stale: !n.attested && this.nodes.some((o) => o !== n && o.disk.data && replaced(n.disk.data!, o.disk.data)) });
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
  heal() { this.net = this.nodes.map(() => 0); this.blocked.clear(); this.say('网络全通'); }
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
export function cluster(o: Options, first = 0): Sim {
  const sim = new Sim(o);
  sim.nodes[first]!.disk.data = [{ lead: 0, ms: 60_000 }];
  sim.settle(120_000);
  sim.run(sim.int(0, 60) * 1000);
  return sim;
}

/** 随机出一阵事：崩溃、长短不一的停机、网络隔开与恢复、慢启动、接任失败。 */
export function chaos(sim: Sim, events: number, upgrades = false) {
  for (let i = 0; i < events; i++) {
    const n = sim.nodes[sim.int(0, sim.nodes.length)]!;
    const r = sim.random();
    if (upgrades && r < 0.15 && sim.up(n)) { n.old = !n.old; sim.hadOld = true; n.broken = n.disk.full = false; sim.down(n, sim.int(2, 20) * 1000, n.old ? '回退到旧版' : '升级到新版'); }
    else if (r < 0.3 && sim.up(n)) sim.down(n, sim.random() < 0.5 ? RESPAWN : sim.int(1, 120) * 1000, sim.random() < 0.3 ? '重启' : '崩溃');
    else if (r < 0.4) for (const each of sim.nodes) { if (sim.up(each)) sim.down(each, RESPAWN + sim.int(0, 60) * STEP, '断电'); }
    else if (r < 0.65) sim.split();
    else if (r < 0.85) sim.heal();
    // 旧版接任失败后会一直报自己是主，谁也救不了，单独一条用例说明
    else if (r < 0.91 && !n.old) { n.broken = true; sim.say(`${n.id} 此后接任会失败`); }
    else if (r < 0.95) { const p = sim.nodes[sim.int(0, sim.nodes.length)]!; if (p !== n) { sim.blocked.add(`${n.id}>${p.id}`); sim.say(`${n.id} 问不到 ${p.id}`); } }
    else if (r < 0.965 && !n.old) { n.disk.full = true; sim.say(`${n.id} 磁盘满了`); }
    else { n.slowMs = sim.int(0, 12) * 1000; sim.say(`${n.id} 起得慢 ${n.slowMs}`); }
    sim.run(sim.int(1, 45) * 1000);
  }
}

/**
 * 按写入的内容核对该不该留下 kept（不看印记）。lost 是另一台手里的，before 是收尾之前每一任各写了多久：之后写的不算 kept 的分量。
 * 每条都是 docs/multi-relay.md 第 3 节写明的取舍，超出来的才是错：
 *   - kept 是从换主之前的旧数据写起来的、另一边不是：另一边写得不到它的一半才行；
 *   - lost 是原来那任主没停过、接着写的：kept 写得有它的两倍久才行；
 *   - 其余的（两边都是正当接任，或原来的主中间停过）：最多差四倍。
 * 有过只有一个方向连得上、按排名让的就不比了。
 */
function wrong(sim: Sim, lost: Data, kept: Data, before: ReadonlyMap<number, number>): string | null {
  if (sim.byRank) return null;
  const then = kept.flatMap(({ lead, ms }) => (before.has(lead) ? [{ lead, ms: Math.min(ms, before.get(lead)!) }] : []));
  let i = 0;
  while (i < lost.length && i < then.length && lost[i]!.lead === then[i]!.lead && lost[i]!.ms === then[i]!.ms) i++;
  const same = lost[i]?.lead === then[i]?.lead;
  const more = same ? (lost[i]?.ms ?? 0) - (then[i]?.ms ?? 0) : 0;
  const theirs = exclusive(lost, then);
  const own = exclusive(then, lost);
  const first = then[same ? i + 1 : i];
  const rival = lost[same ? i + 1 : i];
  // 原来的主停一次少写的那一段，分量翻倍；另外，发现那台主更旧到自己接任之间，它还在往下写
  const slack = ISOLATED + 2 * FAILOVER + 2 * POLL * sim.crashes;
  if (Math.abs(more) <= 1.5 * FAILOVER && first && sim.reigns[first.lead]!.stale && !(rival && sim.reigns[rival.lead]!.booted) && theirs > own / 2 + slack) return `旧数据写了 ${own} ms，盖掉了 ${theirs} ms`;
  if (more > 1.5 * FAILOVER && own < 2 * more - slack) return `原来的主接着写了 ${more} ms，被写了 ${own} ms 的盖掉`;
  if (theirs > 4 * own + slack) return `写了 ${own} ms 的盖掉了 ${theirs} ms`;
  return null;
}

const reignsOf = (n: Node): string[] => ((n.disk.state && JSON.parse(n.disk.state).history) || []).map((r: { id: string }) => r.id);

/** 收尾：网络恢复、都起来、坏的修好，看最后留下谁、该不该留它。 */
export function finish(sim: Sim, whose: (n: Node) => boolean = () => true): { leader: Node | null; wrong: string[] } {
  sim.heal();
  // 接任失败过的不接任，它的数据只能留在备份里（#sync 里查）；刚从旧版升上来、还没同步过的只有届数，排在有来历的后面
  const had = sim.nodes.filter((n) => n.disk.data && whose(n) && !n.broken && !n.disk.full && !(!n.old && n.disk.state && JSON.parse(n.disk.state).strikes >= 2)).map((n) => ({ id: n.id, data: n.disk.data!, reigns: reignsOf(n), bare: !n.old && !reignsOf(n).length }));
  for (const n of sim.nodes) { n.broken = n.disk.full = false; if (!n.run) n.bootAt = Math.min(n.bootAt, sim.now + RESPAWN); }
  const before = new Map<number, number>();
  for (const n of sim.nodes) for (const w of n.disk.data ?? []) before.set(w.lead, Math.max(w.ms, before.get(w.lead) ?? 0));
  const leader = sim.settle(180_000);
  if (!leader) return { leader, wrong: [] };
  const kept = reignsOf(leader);
  const judged = had.filter(({ id, data, reigns, bare }) =>
    !bare && !sim.loneToOld.some((x) => x.id === id && x.data.some((d) => d.lead === data.at(-1)!.lead))
    // 来历里没有共同的一任（经过旧版主）：按届数比，不看写了多久
    && !(reigns.length && kept.length && !reigns.some((r) => kept.includes(r))));
  return { leader, wrong: judged.flatMap(({ id, data }) => { const w = wrong(sim, data, leader.disk.data!, before); return w ? [`R1 ${id} 的数据输给 ${leader.id}：${w}`] : []; }) };
}

type Mode = 'new' | 'mixed' | 'rolling' | 'old';

export function* runs(mode: Mode, seeds: number, first = 1): Generator<{ sim: Sim; seed: number }> {
  for (let seed = first; seed <= (REPLAY ? 1e6 : seeds * RUNS); seed++) {
    if (REPLAY && REPLAY !== `${mode}:${seed}`) continue;
    const pick = rng(seed * 7919);
    const oldNodes = Array.from({ length: 2 + Math.floor(pick() * 4) }, () => mode === 'old' || (mode !== 'new' && pick() < 0.5));
    if (mode === 'mixed') oldNodes[0] = !oldNodes[1];
    yield { sim: cluster({ oldNodes, seed }), seed };
  }
}

export function report(sim: Sim, mode: Mode, seed: number): string {
  return `${mode}:${seed}（${sim.nodes.map((n) => `${n.id}${n.old ? ' 旧' : ' 新'}`).join('，')}）\n${[...sim.problems, ...sim.log].join('\n')}`;
}

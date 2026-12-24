// packages/server/cluster-state.mts
// 多入口 relay（docs/multi-relay.md 第 3 节）：一个节点的选主状态，和它存在 cluster-state.json 里的部分。
//
// 判断规则在 cluster-election.mts（纯函数）；这里管状态怎么变：角色、数据的来历、接任失败的记号、对外怎么报。
// 不碰网络、文件和定时器，时间由调用方传进来（单调时钟的毫秒数），所以 cluster.mts 和
// tests/cluster-simulation.test.mts 用的是同一份代码。
import crypto from 'node:crypto';
import type { ClusterConfig } from './cluster-config.mts';
import { rankOf } from './cluster-config.mts';
import type { History, Reign } from './cluster-history.mts';
import { append, compareHistory, losesWrites, MAX_REIGNS, oldReignId } from './cluster-history.mts';
import type { Decision, NodeStatus, PeerView, Role, SelfState } from './cluster-election.mts';
import { blockers, decide, isHealthy, isLone, isOld, isResuming, isSuccessor, liveHistory, quickRestartMs, reachablePeers } from './cluster-election.mts';

/** 本机的两种时钟（毫秒）：系统时间，和开机以来多久。 */
export interface Stamp { wall: number; up: number }
/** 当主时某一刻的时钟，和那时哪一任写了多久。 */
export interface Led extends Stamp { reign: string; ms: number }

/**
 * 要落盘的状态（cluster-store.mts）；led 单独一个文件，其余是 cluster-state.json 的内容。旧版只读写 term：回退到旧版时其余几项被丢掉，再升级回来按「只有 term」处理（parseState）。
 */
export interface ClusterState {
  term: number;
  history: History;
  /**
   * 接任没成的记分：起 relay 之前先加 1，起好了清零；抛错再加 1。满 2 分（FAILED）算失败过，不再参加接任，同步过另一台主的数据后清零。
   * 所以起到一半进程没了（断电、内存不够）可以再试一次，抛错或连着两次没起来就算失败。
   */
  strikes: number;
  /**
   * 不是比数据、而是按排名让的位（对方是旧版，或它看不到自己），或正被另一台主的数据覆盖：按最旧的算，免得又冒出来抢。
   * 同步过或自己又当了主才清掉。
   */
  yielded: boolean;
  /**
   * 比过数据、更旧而让的位：在服务的主不再去挑战（三份数据两两比可能绕成圈，会轮流让位停不下来），没有主时照实参加比较：
   * 赢的那台又没了的话，这份不一定比别的旧。清掉的时机同 yielded。
   */
  lost: boolean;
  /** 现在这份数据已经备份好：不用再备份。 */
  saved: boolean;
  /** 当主时每 pollMs 记下本机的时钟，和那时最后一任写了多久：重启时知道停了多久、停之前写到哪。 */
  led?: Led;
}

const FAILED = 2;

const count = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

function parseReign(raw: unknown): Reign | null {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.by !== 'string' || !count(r.term) || !count(r.ms)) return null;
  return {
    id: r.id, by: r.by, term: r.term, ms: r.ms, ...(r.old === true && { old: true }), ...(r.cold === true && { cold: true }),
    ...(!!r.with && typeof r.with === 'object' && { with: Object.fromEntries(Object.entries(r.with).filter(([, at]) => count(at))) }),
  };
}

/** raw 是 cluster-state.json 解析出来的内容加上 led，没有这个文件传 null。 */
export function parseState(raw: unknown, self: string): ClusterState {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const term = Number.isSafeInteger(r.term) && (r.term as number) >= 0 ? r.term as number : 0;
  const reigns = Array.isArray(r.history) ? r.history.map(parseReign) : [null];
  const history: History = reigns.every((x) => x !== null) ? reigns.slice(-MAX_REIGNS)
    // 只有届数（旧版写的，或第一次以集群方式启动）：先当自己是那一任的主，没核对过。旧版一试着接任届数就加一，单看它证明不了什么；
    // 别的节点的来历里有这一任（#recognise）才算数。从没当过主也没跟过（0）的是原来的单机 relay，数据就是自己的
    : [{ id: oldReignId(self, term), by: self, term, ms: 0, old: true, ...(term > 0 && { cold: true }) }];
  const led = (r.led && typeof r.led === 'object' ? r.led : {}) as Record<string, unknown>;
  return {
    term, history, strikes: count(r.strikes) ? r.strikes : 0, yielded: r.yielded === true, lost: r.lost === true, saved: r.saved === true,
    ...(typeof led.reign === 'string' && count(led.wall) && count(led.up) && count(led.ms) && { led: { reign: led.reign, wall: led.wall, up: led.up, ms: led.ms } }),
  };
}

export interface ElectionOptions {
  cfg: ClusterConfig;
  state: ClusterState;
  /** 数据目录里有没有 users.db */
  hasData: () => boolean;
  /** 落盘，写成了没有。写不进去（磁盘满）不能挡住选主，所以不抛 */
  save: (state: ClusterState) => boolean;
  /** 本机此刻的时钟 */
  stamp: () => Stamp;
  now: number;
}

export class Election {
  readonly #cfg: ClusterConfig;
  readonly #hasData: () => boolean;
  readonly #save: (state: ClusterState) => boolean;
  readonly #stamp: () => Stamp;
  readonly #peers = new Map<string, PeerView>();
  /** 旧版节点报自己是主、却对请求回 503：从什么时候开始的 */
  readonly #unserving = new Map<string, number>();
  /** 旧版节点 → 上一次看到它和自己跟同一台主（或跟着自己）：那时自己这份数据的最后一任，和时刻 */
  readonly #kin = new Map<string, { reign: string; at: number }>();
  /** 正跟着的旧版主是从自己跟的上一台主那里正当接任的（#kin），它的数据接在自己的后面 */
  #heir = false;
  #state: ClusterState;
  #role: Role = 'candidate';
  #leader: string | null = null;
  /** 当主：relay 起好了，在服务 */
  #ready = false;
  /** 当主时停得久到别人可能已经换了主：重新问过一轮之前不算在服务，也不说自己是主 */
  #doubt = false;
  /** 上一次被挂起后醒来的时刻：在这之前问的，答的是停下之前的状态 */
  #resumedAt = -Infinity;
  /** 跟随：和现在（或刚失联）的这台主同步过 */
  #fresh = false;
  /** 上次停下时自己是主，只停了一下（quickRestartMs） */
  #quick: boolean;
  /** 这次接任之后来历怎么记：接着自己那一任，还是新的一任；新的一任有没有别的节点作证 */
  #reign: 'same' | 'next' | 'cold' = 'cold';
  #bootAt: number;
  #leaderSeenAt: number;
  #healthyAt: number;
  /** 正等着旧版节点先接任：对外报 hasData = false，免得它反过来等自己 */
  #deferring = false;
  /** 核对过、可以让它看到自己是主的节点 */
  readonly #cleared = new Set<string>();
  /** 这次当主有没有领过届数：一个节点都没联系上时不领 */
  #numbered = false;
  /** 上次落盘之后又当了多久的主 */
  #unsaved = 0;
  #countedAt = 0;
  #servingSince = 0;
  /** 已经决定让位，进程就要退出 */
  #leaving = false;
  /** 跟着旧版主：上一次同步完的时刻 */
  #syncedAt = 0;
  /** 裁定过要让位的主 → 上一次看到它还是主的时刻 */
  readonly #held = new Map<string, number>();
  #over: readonly string[] = [];
  /** 更靠前的那台主：是谁、从什么时候起一直看得到、从什么时候起预告让位给它 */
  #rival: { id: string; since: number; leavingSince: number | null } | null = null;

  constructor(opts: ElectionOptions) {
    this.#cfg = opts.cfg;
    this.#state = opts.state;
    this.#hasData = opts.hasData;
    this.#save = opts.save;
    this.#stamp = opts.stamp;
    this.#bootAt = this.#leaderSeenAt = this.#healthyAt = opts.now;
    this.#quick = this.#pickUp();
  }

  get role(): Role { return this.#role; }
  get leader(): string | null { return this.#leader; }
  /** 当主：起好了，在服务 */
  get ready(): boolean { return this.#ready && !this.#doubt; }
  /** 当着主，数据还没和每台核对过。 */
  get lone(): boolean { return this.#role === 'leader' && isLone(this.#state.history); }
  /** 当着主，数据还没和这几台核对过。 */
  get unchecked(): string[] { return this.lone ? this.#cfg.nodes.map((n) => n.id).filter((id) => id !== this.#cfg.self && !this.#cleared.has(id)) : []; }
  get term(): number { return this.#state.term; }
  /** 上次接任失败了（没有时是 0）；数字越大失败得越多。 */
  get failed(): number { return this.#state.strikes >= FAILED ? this.#state.strikes : 0; }
  get state(): ClusterState { return this.#state; }
  peer(id: string): PeerView | undefined { return this.#peers.get(id); }

  get #last(): Reign | undefined { return this.#state.history.at(-1); }

  #put(patch: Partial<ClusterState>): boolean {
    this.#state = { ...this.#state, ...patch };
    return this.#save(this.#state);
  }

  /** 最后一段改成这样。 */
  #ended(patch: Partial<Reign>): History {
    return [...this.#state.history.slice(0, -1), { ...this.#last!, ...patch }];
  }

  /**
   * 重启之前自己是主：最后一任补上停之前写到的（平时每 failoverMs 才记进来历）。返回是不是数据都核对过、而且只停了一下。
   */
  #pickUp(): boolean {
    const { led, saved, yielded, lost, history } = this.#state;
    if (!led || this.#last?.id !== led.reign) return false;
    this.#state = { ...this.#state, history: this.#ended({ ms: Math.max(this.#last.ms, led.ms) }) };
    return !isLone(history) && !saved && !yielded && !lost && this.#away() < quickRestartMs(this.#cfg);
  }

  /**
   * 从上次当主到现在停了多久。两种时钟都要对得上，按大的算：开机时系统时间可能还停在上次关机，
   * 而机器重启过的话开机以来的时长会变小；有一种倒退了就是说不准。
   */
  #away(): number {
    const now = this.#stamp();
    const gaps = [now.wall - this.#state.led!.wall, now.up - this.#state.led!.up];
    return Math.min(...gaps) < 0 ? Infinity : Math.max(...gaps);
  }

  /** 此刻的时钟和写到哪。 */
  #led(): Led {
    return { ...this.#stamp(), reign: this.#last!.id, ms: this.#last!.ms + this.#unsaved };
  }

  // ── 别的节点 ────────────────────────────────────────────────────────────

  /**
   * 一个节点答了状态；askedAt 是发出请求的时刻。serving 只对旧版主有意义：它一开始接任就报自己是主，起不来也一直这么报，
   * 所以另外问一次它是不是真的在服务；不在服务的按「正在接任」看，拖过 isolatedMs 就当它接任不了。
   * 跟着这样一台主的旧版节点看不出来、不会去接任，也不用等它们。
   */
  observe(status: NodeStatus, serving: boolean, now: number, askedAt: number): void {
    if (askedAt < this.#resumedAt) return;
    let seen = status;
    if (status.role === 'leader' && isOld(status) && !serving) {
      const since = this.#unserving.get(status.id) ?? now;
      this.#unserving.set(status.id, since);
      const starting = now - since < this.#cfg.isolatedMs;
      seen = { ...status, role: 'candidate', leader: null, hasData: starting, promoting: starting };
    } else {
      this.#unserving.delete(status.id);
      const stuck = isOld(status) && status.role === 'follower' ? this.#unserving.get(status.leader ?? '') : undefined;
      if (stuck !== undefined && now - stuck >= this.#cfg.isolatedMs) seen = { ...status, hasData: false };
    }
    if (isOld(status) && status.role === 'follower' && status.leader === this.#leader && this.#last && (this.#ready || this.#fresh)) this.#kin.set(status.id, { reign: this.#last.id, at: now });
    this.#peers.set(status.id, { status: seen, seenAt: now, askedAt });
  }

  /**
   * 要不要告诉 id「你的数据我比过了」：它在当主，还没问到过自己，数据不比自己的旧。它问得到自己的话用不着这句；
   * 问不到的（防火墙只放行一个方向）没有这句就永远不让自己跟。自己的更新就不说，两边照旧各当各的。
   */
  accepts(id: string, now: number): boolean {
    const status = reachablePeers(this.#cfg, this.#peers, now).find((p) => p.id === id);
    return !!status?.unchecked && compareHistory(liveHistory(status), this.#claim() ?? [], this.#cfg) >= 0;
  }

  /** id 说它比过了：和自己问过它一样，可以让它看到自己是主。 */
  accepted(id: string): void {
    if (this.#role === 'leader' && this.ready) this.#cleared.add(id);
  }

  /** id 来取清单了：记在这一任里。 */
  pulled(id: string): void {
    const last = this.#last!;
    if (last.with?.[id] === undefined) this.#put({ history: this.#ended({ with: { ...last.with, [id]: last.ms + this.#unsaved } }) });
  }

  /** 移出节点表的不再算数。 */
  forget(keep: (id: string) => boolean): void {
    for (const id of this.#peers.keys()) if (!keep(id)) this.#peers.delete(id);
  }

  /**
   * 进程被挂起过 gap 毫秒（笔记本睡眠、卡住；系统时间往前跳了也分不出来）：手里的状态都作废，和刚启动一样重新看一遍。
   * 当着主、又久到别人可能已经换了主的，先停下服务，问完一轮再说（#recheck）。
   */
  resumed(now: number, gap: number): void {
    this.#peers.clear();
    this.#kin.clear();
    this.#heir = false;
    this.#bootAt = this.#healthyAt = this.#resumedAt = now;
    this.#rival = null;
    this.#held.clear();
    this.#quick = this.#fresh = false;
    if (this.#role !== 'leader') { this.#role = 'candidate'; this.#leader = null; return; }
    this.#countedAt = now;
    if (gap < quickRestartMs(this.#cfg) || !this.#ready) return;
    this.#persistServed();
    this.#cleared.clear();
    this.#doubt = true;
  }

  /** 醒来后问完了一轮：还有跟随者认自己、也没有另外的主，就是没换过，接着自己那一任；否则和没人作证的启动一样算。 */
  #recheck(alive: NodeStatus[]): void {
    this.#doubt = false;
    if (isResuming(this.#cfg, this.#state, alive) && !alive.some((p) => p.role === 'leader')) return;
    this.#persistServed();
    this.#reign = this.#coldReign();
    this.#begin();
  }

  // ── 每轮一次 ────────────────────────────────────────────────────────────

  /** 问完一轮状态后调（问到一半被挂起过的那一轮不算）。跟随、继续当主在这里就生效；promote / demote 要做的事多，由调用方接着做。 */
  step(now: number): Decision {
    const alive = reachablePeers(this.#cfg, this.#peers, now);
    if (alive.some(isHealthy)) this.#healthyAt = now;
    this.#count(now);
    if (this.#doubt) {
      // 有节点正在接任：等它见分晓，这期间不服务，免得写了又作废
      if (alive.some((p) => p.promoting)) return { action: 'stay' };
      this.#recheck(alive);
    }
    this.#recognise(alive);
    this.#watchRivals(alive, now);
    const self = this.#self();
    const d = decide(this.#cfg, self, this.#peers, now);
    if (d.action === 'follow') this.#heir = self.kin.has(d.leader);
    this.#deferring = this.#role !== 'leader' && !!self.history && this.#waitsForOld(self, alive);
    if (d.action === 'stay' || d.action === 'follow') this.#leaderSeenAt = now;
    if (d.action === 'follow') { this.#role = 'follower'; this.#leader = d.leader; this.#fresh = this.#quick = false; }
    if (d.action === 'stay' && this.#role === 'leader') {
      this.#over = d.over ?? [];
      for (const id of this.#over) this.#held.set(id, now);
      for (const p of alive) this.#cleared.add(p.id);
      if (!alive.some((p) => p.role === 'leader' || p.promoting)) this.#vouch();
      this.#number(alive);
    }
    return d;
  }

  #self(): SelfState {
    // 主失联的时候它还跟着才算：早就离线的，手里是旧的一份
    const recent = this.#leaderSeenAt - this.#cfg.failoverMs;
    const kin = new Set([...this.#kin].filter(([, k]) => k.reign === this.#last?.id && k.at >= recent).map(([id]) => id));
    return {
      role: this.#role, leader: this.#leader, bootAt: this.#bootAt, leaderSeenAt: this.#leaderSeenAt, history: this.#claim(), lost: this.#state.lost,
      failed: this.failed, healthyAt: this.#healthyAt, fresh: this.#fresh, quick: this.#quick, kin,
      servingSince: this.#servingSince, cleared: this.#cleared, held: new Set(this.#held.keys()), leavingSince: this.#rival?.leavingSince ?? null,
    };
  }

  /** 等的都是旧版节点，或等的那台新版节点自己也在等旧版的：让旧版的先来。 */
  #waitsForOld(self: SelfState, alive: NodeStatus[]): boolean {
    const { ahead, old } = blockers(this.#cfg, self, alive);
    return ahead ? !ahead.hasData : old.length > 0;
  }

  /** 另外几台主：裁定过的记到它不再当主、或很久没见；更靠前的那台等不到它裁定时开始预告让位。 */
  #watchRivals(alive: NodeStatus[], now: number): void {
    for (const [id, seenAt] of this.#held) {
      const p = this.#peers.get(id);
      if (alive.some((x) => x.id === id)) { if (p!.status.role === 'leader') this.#held.set(id, now); else this.#held.delete(id); }
      // 裁定最多对外报到它失联为止，对方只认 failoverMs 之内问来的裁定：再过这么久它就不会凭旧的裁定让位了
      else if (now - seenAt >= 3 * this.#cfg.failoverMs) this.#held.delete(id);
    }
    const rank = (id: string) => rankOf(this.#cfg, id);
    const above = alive.filter((p) => p.role === 'leader' && rank(p.id) < rank(this.#cfg.self)).sort((a, b) => rank(a.id) - rank(b.id))[0];
    if (this.#role !== 'leader' || !above) { this.#rival = null; return; }
    if (this.#rival?.id !== above.id) this.#rival = { id: above.id, since: now, leavingSince: null };
    if (now - this.#rival.since >= this.#cfg.isolatedMs) this.#rival.leavingSince ??= now;
  }

  /** 节点表里每台都核对过、没有另外的主或正在接任的：这份数据就是最新的，不再是没人作证的。 */
  #vouch(): void {
    if (!isLone(this.#state.history) || !this.#cfg.nodes.every((n) => n.id === this.#cfg.self || this.#cleared.has(n.id))) return;
    this.#put({ history: this.#state.history.map(({ cold: _, ...r }) => r) });
  }

  /**
   * 拿来和别的节点比的来历；没有数据、或本节点不在节点表里（被移出的开发机永远不接任）是 null，yielded 的按最旧的算。
   */
  #claim(): History | null {
    if (rankOf(this.#cfg, this.#cfg.self) < 0) return null;
    if (this.#role === 'leader') return this.#ready ? this.#ended({ ms: this.#last!.ms + this.#unsaved }) : this.#state.history;
    if (!this.#hasData()) return null;
    // 正要退出的也按最旧的算：和留下的那台只差一点时，它最后落盘的零头会让对方以为自己更旧、反过来让位
    return this.#state.yielded || this.#leaving ? [] : this.#state.history;
  }

  /**
   * 从旧版升上来、只知道届数：别的节点的来历里有自己这一任，或有旧版跟随者还认自己是这一届的主，说明那一任主确实是自己。
   * 接上它们那边更早的来历。自己升级之后写的（后面的几段）不动。同步过另一台主之后就没有这一段了。
   */
  #recognise(alive: NodeStatus[]): void {
    const [root, ...rest] = this.#state.history;
    const self = this.#cfg.self;
    if (!root?.old || !root.cold || root.by !== self) return;
    const proof = alive.map((p) => p.history ?? []).find((h) => h.some((r) => r.by === self && r.term === root.term));
    if (proof) {
      const known = proof.slice(0, proof.findIndex((r) => r.by === self && r.term === root.term) + 1);
      this.#put({ history: [...known, ...rest].slice(-MAX_REIGNS) });
    } else if (alive.some((p) => isOld(p) && p.role === 'follower' && p.leader === self && p.term === root.term)) {
      const { cold: _, ...known } = root;
      this.#put({ history: [known, ...rest] });
    }
  }

  // ── 跟随 ────────────────────────────────────────────────────────────────

  /**
   * 旧版主的数据的来历：它不报，只能推。它就是最后那一任的主（重启过），或见过它和自己跟同一台主：接在自己的后面；
   * 别的新版节点知道它这一任是从哪来的：用它的；都不是：来历不明，从它这一任算起。
   */
  #lineOf(from: NodeStatus): { history: History; known: boolean } {
    const id = oldReignId(from.id, from.term);
    const { history, yielded } = this.#state;
    const reign: Reign = { id, by: from.id, term: from.term, ms: 0, old: true };
    if (!yielded) {
      if (this.#last?.id === id) return { history, known: true };
      if (this.#last && (this.#last.by === from.id || (this.#heir && this.#leader === from.id))) return { history: append(history, reign), known: true };
    }
    for (const { status } of this.#peers.values()) {
      const at = status.history?.findIndex((r) => r.id === id) ?? -1;
      if (at > 0) return { history: status.history!.slice(0, at + 1), known: false };
    }
    return { history: [reign], known: false };
  }

  /** 同步这台主的数据之前要不要先备份本机的：自己当过主写下的、上次接任没载入成功的、让位时没备份成的、这台主没有的。 */
  needsBackup(from: NodeStatus): boolean {
    const { saved, yielded, history } = this.#state;
    if (saved || !this.#hasData()) return false;
    if (yielded || this.failed > 0 || this.#last?.by === this.#cfg.self) return true;
    if (!isOld(from)) return losesWrites(history, liveHistory(from));
    const line = this.#lineOf(from);
    return !line.known && losesWrites(history, line.history);
  }

  backedUp(): void {
    this.#put({ saved: true });
  }

  /** 要开始用这台主的数据覆盖本机的了。本机的已经另外备份的话，覆盖到一半的不再算是自己那一份。 */
  overwriting(): void {
    if (this.#state.saved && !this.#state.yielded) this.#put({ yielded: true });
  }

  /** 按 from 那份状态（同步开始之前取的）对齐了一轮数据：来历抄它的，接任失败的记号清掉。 */
  synced(from: NodeStatus, term: number, now: number): void {
    const s = this.#state;
    let history = from.history ?? this.#lineOf(from).history;
    if (isOld(from)) {
      // 旧版主不报写了多久：自己量，也看别的跟随者量到多少（自己可能来得晚）。攒够一步（failoverMs）才记
      const last = history.at(-1)!;
      const step = this.#fresh && now - this.#syncedAt >= this.#cfg.failoverMs;
      if (step || !this.#fresh) this.#syncedAt = now;
      const others = [...this.#peers.values()].map((p) => (p.status.fresh ? p.status.history?.find((r) => r.id === last.id)?.ms ?? 0 : 0));
      const ms = Math.max(last.ms + (step ? this.#cfg.failoverMs : 0), ...others);
      if (ms > last.ms) history = [...history.slice(0, -1), { ...last, ms }];
    }
    this.#fresh = true;
    this.#heir = false;
    const next: ClusterState = {
      term: Math.max(s.term, term, from.term), history, strikes: 0, yielded: false, lost: false, saved: false,
    };
    if (JSON.stringify(next) !== JSON.stringify(s)) { this.#state = next; this.#save(next); }
  }

  // ── 当主 ────────────────────────────────────────────────────────────────

  /**
   * 开始接任，返回能不能接着起 relay。先记一分再起：起到一半进程没了，重启后也知道上次没起来。
   * 这一下就记不下来（磁盘满）的话 relay 也起不来，当作这次接任已经失败。
   */
  promoting(now: number): boolean {
    const alive = reachablePeers(this.#cfg, this.#peers, now);
    const self = this.#self();
    if (isSuccessor(this.#cfg, self, alive)) this.#reign = this.#last?.by === this.#cfg.self && !this.#last.old ? 'same' : 'next';
    else this.#reign = this.#coldReign();
    if (!this.#put({ strikes: this.#state.strikes + 1 })) { this.promoteFailed(now); return false; }
    this.#cleared.clear();
    for (const p of alive) this.#cleared.add(p.id);
    this.#role = 'leader';
    this.#leader = this.#cfg.self;
    this.#ready = this.#deferring = this.#fresh = this.#quick = false;
    this.#held.clear();
    this.#over = [];
    this.#rival = null;
    return true;
  }

  /** 没人作证就当主。上次也是这样当的主、期间没有别的节点同步过：还是那一任，不另记。 */
  #coldReign(): 'same' | 'cold' {
    const last = this.#last;
    return last?.by === this.#cfg.self && last.cold && !last.old && !last.with ? 'same' : 'cold';
  }

  /** relay 起好了，开始服务。 */
  serving(now: number): void {
    this.#begin();
    this.#ready = true;
    this.#leaderSeenAt = this.#countedAt = this.#servingSince = now;
    this.#number(reachablePeers(this.#cfg, this.#peers, now));
  }

  /** 记下这一任。 */
  #begin(): void {
    const { history, term } = this.#state;
    const by = this.#cfg.self;
    const cold = this.#reign === 'cold';
    this.#unsaved = 0;
    if (this.#reign !== 'same') {
      // 届数等见到别的节点再领（#number）；在那之前沿用手里的
      const reign: Reign = { id: `${by}-${crypto.randomBytes(6).toString('hex')}`, by, term, ms: 0, ...(cold && { cold: true }) };
      this.#state = { ...this.#state, history: append(history, reign) };
    }
    this.#state = { ...this.#state, strikes: 0, yielded: false, lost: false, saved: false };
    this.#persistServed();
    this.#numbered = false;
  }

  /** 起不来：不再当主。 */
  promoteFailed(now: number): void {
    this.#put({ strikes: this.#state.strikes + 1 });
    this.#role = 'candidate';
    this.#leader = null;
    this.#fresh = this.#quick = false;
    this.#bootAt = this.#healthyAt = now;
  }

  /** 正常停服务：把还没落盘的当主时长写下；停在接任半途的不算失败。 */
  stop(): void {
    if (this.#role !== 'leader') return;
    if (this.#ready) this.#persistServed();
    else this.#put({ strikes: this.#state.strikes - 1 });
  }

  /** 决定让位给 leader：从这一刻起就不再报自己是主，进程退出之前来问的节点不能再凭它让位。 */
  demoted(leader: string, why: 'rank' | 'older' | 'stale'): void {
    this.#persistServed();
    const to = this.#peers.get(leader)!.status;
    this.#put(why === 'rank' || isOld(to) ? { yielded: true } : { lost: true });
    this.#leaving = true;
    this.#role = 'candidate';
    this.#leader = null;
    this.#ready = false;
  }

  /** 累计当主时长，每满一步（failoverMs）落盘一次；跟随者抄的是落盘的值，所以主自己手里的总不小于跟随者的。 */
  #count(now: number): void {
    if (this.#role !== 'leader' || !this.#ready) return;
    // 一轮隔得再久也只算 failoverMs：进程被挂起的时间没有在服务
    this.#unsaved += Math.min(now - this.#countedAt, this.#cfg.failoverMs);
    this.#countedAt = now;
    if (this.#unsaved >= this.#cfg.failoverMs) this.#persistServed();
  }

  /**
   * 当着主：每 pollMs 记一次本机的时钟和写到哪，不等那一轮问完。崩溃后隔十秒才拉起（systemd RestartSec=10），
   * 离别的节点来得及接任只差两三秒，记晚了就认不出自己只停了一下。
   */
  beat(): void {
    if (this.#role === 'leader' && this.#ready) this.#put({ led: this.#led() });
  }

  #persistServed(): void {
    this.#put({ history: this.#ended({ ms: this.#last!.ms + this.#unsaved }), led: this.#led() });
    this.#unsaved = 0;
  }

  /** 领届数：第一次有节点可说时；之后看到更大的届数（网络隔开时另一边当过主）也补上，免得旧版节点以为那边的数据更新。 */
  #number(alive: NodeStatus[]): void {
    if (!this.#ready || (this.lone && !this.#peers.size)) return;
    const others = [...this.#peers.values()].map((p) => p.status.term);
    if (this.#numbered && (alive.some((p) => p.role === 'leader') || Math.max(0, ...others) <= this.term)) return;
    const term = Math.max(this.term, ...others) + 1;
    this.#put({ term, history: this.#ended({ term }) });
    this.#numbered = true;
  }

  // ── 对外怎么报 ──────────────────────────────────────────────────────────

  /**
   * 对 requester 是不是以主的身份说话。没起好的不算；数据还没和每台核对过时只对核对过的节点算：
   * 先看清它是不是主、数据有没有更新，再让它看到自己是主（旧版主一看到排得更前的主就会让位）。
   */
  leads(requester: string): boolean {
    return this.#role === 'leader' && this.ready && (!isLone(this.#state.history) || this.#cleared.has(requester));
  }

  wire(requester: string): NodeStatus {
    const starting = this.#role === 'leader' && !this.#ready;
    // 正在接任的不算失败过：分已经先记上了，这一次还没见分晓
    const failed = starting ? 0 : this.failed;
    const leads = this.leads(requester);
    const claim = failed ? null : this.#claim();
    const leading = this.#role === 'leader';
    const leaving = this.#rival && this.#rival.leavingSince !== null ? this.#rival.id : null;
    return {
      id: this.#cfg.self,
      role: leading && !leads ? 'candidate' : this.#role,
      leader: leading && !leads ? null : this.#leader,
      term: this.#state.term,
      hasData: !!claim && !this.#deferring,
      history: claim && leading ? this.#state.history : claim,
      ...(leads && { served: this.#last!.ms + this.#unsaved }),
      ...(this.#fresh && { fresh: true }),
      ...(this.#state.lost && { lost: true }),
      ...(leads && this.#over.length && { over: [...this.#over] }),
      ...(leads && leaving && { leaving }),
      ...(leading && this.ready && !leads && { unchecked: true }),
      ...(starting && { promoting: true }),
      ...(failed && { failed }),
    };
  }
}

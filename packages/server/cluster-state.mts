// packages/server/cluster-state.mts
// 多入口 relay（docs/multi-relay.md 第 3 节）：一个节点的选主状态，和它存在 cluster-state.json 里的部分。
//
// 判断规则在 cluster-election.mts（纯函数）；这里管状态怎么变：角色、数据的印记、接任失败的记号、对外怎么报。
// 不碰网络、文件和定时器，时间由调用方传进来（单调时钟的毫秒数），所以 cluster.mts 和
// tests/cluster-simulation.test.mts 用的是同一份代码。
import type { ClusterConfig } from './cluster-config.mts';
import { rankOf } from './cluster-config.mts';
import type { Decision, Mark, NodeStatus, PeerView, Role } from './cluster-election.mts';
import { decide, isHealthy, isResuming, losesData, outranks, reachablePeers } from './cluster-election.mts';

/**
 * cluster-state.json 的内容。旧版只读写 term：回退到旧版时其余几项被丢掉，再升级回来按「只有 term」处理（parseState）。
 */
export interface ClusterState {
  term: number;
  mark: Mark;
  /**
   * 从旧版升上来时文件里的届数：这份数据是不是那一任主写的，单看自己这边证明不了（旧版一试着接任届数就加一）。
   * 别的节点能证明自己就是那一任主（#recognise），或者同步过另一台主之后，就没有这一项了。
   */
  unproven?: number;
  /**
   * 接任没成的记分：起 relay 之前先加 1，起好了清零；抛错再加 1。满 2 分（FAILED）算失败过，不再参加接任，同步过另一台主的数据后清零。
   * 所以起到一半进程没了（断电、内存不够）可以再试一次，抛错或连着两次没起来就算失败。
   */
  strikes: number;
  /** 现在这份数据已经备份好、等着被另一台主的数据覆盖：不用再备份，没有主时排在所有节点后面（#claim）。 */
  saved: boolean;
}

const FAILED = 2;

const count = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** raw 是 cluster-state.json 解析出来的内容，没有这个文件传 null。 */
export function parseState(raw: unknown, self: string): ClusterState {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const term = Number.isSafeInteger(r.term) && (r.term as number) >= 0 ? r.term as number : 0;
  const m = (r.mark && typeof r.mark === 'object' ? r.mark : {}) as Record<string, unknown>;
  const mark: Mark = count(m.term) && count(m.era) && count(m.served) && (m.by === null || typeof m.by === 'string')
    ? { term: m.term, by: m.by, era: m.era, served: m.served }
    // 旧版写的：数据是哪一任主的不知道。从没当过主也没跟过：原来的单机 relay，数据是自己的
    : { term, by: term ? null : self, era: 0, served: 0 };
  const unproven = 'mark' in r ? r.unproven : term || undefined;
  return { term, mark, ...(count(unproven) && { unproven }), strikes: count(r.strikes) ? r.strikes : 0, saved: r.saved === true };
}

export interface ElectionOptions {
  cfg: ClusterConfig;
  state: ClusterState;
  /** 数据目录里有没有 users.db */
  hasData: () => boolean;
  /** 写 cluster-state.json，写成了没有。写不进去（磁盘满）不能挡住选主，所以不抛 */
  save: (state: ClusterState) => boolean;
  now: number;
}

export class Election {
  readonly #cfg: ClusterConfig;
  readonly #hasData: () => boolean;
  readonly #save: (state: ClusterState) => boolean;
  readonly #peers = new Map<string, PeerView>();
  /** 旧版节点报自己是主、却对请求回 503：从什么时候开始的 */
  readonly #unserving = new Map<string, number>();
  #state: ClusterState;
  #role: Role = 'candidate';
  #leader: string | null = null;
  /** 当主：relay 起好了，在服务 */
  #ready = false;
  #bootAt: number;
  #leaderSeenAt: number;
  #healthyAt: number;
  /** 正等着排在自己前面的节点接任：对旧版节点报 hasData = false，免得它反过来等自己 */
  #deferring = false;
  /** 第一次和别的节点有来往（它答过话，或来问过状态） */
  #contactAt: number | null = null;
  #lone = false;
  /** lone 时核对过、可以让它看到自己是主的节点 */
  readonly #cleared = new Set<string>();
  /** 这次当主有没有领过届数：一个节点都没联系上时不领 */
  #numbered = false;
  #baseTerm = 0;
  /** 上次落盘之后又当了多久的主 */
  #unsaved = 0;
  #countedAt = 0;
  #over: readonly string[] = [];
  #rivalSince: number | null = null;

  constructor(opts: ElectionOptions) {
    this.#cfg = opts.cfg;
    this.#state = opts.state;
    this.#hasData = opts.hasData;
    this.#save = opts.save;
    this.#bootAt = this.#leaderSeenAt = this.#healthyAt = opts.now;
  }

  get role(): Role { return this.#role; }
  get leader(): string | null { return this.#leader; }
  get ready(): boolean { return this.#ready; }
  get lone(): boolean { return this.#lone; }
  get term(): number { return this.#state.term; }
  /** 上次接任失败了（没有时是 0）；数字越大失败得越多。 */
  get failed(): number { return this.#state.strikes >= FAILED ? this.#state.strikes : 0; }
  get state(): ClusterState { return this.#state; }
  peer(id: string): PeerView | undefined { return this.#peers.get(id); }

  #put(patch: Partial<ClusterState>): boolean {
    this.#state = { ...this.#state, ...patch };
    return this.#save(this.#state);
  }

  // ── 别的节点 ────────────────────────────────────────────────────────────

  /**
   * 一个节点答了状态。serving 只对旧版主有意义：它一开始接任就报自己是主，起不来也一直这么报，
   * 所以另外问一次它是不是真的在服务；不在服务的按「正在接任」看，拖过 isolatedMs 就当它接任不了。
   * 跟着这样一台主的旧版节点看不出来、不会去接任，也不用等它们。
   */
  observe(status: NodeStatus, serving: boolean, now: number): void {
    this.#contactAt ??= now;
    let seen = status;
    if (status.role === 'leader' && status.mark === undefined && !serving) {
      const since = this.#unserving.get(status.id) ?? now;
      this.#unserving.set(status.id, since);
      const starting = now - since < this.#cfg.isolatedMs;
      seen = { ...status, role: 'candidate', leader: null, hasData: starting, promoting: starting };
    } else {
      this.#unserving.delete(status.id);
      const stuck = status.mark === undefined && status.role === 'follower' ? this.#unserving.get(status.leader ?? '') : undefined;
      if (stuck !== undefined && now - stuck >= this.#cfg.isolatedMs) seen = { ...status, hasData: false };
    }
    this.#peers.set(status.id, { status: seen, seenAt: now });
  }

  /** 有节点来问过状态：它连得上自己，自己未必连得上它。 */
  asked(now: number): void {
    this.#contactAt ??= now;
  }

  /** 移出节点表的不再算数。 */
  forget(keep: (id: string) => boolean): void {
    for (const id of this.#peers.keys()) if (!keep(id)) this.#peers.delete(id);
  }

  /** 进程被挂起过（笔记本睡眠）：这段时间里别人可能已经换了主，手里的状态都作废，和刚启动一样重新看一遍。 */
  resumed(now: number): void {
    this.#peers.clear();
    this.#contactAt = null;
    this.#bootAt = this.#healthyAt = now;
    this.#rivalSince = null;
    if (this.#role === 'leader') { this.#lone = true; this.#cleared.clear(); this.#countedAt = now; this.#baseTerm = this.#state.mark.term; }
    else { this.#role = 'candidate'; this.#leader = null; }
  }

  // ── 每轮一次 ────────────────────────────────────────────────────────────

  /** 问完一轮状态后调。跟随、继续当主在这里就生效；promote / demote 要做的事多，由调用方接着做。 */
  step(now: number): Decision {
    const alive = reachablePeers(this.#cfg, this.#peers, now);
    if (alive.some(isHealthy)) this.#healthyAt = now;
    this.#count(now);
    this.#recognise(alive);
    const data = this.#claim();
    const above = alive.some((p) => p.role === 'leader' && rankOf(this.#cfg, p.id) < rankOf(this.#cfg, this.#cfg.self));
    this.#rivalSince = this.#role === 'leader' && above ? this.#rivalSince ?? now : null;
    const d = decide(this.#cfg, {
      role: this.#role, leader: this.#leader, bootAt: this.#bootAt, leaderSeenAt: this.#leaderSeenAt, mark: data,
      failed: this.failed, healthyAt: this.#healthyAt, served: this.#served(), baseTerm: this.#baseTerm,
      lone: this.#lone, cleared: this.#cleared, over: this.#over, rivalSince: this.#rivalSince,
    }, this.#peers, now);
    this.#deferring = this.#role !== 'leader' && !!data && alive.some((p) => isHealthy(p) && outranks(this.#cfg, p, data));
    if (d.action === 'stay' || d.action === 'follow') this.#leaderSeenAt = now;
    if (d.action === 'follow') { this.#role = 'follower'; this.#leader = d.leader; }
    if (d.action === 'stay' && this.#role === 'leader') {
      this.#over = d.over ?? this.#over.filter((id) => alive.some((p) => p.id === id && p.role === 'leader'));
      for (const p of alive) this.#cleared.add(p.id);
      if (this.#lone && this.#vouched(now)) this.#lone = false;
      this.#number(alive);
    }
    return d;
  }

  /**
   * 不再算 lone：每台都核对过了；或联系上第一台之后又过了 isolatedMs（网络早就通了，还没答话的是真的不在）。
   */
  #vouched(now: number): boolean {
    if (this.#cfg.nodes.every((n) => n.id === this.#cfg.self || this.#cleared.has(n.id))) return true;
    return this.#contactAt !== null && now - this.#contactAt >= this.#cfg.isolatedMs;
  }

  /**
   * 拿来和别的节点比的印记；没有数据是 null。让过位的数据已经认输：同步到新主的数据之前按最旧的算，
   * 不会因为新主恰好重启又冒出来。自己又当了主就恢复。
   */
  #claim(): Mark | null {
    if (this.#role !== 'leader' && !this.#hasData()) return null;
    return this.#state.saved && this.#role !== 'leader' ? { term: 0, by: this.#cfg.self, era: 0, served: 0 } : this.#state.mark;
  }

  /**
   * 从旧版升上来的主：有跟随者还认自己，或者有节点的数据就是从那一任的自己这里同步的，说明那一任主是自己。
   * 升级之后已经接着当了多久主都算数，补上届数，免得那些节点手里的旧数据看着比自己的新。
   */
  #recognise(alive: NodeStatus[]): void {
    const { unproven, ...state } = this.#state;
    const self = this.#cfg.self;
    if (unproven === undefined || !alive.some((p) => (p.role === 'follower' && p.leader === self && p.term === unproven)
      || (p.mark?.by === self && p.mark.term === unproven))) return;
    this.#state = state;
    this.#put({ mark: { ...state.mark, by: self, era: unproven } });
  }

  // ── 跟随 ────────────────────────────────────────────────────────────────

  /** 同步这台主的数据之前要不要先备份本机的：自己当过主写下的（刚从旧版升上来的不知道，算是）、上次接任没载入成功的、比这台主还新的。 */
  needsBackup(from: NodeStatus): boolean {
    const { saved, mark } = this.#state;
    return !saved && this.#hasData() && (mark.by === this.#cfg.self || mark.by === null || this.failed > 0 || losesData(from, mark));
  }

  backedUp(): void {
    this.#put({ saved: true });
  }

  /** 按 from 那份状态（同步开始之前取的）对齐了一轮数据：印记抄它的，接任失败的记号清掉。 */
  synced(from: NodeStatus, term: number): void {
    const mark = from.mark ?? { term, by: from.id, era: term, served: 0 };
    const s = this.#state;
    const next: ClusterState = { term: Math.max(s.term, term, mark.term), mark, strikes: 0, saved: false };
    if (JSON.stringify(next) !== JSON.stringify(s)) this.#put(next);
  }

  // ── 当主 ────────────────────────────────────────────────────────────────

  /**
   * 开始接任，返回能不能接着起 relay。先记一分再起：起到一半进程没了，重启后也知道上次没起来。
   * 这一下就记不下来（磁盘满）的话 relay 也起不来，当作这次接任已经失败。
   */
  promoting(now: number): boolean {
    if (!this.#put({ strikes: this.#state.strikes + 1 })) { this.promoteFailed(now); return false; }
    const alive = reachablePeers(this.#cfg, this.#peers, now);
    this.#lone = this.#role === 'candidate' && !isResuming(this.#cfg, alive);
    this.#cleared.clear();
    for (const p of alive) this.#cleared.add(p.id);
    this.#role = 'leader';
    this.#leader = this.#cfg.self;
    this.#ready = false;
    this.#deferring = false;
    this.#over = [];
    this.#rivalSince = null;
    return true;
  }

  /** relay 起好了，开始服务。 */
  serving(now: number): void {
    const { mark } = this.#state;
    this.#baseTerm = mark.term;
    this.#put({ strikes: 0, saved: false, mark: { ...mark, by: this.#cfg.self, served: mark.served + 1 } });
    this.#ready = true;
    this.#leaderSeenAt = this.#countedAt = now;
    this.#unsaved = 0;
    this.#numbered = false;
    this.#number(reachablePeers(this.#cfg, this.#peers, now));
  }

  /** 起不来：不再当主。 */
  promoteFailed(now: number): void {
    this.#put({ strikes: this.#state.strikes + 1 });
    this.#role = 'candidate';
    this.#leader = null;
    this.#lone = false;
    this.#bootAt = this.#healthyAt = now;
  }

  /** 正常停服务：把还没落盘的当主时长写下；停在接任半途的不算失败。 */
  stop(): void {
    if (this.#role !== 'leader') return;
    if (this.#ready) this.#persistServed();
    else this.#put({ strikes: this.#state.strikes - 1 });
  }

  /** 让位：saved 是数据备份好了没有。没备份成的，重启后同步之前再备份（needsBackup）。 */
  demoted(saved: boolean): void {
    this.#persistServed();
    this.#put({ saved });
  }

  #served(): number { return this.#state.mark.served + this.#unsaved; }

  /** 累计当主时长，每满一步（failoverMs）落盘一次；跟随者抄的是落盘的值，所以主自己手里的总不小于跟随者的。 */
  #count(now: number): void {
    if (this.#role !== 'leader' || !this.#ready) return;
    // 一轮隔得再久也只算 failoverMs：进程被挂起的时间没有在服务
    this.#unsaved += Math.min(now - this.#countedAt, this.#cfg.failoverMs);
    this.#countedAt = now;
    if (this.#unsaved >= this.#cfg.failoverMs) this.#persistServed();
  }

  #persistServed(): void {
    this.#put({ mark: { ...this.#state.mark, served: this.#served() } });
    this.#unsaved = 0;
  }

  /** 领届数：第一次有节点可说时；之后看到更大的届数（网络隔开时另一边当过主）也补上，免得旧版节点以为那边的数据更新。 */
  #number(alive: NodeStatus[]): void {
    if (!this.#ready || (this.#lone && !this.#peers.size)) return;
    const others = [...this.#peers.values()].map((p) => p.status.term);
    if (this.#numbered && (alive.some((p) => p.role === 'leader') || Math.max(0, ...others) <= this.term)) return;
    const term = Math.max(this.term, ...others) + 1;
    this.#put({ term, mark: { ...this.#state.mark, term } });
    this.#numbered = true;
  }

  // ── 对外怎么报 ──────────────────────────────────────────────────────────

  /**
   * 对 requester 是不是以主的身份说话。没起好的不算；lone 时只对核对过的节点算：
   * 先看清它是不是主、数据有没有更新，再让它看到自己是主（旧版主一看到排得更前的主就会让位）。
   */
  leads(requester: string): boolean {
    return this.#role === 'leader' && this.#ready && (!this.#lone || this.#cleared.has(requester));
  }

  wire(requester: string): NodeStatus {
    const { term } = this.#state;
    const starting = this.#role === 'leader' && !this.#ready;
    // 正在接任的不算失败过：分已经先记上了，这一次还没见分晓
    const failed = starting ? 0 : this.failed;
    const leads = this.leads(requester);
    const mark = failed ? null : this.#claim();
    return {
      id: this.#cfg.self,
      role: this.#role === 'leader' && !leads ? 'candidate' : this.#role,
      leader: this.#role === 'leader' && !leads ? null : this.#leader,
      term,
      hasData: !!mark && !this.#deferring,
      mark,
      ...(leads && { served: this.#served() }),
      ...(leads && this.#over.length && { over: [...this.#over] }),
      ...(starting && { promoting: true }),
      ...(failed && { failed }),
    };
  }
}

// packages/server/cluster-election.mts
// 多入口 relay（docs/multi-relay.md 第 3 节）：谁当主。纯函数，输入是自己的状态和最近看到的其他节点状态，输出下一步。
// 状态怎么变、怎么存在 cluster-state.mts；两份数据谁新在 cluster-history.mts。
//
//   - 不是主：看得到主就跟（不抢主）。只有一种例外：自己的数据比那台主的还新（它拿换主之前的旧数据当了主）→ 不跟，照没有主处理。
//   - 看不到主：看得到的节点加上自己，挑出数据最新的一台接任（freshest），一样新看先后。没有数据的、上次接任失败的不参加。
//   - 两台都当着主：新版之间由排在前面的那台裁定，另一台等裁定结果；一直等不到就先预告、过一阵再让，所以不会同时让位。
//     对方是旧版时照旧版的规则：排在后面的让位。
//   - 数据还没和每台核对过就当了主（lone）：可能拿的是旧数据。先不对没核对过的节点说自己是主，看到更新的数据就让位。
//
// 旧版节点（状态里没有 history）只看 role 和 hasData 两个字段，所以这两个字段对外怎么报也是规则的一部分（cluster-state.mts 的 wire）。
import type { ClusterConfig } from './cluster-config.mts';
import { rankOf } from './cluster-config.mts';
import type { History } from './cluster-history.mts';
import { compareHistory, exclusiveMs, oldReignId, solidTerm } from './cluster-history.mts';

export type Role = 'candidate' | 'follower' | 'leader';

/** 每台 relay 在 /api/cluster/status 上报的状态。 */
export interface NodeStatus {
  id: string;
  /** 主只有真的在服务时才报 leader；正在起 relay 的报 candidate。 */
  role: Role;
  /** 它认的主（自己是主时就是自己）。 */
  leader: string | null;
  /** 当主的届数：每次有节点接任就 +1。 */
  term: number;
  /** 旧版据此决定要不要等这台先接任。没有数据、上次接任失败、不在自己的节点表里、或正等着旧版节点先接任时都是 false。 */
  hasData: boolean;
  /** 只有主报：当前清单的哈希（cluster-sync.mts Manifest.hash）。跟随者看它没变就不取清单；旧版主没有这个字段。 */
  manifestHash?: string;
  /** 数据的来历；没有数据或上次接任失败是 null。旧版没有这个字段。 */
  history?: History | null;
  /** 只有主报：此刻最后一任写了多久（history 里的是上一次落盘的值）。 */
  served?: number;
  /** 正跟着主，而且和它同步过：手里是最新的一份。 */
  fresh?: boolean;
  /** 和另一台主比过数据、更旧而让了位，还没跟上新主：不能凭它的数据让在服务的主让位。 */
  lost?: boolean;
  /** 已经在当主，但还没核对过提问的这台，所以 role 报的是 candidate。提问的可以自己比，比完告诉它（cluster-state.mts 的 accepts）。 */
  unchecked?: boolean;
  /** 正在接任：relay 还没起好。 */
  promoting?: boolean;
  /** 上次接任失败了，数字越大失败得越多；没有就不报。 */
  failed?: number;
  /** 只有主报：另外这几台也在当主，裁定本节点留下。 */
  over?: string[];
  /** 只有主报：等不到这台的裁定，过一阵就让位给它。它看到了就不能再让位。 */
  leaving?: string;
}

/** askedAt：发出请求的时刻，对方答的是这之后的状态；seenAt：处理完回答的时刻。 */
export interface PeerView { status: NodeStatus; seenAt: number; askedAt: number }

export interface SelfState {
  role: Role;
  leader: string | null;
  bootAt: number;
  /** 上一次看到主（或自己就是主）的时刻。 */
  leaderSeenAt: number;
  /** null = 没有数据。当主时最后一段是此刻的值。 */
  history: History | null;
  /** 和另一台主比过数据、更旧而让了位，还没跟上新主。 */
  lost: boolean;
  /** 上次接任失败了，数字越大失败得越多；0 = 没有。 */
  failed: number;
  /** 上一次看到「有数据、没失败过」的其他节点的时刻；没看到过就是启动时刻。 */
  healthyAt: number;
  /** 正跟着主而且同步过，直到跟上另一台主。 */
  fresh: boolean;
  /** 上次停下时自己是主、数据都核对过，按本机的时钟停得很短：这期间没有节点来得及接任。 */
  quick: boolean;
  /** 见过和自己跟同一台主、数据是同一份的旧版节点：它们接任是正当的。 */
  kin: ReadonlySet<string>;
  /** 以下只在当主时有意义：从何时起在服务；核对过的节点；裁定过要让位、还不能反悔的对手；从何时起预告让位。 */
  servingSince: number;
  cleared: ReadonlySet<string>;
  held: ReadonlySet<string>;
  leavingSince: number | null;
}

export type Decision =
  | { action: 'wait' }
  /** over：本轮裁定自己留下、对方让位的几台主 */
  | { action: 'stay'; over?: string[] }
  | { action: 'follow'; leader: string }
  | { action: 'promote' }
  /** older、stale 是比过数据的，rank 是按排名 */
  | { action: 'demote'; leader: string; why: 'rank' | 'older' | 'stale' };

/** 失败过的节点在看不到任何能接任的节点多久之后自己再试一次。 */
export function retryFailedMs(cfg: ClusterConfig): number {
  return 3 * cfg.isolatedMs;
}

/**
 * 主停了不到这么久，跟着它的节点都还没来得及接任：它们从最后一次看到它算起，先等 failoverMs 算失联，再等 failoverMs。
 * 前后各让出一轮（最后一次答话可能比停下早一轮，接任的那一轮可能提前）。
 */
export function quickRestartMs(cfg: ClusterConfig): number {
  return 2 * (cfg.failoverMs - cfg.pollMs);
}

/** 最近 failoverMs 内答过话的节点。 */
export function reachablePeers(cfg: ClusterConfig, peers: ReadonlyMap<string, PeerView>, now: number): NodeStatus[] {
  const out: NodeStatus[] = [];
  for (const [id, view] of peers) {
    if (id !== cfg.self && now - view.seenAt < cfg.failoverMs) out.push(view.status);
  }
  return out;
}

export const isOld = (p: NodeStatus): boolean => p.history === undefined;

/** 新版节点此刻的数据：主的最后一段加上还没落盘的。 */
export function liveHistory(p: NodeStatus): History {
  const h = p.history ?? [];
  return p.served === undefined || !h.length ? h : [...h.slice(0, -1), { ...h.at(-1)!, ms: p.served }];
}

/** 这台能接任：有数据、上次接任没失败。 */
export function isHealthy(p: NodeStatus): boolean {
  return isOld(p) ? p.hasData : !!p.history;
}

/** 数据里有没核对过的部分。 */
export const isLone = (history: History): boolean => history.some((r) => r.cold);

/**
 * p 正跟着一台看得到的主：它的数据就是那台主的，直接和那台主比。
 * 新版的主没核对过对方时说自己是 candidate，但报来历；旧版的 p 只有届数，有那台的来历就不用看它的。
 */
function isLed(p: NodeStatus, alive: NodeStatus[]): boolean {
  return p.role === 'follower' && alive.some((l) => l.id === p.leader && (l.role === 'leader' || (isOld(p) && !!l.history?.length)));
}

/** 参加比较的一台新版节点（自己或别人）。 */
export interface Contender { id: string; history: History; fresh: boolean }
const contender = (p: NodeStatus): Contender => ({ id: p.id, history: liveHistory(p), fresh: !!p.fresh });

/**
 * 挑出数据最新的一台；一样新：最后那一任的主本人、正跟着主的、排得靠前的，依次优先。
 * 按排名依次比下来，每次留下新的那台：几台看到同样一批节点就得出同一个结论，不会互相等，数据岔成三份、两两比较绕成圈时也一样。
 */
export function freshest(cfg: ClusterConfig, list: readonly Contender[]): Contender | undefined {
  const better = (p: Contender, best: Contender): boolean => {
    const own = (c: Contender) => (c.history.at(-1)?.by === c.id ? 1 : 0);
    // 最后一任是旧版主时，写了多久是各台自己量的，只在别的都分不出时用
    const seen = (c: Contender) => c.history.at(-1)?.ms ?? 0;
    return (compareHistory(p.history, best.history, cfg) || own(p) - own(best) || Number(p.fresh) - Number(best.fresh) || seen(p) - seen(best)) > 0;
  };
  return [...list].sort((a, b) => rankOf(cfg, a.id) - rankOf(cfg, b.id))
    .reduce<Contender | undefined>((best, p) => (!best || better(p, best) ? p : best), undefined);
}

/** 几台都在当主时最后会留下哪一台（和 decideLeader 的规则一致），刚启动的节点直接跟它。 */
function survivor(cfg: ClusterConfig, leaders: NodeStatus[]): NodeStatus | undefined {
  // 有旧版主在场时按排名：旧版只会让给排得更前的
  if (leaders.some(isOld)) return [...leaders].sort((a, b) => rankOf(cfg, a.id) - rankOf(cfg, b.id))[0];
  const best = freshest(cfg, leaders.map(contender));
  return leaders.find((p) => p.id === best?.id);
}

/** 有能接任的跟随者还认自己是主：这是主重启回来了，不是拿着旧数据的节点。 */
export function isResuming(cfg: ClusterConfig, self: Pick<SelfState, 'history'>, alive: NodeStatus[]): boolean {
  return self.history?.at(-1)?.by === cfg.self
    && alive.some((p) => p.role === 'follower' && p.leader === cfg.self && isHealthy(p));
}

/** 自己接任是接着往下：正跟着主，或者自己就是那台主、只停了一下，或停下之后跟随者还在等。 */
export function isSuccessor(cfg: ClusterConfig, self: Pick<SelfState, 'history' | 'fresh' | 'quick'>, alive: NodeStatus[]): boolean {
  return self.fresh || self.quick || isResuming(cfg, self, alive);
}

/** 手里确定是最新的一份：接着往下，而且这份数据没有没核对过的部分。 */
function isCurrent(cfg: ClusterConfig, self: SelfState, alive: NodeStatus[]): boolean {
  return isSuccessor(cfg, self, alive) && !isLone(self.history!);
}

/**
 * 和旧版节点比时自己的届数：核对过的那一任的。升级时状态文件里只有届数、数据是谁的还不知道的，和不在当主的旧版节点比就用那个届数。
 */
function claimTerm(history: History): number {
  return solidTerm(history) || (history[0]?.old ? history[0].term : 0);
}

/**
 * 没有主时，旧版的 p 该不该排在自己前面。它不报来历：核对过的最后那一任主本人（重启回来了）先来；确定自己手里最新时，只有数据是同一份的才按排名让；
 * 否则看届数，一样大时它要是一直跟到主失联就比刚启动的自己新。届数会虚高（旧版一试着接任就加一），所以有别的凭据时不看它。
 * 旧版那边只按排名等，这边让出位置时靠 hasData = false 放行它。
 */
export function oldOutranks(cfg: ClusterConfig, self: SelfState, alive: NodeStatus[], p: NodeStatus): boolean {
  const history = self.history!;
  if (p.role === 'follower' && p.leader === cfg.self) return false;
  const ahead = rankOf(cfg, p.id) < rankOf(cfg, cfg.self);
  const cold = history.findIndex((r) => r.cold);
  if ((cold < 0 ? history.at(-1) : history[cold - 1])?.by === p.id) return true;
  if (isCurrent(cfg, self, alive)) return self.kin.has(p.id) && ahead;
  const mine = claimTerm(history);
  return p.term === mine ? p.role === 'follower' || (history.at(-1)?.by !== cfg.self && ahead) : p.term > mine;
}

/**
 * 旧版的主 p 可能在接着这份数据（核对过的部分）写：它就是其中那一任的主、一直没停过，或届数更大。
 * 旧版接任时在见过的最大届数上加一，所以接过班的一定更大；反过来不成立，自己单独启动几次届数也会变大。
 */
function mayContinue(p: NodeStatus, mine: History): boolean {
  return p.term > solidTerm(mine) || mine.some((r) => r.id === oldReignId(p.id, p.term));
}

/**
 * 不跟这台主、由自己接任：它拿换主之前的旧数据当了主，跟了它就会把新数据盖掉。
 * 新版主：来历比得出来；自己独有的不到一步（failoverMs）就不值得再换一次主。只是排名靠前的，要自己这边一直有人用才行：
 * 自己刚跟着的主失联了，或者自己就是主、还有跟随者在等。独自回来的不抢。
 * 旧版主只在自己排得更前时才行（自己一当主它就会让位）：不是最后那一任主本人、也没见过它和自己跟同一台主，
 * 而自己手里确定是最新的，或它不可能在接着自己这份写。
 */
function isStaleLeader(cfg: ClusterConfig, self: SelfState, alive: NodeStatus[], p: NodeStatus): boolean {
  if (self.lost) return false;
  const mine = self.history!;
  if (!isOld(p)) {
    const theirs = liveHistory(p);
    return compareHistory(mine, theirs, cfg, self.fresh || isResuming(cfg, self, alive)) > 0 && exclusiveMs(mine, theirs) > cfg.failoverMs;
  }
  if (rankOf(cfg, p.id) < rankOf(cfg, cfg.self) || self.kin.has(p.id)) return false;
  if (mine.at(-1)?.by === p.id || mine.some((r) => r.id === oldReignId(p.id, p.term))) return false;
  return isCurrent(cfg, self, alive) || !mayContinue(p, mine);
}

function decideLeader(cfg: ClusterConfig, self: SelfState, alive: NodeStatus[], peers: ReadonlyMap<string, PeerView>, now: number): Decision {
  const myRank = rankOf(cfg, cfg.self);
  const mine = self.history!;
  const leaders = alive.filter((p) => p.role === 'leader').sort((a, b) => rankOf(cfg, a.id) - rankOf(cfg, b.id));
  // 新版之间让位只看刚问来的、而且是自己开始服务之后问的：更早的裁定、预告都可能已经变了，那台也可能早就让了位、退出了
  const recent = (p: NodeStatus) => peers.get(p.id)!.askedAt >= Math.max(self.servingSince, now - cfg.failoverMs + 1);
  if (isLone(mine)) {
    // 分不清它是不是正当接过班：让给它。核对过的不算：它已经看到自己是主，正按旧规则让位
    const old = leaders.find((p) => isOld(p) && !self.cleared.has(p.id) && mayContinue(p, mine));
    if (old) return { action: 'demote', leader: old.id, why: 'stale' };
    // 数据更新的节点：该由它当主。已经让它看到过自己是主的不算，它可能正要让位给自己，照下面两台主的规则来；
    // 正跟着一台看得到的主的也不算，直接和那台主比（跟着自己的，数据就是从自己这里抄去的）。
    // 旧版节点只看得到届数，正在接任的已经先加了一，说明不了问题
    const fresher = alive.find((p) => isHealthy(p) && recent(p) && !(p.role === 'leader' && (isOld(p) || self.cleared.has(p.id)))
      && p.leader !== cfg.self && !isLed(p, alive) && (p.history
      ? !p.lost && compareHistory(liveHistory(p), mine, cfg, false) > 0
      : !p.promoting && p.term > claimTerm(mine)));
    if (fresher) return { action: 'demote', leader: fresher.id, why: 'stale' };
  }
  const above = leaders.filter((p) => rankOf(cfg, p.id) < myRank);
  const old = above.find(isOld);
  if (old) return { action: 'demote', leader: old.id, why: 'rank' };
  const ruled = above.find((p) => p.over?.includes(cfg.self) && recent(p));
  // 预告过要让的，对方是因为看到预告才裁定的，没比数据
  if (ruled) return { action: 'demote', leader: ruled.id, why: self.leavingSince === null ? 'older' : 'rank' };
  if (above[0]) {
    // 更靠前的主一直不裁定，说明它看不到本节点（只有一个方向连得上）：预告过 failoverMs 之后问来的状态里它还是主，才让位。
    // 它这时候再要让位，凭的只能是预告之后的状态，看到预告就不会让了
    return self.leavingSince !== null && peers.get(above[0].id)!.askedAt - self.leavingSince >= cfg.failoverMs
      ? { action: 'demote', leader: above[0].id, why: 'rank' } : { action: 'stay' };
  }
  // 自己是最靠前的主。排在后面的旧版主看到自己就会让位，等它走了再裁定：自己这时候让位，可能一台都不剩
  if (!leaders.length || leaders.some(isOld)) return { action: 'stay' };
  const me: Contender = { id: cfg.self, history: mine, fresh: false };
  const going = leaders.filter((p) => self.held.has(p.id) || p.leaving === cfg.self);
  if (going.length || self.held.size) {
    // 有一台正按裁定（或预告）让位给自己（可能一时看不到它），自己就不能走。比自己新的先不裁定，等前一台走了再说
    const beaten = (p: NodeStatus) => going.includes(p) || freshest(cfg, [me, contender(p)]) === me;
    return { action: 'stay', over: leaders.filter(beaten).map((p) => p.id) };
  }
  const best = freshest(cfg, [me, ...leaders.filter(recent).map(contender)])!;
  if (best !== me) return { action: 'demote', leader: best.id, why: 'older' };
  return { action: 'stay', over: leaders.filter(recent).map((p) => p.id) };
}

/** 看不到（该跟的）主时自己前面有谁：ahead 是该先接任的新版节点，old 是该先接任的旧版节点。正跟着一台看得到的主的不算。 */
export function blockers(cfg: ClusterConfig, self: SelfState, alive: NodeStatus[]): { ahead: NodeStatus | null; old: NodeStatus[] } {
  const others = alive.filter((p) => p.role !== 'leader' && isHealthy(p) && !isLed(p, alive));
  const best = freshest(cfg, [{ id: cfg.self, history: self.history!, fresh: self.fresh }, ...others.filter((p) => !isOld(p)).map(contender)])!;
  return { ahead: others.find((p) => p.id === best.id) ?? null, old: others.filter((p) => isOld(p) && oldOutranks(cfg, self, alive, p)) };
}

export function decide(cfg: ClusterConfig, self: SelfState, peers: ReadonlyMap<string, PeerView>, now: number): Decision {
  const alive = reachablePeers(cfg, peers, now);
  const listed = rankOf(cfg, cfg.self) >= 0;
  if (self.role === 'leader' && listed) return decideLeader(cfg, self, alive, peers, now);

  const leaders = alive.filter((p) => p.role === 'leader');
  // 跟着的主还在就继续跟它，即使另外又冒出一台：等它们分出留下的是谁
  const lead = leaders.find((p) => self.role === 'follower' && p.id === self.leader) ?? survivor(cfg, leaders);
  // 不在节点表里（加入的开发机被移出名单，或还没同步到名单）：只跟随，永远不当主
  if (!listed && self.role === 'leader') return lead ? { action: 'demote', leader: lead.id, why: 'rank' } : { action: 'stay' };
  const following = !!lead && self.role === 'follower' && self.leader === lead.id;
  const block = listed && self.history ? blockers(cfg, self, alive) : null;
  const stale = !!lead && !following && !!block && !self.failed && isStaleLeader(cfg, self, alive, lead);
  if (lead && !stale) return following ? { action: 'stay' } : { action: 'follow', leader: lead.id };
  if (!block) return { action: 'wait' };

  // 有节点正在接任：等它起好。起不来它会退出，之后就不再报 promoting
  if (alive.some((p) => p.promoting)) return { action: 'wait' };
  if (self.failed) {
    // 上次接任失败：同步过另一台主的数据之前不再接任。例外是很久都看不到一台能接任的：自己再试，否则整个集群就一直停着
    if (now - self.healthyAt < retryFailedMs(cfg)) return { action: 'wait' };
    const before = alive.some((p) => p.failed && (p.failed - self.failed || rankOf(cfg, p.id) - rankOf(cfg, cfg.self)) < 0);
    return before ? { action: 'wait' } : { action: 'promote' };
  }
  if (self.role === 'follower') {
    // 跟随中：主刚失联的 failoverMs 内先等它回来（重启一次 relay 不该换主）
    if (now - self.leaderSeenAt < cfg.failoverMs) return { action: 'wait' };
  } else if (now - self.bootAt < bootWaitMs(cfg, self, peers, alive, stale)) return { action: 'wait' };
  return block.ahead || block.old.length ? { action: 'wait' } : { action: 'promote' };
}

/**
 * 刚启动的节点看不到（可以跟的）主时先等多久：
 *   - 有跟随者还认自己是主：不等，赶在它们换主之前接着当；
 *   - 自己是主、只停了一下，节点表里每一台都答过话，或看到的主拿的是旧数据：startupMs；
 *   - 否则可能是网络还没起来，或主正好在重启：isolatedMs。
 */
function bootWaitMs(cfg: ClusterConfig, self: SelfState, peers: ReadonlyMap<string, PeerView>, alive: NodeStatus[], stale: boolean): number {
  if (isResuming(cfg, self, alive)) return 0;
  return stale || self.quick || cfg.nodes.every((n) => n.id === cfg.self || peers.has(n.id)) ? cfg.startupMs : cfg.isolatedMs;
}


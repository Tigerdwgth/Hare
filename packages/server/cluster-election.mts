// packages/server/cluster-election.mts
// 多入口 relay（docs/multi-relay.md 第 3 节）：谁当主。纯函数，输入是自己的状态和最近看到的其他节点状态，输出下一步。
// 状态怎么变、怎么存在 cluster-state.mts。
//
// 每个节点的数据带一个印记（Mark）：这份数据最后是在哪一任主手里更新的、累计被「当主」了多久。主每走一步就往前推，
// 跟随者每次同步完抄主的。印记里只有届数和时长，没有时刻，几台机器的时钟差多少都不影响。
//
//   - 不是主：看得到主就跟（不抢主）。只有一种例外：自己的数据比那台主的还新（它拿换主之前的旧数据当了主）→ 不跟，照没有主处理。
//   - 看不到主：按「数据新 → 自己就是上一任 → 排得靠前」排出一个次序，最前的那台接任。没有数据的、上次接任失败的不参加。
//   - 两台都当着主：新版之间由排在前面的那台裁定（累计当主更久的留下），另一台等裁定结果，所以不会同时让位；
//     对方是旧版时照旧版的规则：排在后面的让位。
//   - 刚启动、没有别的节点作证就当了主（lone）：可能拿的是旧数据。先不对没联系上的节点说自己是主，看到旧版的主或更新的数据就让位。
//
// 旧版节点（状态里没有 mark）只看 role 和 hasData 两个字段，所以这两个字段对外怎么报也是规则的一部分（cluster-state.mts 的 wire）。
import type { ClusterConfig } from './cluster-config.mts';
import { rankOf } from './cluster-config.mts';

export type Role = 'candidate' | 'follower' | 'leader';

/** 数据的印记。依次比 era、served、term，大的那份更新（compareData）。 */
export interface Mark {
  /** 这份数据最后一次更新时主的届数。主要用来和旧版节点比（它们只报届数）。 */
  term: number;
  /** 那一任主是谁；从旧版的状态文件接手时不知道，是 null。 */
  by: string | null;
  /**
   * 数据经过的最后一任旧版主的届数：旧版主不报 served，从它那里拿到的数据重新从 0 累计。
   * 刚从旧版升上来、还不知道数据是谁的，是 0：旧版节点只要试着接任过届数就会加一，它自己记的届数不能证明数据新。
   */
  era: number;
  /** 这份数据累计被新版主服务了多少毫秒：时长，不是时刻。 */
  served: number;
}

/** 每台 relay 在 /api/cluster/status 上报的状态。 */
export interface NodeStatus {
  id: string;
  /** 主只有真的在服务时才报 leader；正在起 relay 的报 candidate。 */
  role: Role;
  /** 它认的主（自己是主时就是自己）。 */
  leader: string | null;
  /** 当主的届数：每次有节点接任就 +1。 */
  term: number;
  /** 旧版据此决定要不要等这台先接任。没有数据、上次接任失败、或正等着数据更新的节点先接任时都是 false。 */
  hasData: boolean;
  /** 只有主报：当前清单的哈希（cluster-sync.mts Manifest.hash）。跟随者看它没变就不取清单；旧版主没有这个字段。 */
  manifestHash?: string;
  /** 数据的印记；没有数据或上次接任失败是 null。旧版没有这个字段。 */
  mark?: Mark | null;
  /** 只有主报：此刻累计的当主时长（mark.served 是上一次落盘的值）。 */
  served?: number;
  /** 正在接任：relay 还没起好。 */
  promoting?: boolean;
  /** 上次接任失败了，数字越大失败得越多；没有就不报。 */
  failed?: number;
  /** 只有主报：另外这几台也在当主，裁定本节点留下。 */
  over?: string[];
}

export interface PeerView { status: NodeStatus; seenAt: number }

export interface SelfState {
  role: Role;
  leader: string | null;
  bootAt: number;
  /** 上一次看到主（或自己就是主）的时刻。 */
  leaderSeenAt: number;
  /** null = 没有数据。 */
  mark: Mark | null;
  /** 上次接任失败了，数字越大失败得越多；0 = 没有。 */
  failed: number;
  /** 上一次看到「有数据、没失败过」的其他节点的时刻；没看到过就是启动时刻。 */
  healthyAt: number;
  /** 以下只在当主时有意义：此刻累计的当主时长；接任时数据的届数；没有别的节点作证就当了主，和其中核对过的节点；裁定过的对手；从何时起看到更靠前的主。 */
  served: number;
  baseTerm: number;
  lone: boolean;
  cleared: ReadonlySet<string>;
  over: readonly string[];
  rivalSince: number | null;
}

export type Decision =
  | { action: 'wait' }
  /** over：本轮裁定自己留下、对方让位的几台主 */
  | { action: 'stay'; over?: string[] }
  | { action: 'follow'; leader: string }
  | { action: 'promote' }
  | { action: 'demote'; leader: string; why: 'rank' | 'served' | 'stale' };

/** 失败过的节点在看不到任何能接任的节点多久之后自己再试一次。 */
export function retryFailedMs(cfg: ClusterConfig): number {
  return 3 * cfg.isolatedMs;
}

/** 最近 failoverMs 内答过话的节点。 */
export function reachablePeers(cfg: ClusterConfig, peers: Map<string, PeerView>, now: number): NodeStatus[] {
  const out: NodeStatus[] = [];
  for (const [id, view] of peers) {
    if (id !== cfg.self && now - view.seenAt < cfg.failoverMs) out.push(view.status);
  }
  return out;
}

type Age = Pick<Mark, 'era' | 'served' | 'term'>;

/** > 0：a 比 b 新。 */
export function compareData(a: Age, b: Age): number {
  return a.era - b.era || a.served - b.served || a.term - b.term;
}

const isOld = (p: NodeStatus): boolean => p.mark === undefined;

/** 新版主此刻的数据：印记加上还没落盘的那一段。 */
function live(p: NodeStatus): Age {
  return { era: p.mark?.era ?? 0, served: p.served ?? p.mark?.served ?? 0, term: p.mark?.term ?? 0 };
}

/** 这台能接任：有数据、上次接任没失败。 */
export function isHealthy(p: NodeStatus): boolean {
  return isOld(p) ? p.hasData : !!p.mark;
}

/**
 * 没有主时 p 该不该排在自己前面。新版之间是一个严格的全序（数据、上一任、排名），所以看到同样一批节点的几台得出同一个结论，不会互相等。
 * 旧版不报印记，用届数代替；它自己只按排名等，这边让出位置时靠 hasData = false 放行它。
 */
export function outranks(cfg: ClusterConfig, p: NodeStatus, mine: Mark): boolean {
  if (p.mark) {
    const newer = compareData(p.mark, mine);
    if (newer) return newer > 0;
    const theirs = p.mark.by === p.id;
    if (theirs !== (mine.by === cfg.self)) return theirs;
  } else {
    if (p.term !== mine.term) return p.term > mine.term;
    if (mine.by === p.id) return true;
    if (mine.by === cfg.self) return false;
  }
  return rankOf(cfg, p.id) < rankOf(cfg, cfg.self);
}

/** 几台都在当主时最后会留下哪一台（和 decideLeader 的规则一致），刚启动的节点直接跟它。 */
function survivor(cfg: ClusterConfig, leaders: NodeStatus[]): NodeStatus | undefined {
  const byRank = [...leaders].sort((a, b) => rankOf(cfg, a.id) - rankOf(cfg, b.id));
  // 有旧版主在场时按排名：旧版只会让给排得更前的
  if (byRank.some(isOld)) return byRank[0];
  return byRank.reduce<NodeStatus | undefined>((best, p) => (!best || compareData(live(p), live(best)) > 0 ? p : best), undefined);
}

/**
 * 自己的数据比这台主的还新：它拿换主之前的旧数据当了主，跟了它就会把新数据盖掉。
 * 新版主的印记差在一步（failoverMs）以内不算：主落盘、跟随者抄印记都有这么大的先后差。
 * 旧版主只在自己排得更前时才算（自己一当主它就会让位）：届数没有超过自己手里数据的届数，又不是那一任主本人，说明它没接着这份数据往下写。
 */
function isStaleLeader(cfg: ClusterConfig, p: NodeStatus, mine: Mark): boolean {
  if (!isOld(p)) {
    const l = live(p);
    return compareData(mine, { ...l, served: l.served + cfg.failoverMs }) > 0;
  }
  return mine.by !== null && mine.by !== p.id && p.term <= mine.term && rankOf(cfg, cfg.self) < rankOf(cfg, p.id);
}

/** 跟这台主同步会丢掉它没有的改动：覆盖之前先备份。比 isStaleLeader 宽：跟还是要跟，只是先留一份。 */
export function losesData(leader: NodeStatus, mine: Mark): boolean {
  if (leader.mark && compareData(mine, live(leader)) > 0) return true;
  return mine.by !== null && mine.by !== leader.id && leader.term <= mine.term;
}

function decideLeader(cfg: ClusterConfig, self: SelfState, alive: NodeStatus[], now: number): Decision {
  const myRank = rankOf(cfg, cfg.self);
  const mine: Age = { era: self.mark?.era ?? 0, served: self.served, term: self.mark?.term ?? 0 };
  const leaders = alive.filter((p) => p.role === 'leader').sort((a, b) => rankOf(cfg, a.id) - rankOf(cfg, b.id));
  if (self.lone) {
    // 核对过的不算：它已经看到自己是主，正按旧规则让位
    const old = leaders.find((p) => isOld(p) && !self.cleared.has(p.id));
    if (old) return { action: 'demote', leader: old.id, why: 'stale' };
    // 不在当主、数据却更新的节点：有它在就该由它接任。旧版节点只看得到届数，有两种不说明问题：
    // 正在接任的已经先加了一；跟着的主也看得到的，直接和那台主比（跟着自己的，届数就是从自己这里抄去的）
    const judged = (p: NodeStatus) => p.promoting || p.leader === cfg.self || leaders.some((l) => l.id === p.leader);
    const fresher = alive.find((p) => p.role !== 'leader'
      && (p.mark ? p.leader !== cfg.self && compareData(p.mark, mine) > 0 : isOld(p) && p.hasData && !judged(p) && p.term > self.baseTerm));
    if (fresher) return { action: 'demote', leader: fresher.id, why: 'stale' };
  }
  const above = leaders.filter((p) => rankOf(cfg, p.id) < myRank);
  const old = above.find(isOld);
  if (old) return { action: 'demote', leader: old.id, why: 'rank' };
  // 更靠前的主裁定它留下；它一直不裁定，说明它看不到本节点（只有一个方向连得上），等够了就按排名让位
  const ruled = above.find((p) => p.over?.includes(cfg.self));
  if (ruled) return { action: 'demote', leader: ruled.id, why: 'served' };
  if (above[0]) {
    return self.rivalSince !== null && now - self.rivalSince >= cfg.isolatedMs
      ? { action: 'demote', leader: above[0].id, why: 'rank' } : { action: 'stay' };
  }
  // 自己是最靠前的主。排在后面的旧版主看到自己就会让位，等它走了再裁定：自己这时候让位，可能一台都不剩
  if (!leaders.length || leaders.some(isOld)) return { action: 'stay' };
  // 裁定过的不再改：对方可能已经按裁定让位了
  const open = leaders.filter((p) => !self.over.includes(p.id));
  const longer = open.filter((p) => compareData(live(p), mine) > 0).sort((a, b) => compareData(live(b), live(a)))[0];
  if (longer) return { action: 'demote', leader: longer.id, why: 'served' };
  return { action: 'stay', over: leaders.map((p) => p.id) };
}

export function decide(cfg: ClusterConfig, self: SelfState, peers: Map<string, PeerView>, now: number): Decision {
  const alive = reachablePeers(cfg, peers, now);
  const listed = rankOf(cfg, cfg.self) >= 0;
  if (self.role === 'leader' && listed) return decideLeader(cfg, self, alive, now);

  const leaders = alive.filter((p) => p.role === 'leader');
  // 跟着的主还在就继续跟它，即使另外又冒出一台：等它们分出留下的是谁
  const lead = leaders.find((p) => self.role === 'follower' && p.id === self.leader) ?? survivor(cfg, leaders);
  // 不在节点表里（加入的开发机被移出名单，或还没同步到名单）：只跟随，永远不当主
  if (!listed && self.role === 'leader') return lead ? { action: 'demote', leader: lead.id, why: 'rank' } : { action: 'stay' };
  const mine = self.mark;
  const following = !!lead && self.role === 'follower' && self.leader === lead.id;
  // 该由别的节点先接任、它却已经跟了这台主：自己再等也等不来，一起跟
  const stale = !!lead && !following && listed && !!mine && !self.failed && isStaleLeader(cfg, lead, mine)
    && !alive.some((p) => p.role === 'follower' && p.leader === lead.id && isHealthy(p) && outranks(cfg, p, mine));
  if (lead && !stale) return following ? { action: 'stay' } : { action: 'follow', leader: lead.id };
  if (!listed || !mine) return { action: 'wait' };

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
  } else if (now - self.bootAt < bootWaitMs(cfg, peers, alive, stale)) return { action: 'wait' };
  return alive.some((p) => isHealthy(p) && outranks(cfg, p, mine)) ? { action: 'wait' } : { action: 'promote' };
}

/** 有跟随者还认自己是主：这是主重启回来了，不是拿着旧数据的节点。 */
export function isResuming(cfg: ClusterConfig, alive: NodeStatus[]): boolean {
  return alive.some((p) => p.role === 'follower' && p.leader === cfg.self);
}

/**
 * 刚启动的节点看不到（可以跟的）主时先等多久：
 *   - 有跟随者还认自己是主：不等，赶在它们换主之前接着当；
 *   - 节点表里每一台都答过话，或看到的主拿的是旧数据：startupMs；
 *   - 否则可能是网络还没起来，或主正好在重启：isolatedMs。
 */
function bootWaitMs(cfg: ClusterConfig, peers: Map<string, PeerView>, alive: NodeStatus[], stale: boolean): number {
  if (isResuming(cfg, alive)) return 0;
  return stale || cfg.nodes.every((n) => n.id === cfg.self || peers.has(n.id)) ? cfg.startupMs : cfg.isolatedMs;
}

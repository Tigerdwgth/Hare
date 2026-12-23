// packages/server/tests/fixtures/old-cluster-election.mts
// 改选主规则之前那一版的 cluster-election.mts，逐字留底（只有这段说明和 import 的路径不同）：
// 新旧版本会同时在一个集群里跑，cluster-simulation.test.mts 用它扮演没升级的节点。不要跟着新规则改。
// packages/server/cluster-election.mts
// 多入口 relay（docs/multi-relay.md 第 3 节）：谁当主。纯函数，输入是自己的状态和最近看到的其他节点状态，输出下一步。
//
// 规则（不抢主：已经有主就跟它，哪怕自己排得更前）：
//   - 自己是主：看到另一台排得更前的也在当主（网络隔开后各自当了主，现在又连通了）→ 让位。
//   - 自己不是主：看得到主 → 跟排得最前的那台主。
//   - 看不到主：刚启动的先等 startupMs 收集状态；之后连续 failoverMs 没看到主，
//     在「活着、有数据、不是主」的节点里排最前的那台接任。没有数据的节点（刚加入、还没同步过）永远不接任。
import type { ClusterConfig } from '../../cluster-config.mts';
import { rankOf } from '../../cluster-config.mts';

export type Role = 'candidate' | 'follower' | 'leader';

/** 每台 relay 在 /api/cluster/status 上报的状态。 */
export interface NodeStatus {
  id: string;
  role: Role;
  /** 它认的主（自己是主时就是自己）。 */
  leader: string | null;
  /** 当主的届数：每次有节点接任就 +1。 */
  term: number;
  /** 数据目录里有没有 users.db：没有的节点不能接任。 */
  hasData: boolean;
  /** 只有主报：当前清单的哈希（cluster-sync.mts Manifest.hash）。跟随者看它没变就不取清单；旧版主没有这个字段。 */
  manifestHash?: string;
}

export interface PeerView { status: NodeStatus; seenAt: number }

export interface SelfState {
  role: Role;
  leader: string | null;
  hasData: boolean;
  bootAt: number;
  /** 上一次看到主（或自己就是主）的时刻。 */
  leaderSeenAt: number;
}

export type Decision =
  | { action: 'wait' }
  | { action: 'stay' }
  | { action: 'follow'; leader: string }
  | { action: 'promote' }
  | { action: 'demote'; leader: string };

/** 最近 failoverMs 内答过话的节点。 */
export function reachablePeers(cfg: ClusterConfig, peers: Map<string, PeerView>, now: number): NodeStatus[] {
  const out: NodeStatus[] = [];
  for (const [id, view] of peers) {
    if (id !== cfg.self && now - view.seenAt < cfg.failoverMs) out.push(view.status);
  }
  return out;
}

function byRank(cfg: ClusterConfig) {
  return (a: { id: string }, b: { id: string }) => rankOf(cfg, a.id) - rankOf(cfg, b.id);
}

export function decide(cfg: ClusterConfig, self: SelfState, peers: Map<string, PeerView>, now: number): Decision {
  const alive = reachablePeers(cfg, peers, now);
  const leaders = alive.filter((p) => p.role === 'leader').sort(byRank(cfg));
  const myRank = rankOf(cfg, cfg.self);
  // 不在节点表里（加入的开发机被移出名单，或还没同步到名单）：只跟随，永远不当主
  if (myRank < 0) {
    if (self.role === 'leader') return leaders[0] ? { action: 'demote', leader: leaders[0].id } : { action: 'stay' };
    const lead = leaders[0];
    if (!lead) return { action: 'wait' };
    return self.role === 'follower' && self.leader === lead.id ? { action: 'stay' } : { action: 'follow', leader: lead.id };
  }

  if (self.role === 'leader') {
    const better = leaders.find((p) => rankOf(cfg, p.id) < myRank);
    return better ? { action: 'demote', leader: better.id } : { action: 'stay' };
  }
  const first = leaders[0];
  if (first) return self.role === 'follower' && self.leader === first.id ? { action: 'stay' } : { action: 'follow', leader: first.id };
  if (self.role === 'candidate' && now - self.bootAt < cfg.startupMs) return { action: 'wait' };
  // 跟随中：主刚失联的 failoverMs 内先等它回来（重启一次 relay 不该换主）
  if (self.role === 'follower' && now - self.leaderSeenAt < cfg.failoverMs) return { action: 'wait' };
  if (!self.hasData) return { action: 'wait' };
  const eligible = alive.filter((p) => p.hasData).map((p) => p.id);
  const outranked = eligible.some((id) => rankOf(cfg, id) < myRank);
  return outranked ? { action: 'wait' } : { action: 'promote' };
}

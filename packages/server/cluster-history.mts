// packages/server/cluster-history.mts
// 多入口 relay（docs/multi-relay.md 第 3 节）：一份数据的来历，和两份数据怎么比新旧。纯函数。
//
// 来历是一串任期：这份数据先后由哪几任主写过、各写了多久（毫秒）。主接任时在后面加一段，边服务边把最后一段往上加；
// 跟随者每次同步完抄主的。每段有自己的 id，所以拿两份来历一对就知道它们是一前一后，还是从哪一段分了岔、岔开之后各写了多久。
// 里面只有 id、届数和时长，没有时刻，几台机器的时钟差多少都不影响。
import type { ClusterConfig } from './cluster-config.mts';
import { rankOf } from './cluster-config.mts';

export interface Reign {
  /** 每一任一个。旧版主的是「节点@届数」（oldReignId）：谁跟过它都写得出同一个。 */
  id: string;
  by: string;
  term: number;
  /** 写了多久。旧版主的是跟随者量的，各台可能不一样（sides）。 */
  ms: number;
  /** 旧版主的任期。 */
  old?: true;
  /**
   * 刚启动、没有别的节点作证就当了主：手里可能是换主之前的旧数据。
   * 每台都核对过、没有更新的数据之后去掉；只有届数的旧状态文件（parseState）里那一段也先记成这样。
   */
  cold?: true;
  /** 跟过这一任的节点 → 它第一次来取数据时这一任写了多久。 */
  with?: Readonly<Record<string, number>>;
}
export type History = readonly Reign[];

/** 只留最近这么多任。掐头之后对不上共同任期的，按届数比（compareHistory）。 */
export const MAX_REIGNS = 32;

export const oldReignId = (node: string, term: number): string => `${node}@${term}`;

export function append(history: History, reign: Reign): History {
  return [...history, reign].slice(-MAX_REIGNS);
}

/**
 * 同一任里一边比另一边多写多少以内不算分岔：主每 failoverMs 才记一次时长，跟随者抄的是记下的，主停掉前最后一两秒也可能没同步到。
 * 真的隔开时，另一边最早也要两倍 failoverMs 减两轮之后才接任，那时已经多写了不止这么多。
 */
export const forkSlackMs = (cfg: ClusterConfig): number => 1.5 * cfg.failoverMs;

/** 核对过的最后一任的届数：第一段 cold 之前的那一段；没有就是 0。 */
export function solidTerm(history: History): number {
  const cold = history.findIndex((r) => r.cold);
  return (cold < 0 ? history.at(-1) : history[cold - 1])?.term ?? 0;
}

/** x 里最后一段两边都有的任期，在两边各排第几。 */
function shared(x: History, y: History): [number, number] | null {
  for (let i = x.length - 1; i >= 0; i--) {
    const j = y.findIndex((r) => r.id === x[i]!.id);
    if (j >= 0) return [i, j];
  }
  return null;
}

interface Side { /** 共同的那一任 */ root: Reign; /** 在它里面多写的 */ extra: number; tail: History }
const written = ({ extra, tail }: Side): number => tail.reduce((ms, r) => ms + r.ms, extra);

function sides(x: History, y: History): [Side, Side] | null {
  const at = shared(x, y);
  if (!at) return null;
  const [rx, ry] = [x[at[0]]!, y[at[1]]!];
  const [tx, ty] = [x.slice(at[0] + 1), y.slice(at[1] + 1)];
  // 旧版主的时长各台量的不一样，不能说明谁多写了；只有另一边是没人作证接着写的，才拿来看它是不是从更早的一份开始的
  const trust = (other: History) => !rx.old || !!other[0]?.cold;
  const extra = rx.ms - ry.ms;
  return [{ root: rx, extra: trust(ty) ? Math.max(0, extra) : 0, tail: tx }, { root: ry, extra: trust(tx) ? Math.max(0, -extra) : 0, tail: ty }];
}

/** 只为旧版主，旧版都没有了就删：共同的那一任是旧版主的，接着写的就是它自己（升级之后另记一任）。 */
const upgraded = ({ root, tail }: Side): boolean => !!root.old && tail[0]?.by === root.by;

/**
 * 岔开之后先看是哪一种：接着写原来那一任的（原来的主），或不少于一半的节点（至少两台）都在这一边的，2；其余正当接任的，1；
 * 单独启动的，0：它手里可能是换主之前的旧数据。
 * 跟着写了满 failoverMs 的才算在这一边：刚连通时别的节点可能已经转过来跟它了。
 */
function standing(s: Side, cfg: ClusterConfig): number {
  const { extra, tail } = s;
  const side = new Set(tail.flatMap((r) => [r.by, ...Object.entries(r.with ?? {}).filter(([, at]) => r.ms - at >= cfg.failoverMs).map(([id]) => id)]));
  const count = cfg.nodes.filter((n) => side.has(n.id)).length;
  if (extra || (upgraded(s) && !tail[0]!.cold) || (count > 1 && 2 * count >= cfg.nodes.length)) return 2;
  return tail[0]!.cold ? 0 : 1;
}

/**
 * > 0：x 比 y 新，该留下 x；0：一样新。
 *   - 一份是另一份接着往下写的：接着写的新，不管各写了多久；
 *   - 分了岔：一边写得比另一边的两倍还久就留下它；否则先看是哪一种（standing），再看最后写它的那台的排名。
 *     不看谁手里拿着：n3 手里是 n2 写的，就按 n2 算；
 *     从旧版主那一任岔开的，它在岔开之后又写了多久没有记下来：不看时长，只有那台主自己升级之后接着写的那边还能凭时长留下；
 *   - 没有共同的任期（中间经过旧版主，或早就掐掉了）：核对过的届数大的新。
 * ranked = false：不看排名，那时 0 是分不出（在服务的主不会只因为排名就被回来的节点换下，cluster-election.mts）。
 * 分岔不止两边时这个比较可能绕成圈，挑一台要用 cluster-election.mts 的 freshest，不能只看两两结果。
 */
export function compareHistory(x: History, y: History, cfg: ClusterConfig, ranked = true): number {
  const both = sides(x, y);
  if (!both) return solidTerm(x) - solidTerm(y) || (x.at(-1)?.term ?? 0) - (y.at(-1)?.term ?? 0) || x.length - y.length;
  const [a, b] = both;
  if (!a.tail.length && !b.tail.length) return a.extra - b.extra;
  const slackMs = forkSlackMs(cfg);
  const [sx, sy] = both.map((s) => ({ ...s, extra: s.extra > slackMs ? s.extra : 0 })) as [Side, Side];
  if (!sx.extra && !sx.tail.length) return -1;
  if (!sy.extra && !sy.tail.length) return 1;
  const [mx, my] = [written(sx), written(sy)];
  const long = mx > 2 * my ? sx : my > 2 * mx ? sy : null;
  // 只为旧版主：旧版都没有了，unmeasured、upgraded（standing 里也用）和 Side 的 root 一起删
  const unmeasured = !!sx.root.old && sx.tail.length > 0 && sy.tail.length > 0;
  if (long && (!unmeasured || upgraded(long))) return mx - my;
  const rank = (h: History) => { const at = rankOf(cfg, h.at(-1)!.by); return at < 0 ? Infinity : at; };
  return standing(sx, cfg) - standing(sy, cfg) || (ranked ? Math.sign(rank(y) - rank(x)) || mx - my : 0);
}

/** x 里有、y 里没有的写入一共多久；对不上共同任期、又不是空的，算无穷。 */
export function exclusiveMs(x: History, y: History): number {
  const both = sides(x, y);
  if (!both) return x.length ? Infinity : 0;
  return written(both[0]);
}

/**
 * 用 y 盖掉 x 会不会丢掉 y 没有的写入，只用来决定要不要先备份（选主不看它）：多写了一点也算，多出一整任（哪怕刚开始）也算。
 * 从旧版主那一任岔开、由别的节点接着写的一律算：那一任各台量的不一样，量到的不比它多也可能真的多写了，宁可多备份一次。
 */
export function losesWrites(x: History, y: History): boolean {
  const at = shared(x, y);
  if (!at) return x.length > 0;
  const [root, next] = [x[at[0]]!, y[at[1] + 1]];
  return at[0] < x.length - 1 || root.ms > y[at[1]]!.ms || (!!root.old && !!next && next.by !== root.by);
}

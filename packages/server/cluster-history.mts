// packages/server/cluster-history.mts
// 多入口 relay（docs/multi-relay.md 第 3 节）：一份数据的来历，和两份数据怎么比新旧。纯函数。
//
// 来历是一串任期：这份数据先后由哪几任主写过、各写了多久（毫秒）。主接任时在后面加一段，边服务边把最后一段往上加；
// 跟随者每次同步完抄主的。每段有自己的 id，所以拿两份来历一对就知道它们是一前一后，还是从哪一段分了岔、岔开之后各写了多久。
// 里面只有 id、届数和时长，没有时刻，几台机器的时钟差多少都不影响。
import type { ClusterConfig } from './cluster-config.mts';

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

interface Side { /** 共同的那一任里多写的 */ extra: number; tail: History }

function sides(x: History, y: History): [Side, Side] | null {
  const at = shared(x, y);
  if (!at) return null;
  const [rx, ry] = [x[at[0]]!, y[at[1]]!];
  const [tx, ty] = [x.slice(at[0] + 1), y.slice(at[1] + 1)];
  // 旧版主的时长各台量的不一样，不能说明谁多写了；只有另一边是没人作证接着写的，才拿来看它是不是从更早的一份开始的
  const trust = (other: History) => !rx.old || !!other[0]?.cold;
  const extra = rx.ms - ry.ms;
  return [{ extra: trust(ty) ? Math.max(0, extra) : 0, tail: tx }, { extra: trust(tx) ? Math.max(0, -extra) : 0, tail: ty }];
}

/**
 * 岔开之后的分量：接着写原来那一任的（原来的主）加倍，从 cold 那一任起减半，其余按写了多久。
 * 岔开后先正当接过任的，后来自己单独重启过也不减：可疑的只是它之后有没有别人接它的班，不是它比另一边旧。
 */
function weight({ extra, tail }: Side): number {
  const sum = (part: History) => part.reduce((ms, r) => ms + r.ms, 0);
  if (!extra && !tail[0]!.cold) return sum(tail);
  const cold = tail.findIndex((r) => r.cold);
  const solid = extra + sum(cold < 0 ? tail : tail.slice(0, cold));
  return (extra ? 2 : 1) * solid + (cold < 0 ? 0 : 0.5 * sum(tail.slice(cold)));
}

/**
 * > 0：x 比 y 新，该留下 x；0：一样新。
 *   - 一份是另一份接着往下写的：接着写的新，不管各写了多久；
 *   - 分了岔：按 weight。所以隔开时原来的主留下，中间重启几次都一样；拿着换主之前的旧数据、自己开机当了主的，
 *     只有写得比另一边的两倍还久才留下（另一边整个停着，只有它在服务）；
 *   - 没有共同的任期（中间经过旧版主，或早就掐掉了）：核对过的届数大的新。
 * 分岔不止两边时这个比较可能绕成圈，挑一台要用 cluster-election.mts 的 freshest，不能只看两两结果。
 */
export function compareHistory(x: History, y: History, slackMs: number): number {
  const both = sides(x, y);
  if (!both) return solidTerm(x) - solidTerm(y) || (x.at(-1)?.term ?? 0) - (y.at(-1)?.term ?? 0) || x.length - y.length;
  const [a, b] = both;
  if (!a.tail.length && !b.tail.length) return a.extra - b.extra;
  const [sx, sy] = both.map((s) => ({ extra: s.extra > slackMs ? s.extra : 0, tail: s.tail })) as [Side, Side];
  if (!sx.extra && !sx.tail.length) return -1;
  if (!sy.extra && !sy.tail.length) return 1;
  return weight(sx) - weight(sy);
}

/** x 里有、y 里没有的写入一共多久；对不上共同任期、又不是空的，算无穷。 */
export function exclusiveMs(x: History, y: History): number {
  const both = sides(x, y);
  if (!both) return x.length ? Infinity : 0;
  return both[0].tail.reduce((ms, r) => ms + r.ms, both[0].extra);
}

/** 用 y 盖掉 x 会丢掉 y 没有的写入：多写了一点也算，多出一整任（哪怕刚开始）也算。 */
export function losesWrites(x: History, y: History): boolean {
  const both = sides(x, y);
  return both ? both[0].extra > 0 || both[0].tail.length > 0 : x.length > 0;
}

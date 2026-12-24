// packages/server/cluster-config.mts
// 多入口 relay（docs/multi-relay.md）：集群配置与节点之间的鉴权。
//
// 配置放在 relay 数据目录（users.db 所在目录）的 cluster.json，每台 relay 一份，除 self 外内容相同：
//   { "self": "a", "secret": "<共享密钥>", "nodes": [{ "id": "a", "url": "http://100.64.0.1:3000" }, …] }
// nodes 的顺序就是优先级：没有主的时候，活着的节点里数据最新的当主，一样新就是排在最前的那台。
// 没有这个文件就是单机 relay，行为和以前完全一样。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface ClusterNode { id: string; url: string }

export interface ClusterConfig {
  self: string;
  /** 本节点是加入集群的开发机（docs/multi-relay.md 第 8 节）：self 不在 nodes（固定节点）里，在同步来的成员名单里 */
  member: boolean;
  secret: string;
  nodes: ClusterNode[];
  /** 问一轮其他节点状态、跟一轮数据的间隔。 */
  pollMs: number;
  /**
   * 一台节点这么久不答话就算失联；主失联之后再等这么久才换主（等它重启回来）。
   * 所以从主最后一次答话到接任大约是两倍，默认 15 秒左右。
   */
  failoverMs: number;
  /** 刚启动、每台都答过话但没有主时，先等这么久再接任。 */
  startupMs: number;
  /** 刚启动、还有节点没答话时，等这么久再接任：可能是网络还没起来，或者主正好在重启。默认 2 × failoverMs + startupMs。 */
  isolatedMs: number;
}

export const CLUSTER_FILE = 'cluster.json';
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,62}$/i;
const MIN_SECRET = 32;
/** 节点之间的签名在这个时间窗内有效（两台机器的时钟差也得在里面）。 */
const SIGNATURE_WINDOW_MS = 60_000;
export const AUTH_HEADER = 'x-hare-cluster';

function nodeUrl(raw: unknown, where: string): string {
  if (typeof raw !== 'string') throw new Error(`${where}.url 必须是字符串`);
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error(`${where}.url 不是合法地址: ${raw}`); }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.pathname !== '/' || u.search || u.hash || u.username || u.password) {
    throw new Error(`${where}.url 要写成 http(s)://主机:端口（不带路径）: ${raw}`);
  }
  return u.origin;
}

function positive(raw: unknown, fallback: number, where: string): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) throw new Error(`${where} 必须是正数`);
  return raw;
}

/** 校验并补默认值。错误信息指明哪一项错了，relay 启动时直接报出来。 */
export function parseClusterConfig(raw: unknown): ClusterConfig {
  if (!raw || typeof raw !== 'object') throw new Error('cluster.json 必须是一个对象');
  const r = raw as Record<string, unknown>;
  if (typeof r.secret !== 'string' || r.secret.length < MIN_SECRET) throw new Error(`cluster.json 的 secret 至少 ${MIN_SECRET} 个字符`);
  if (!Array.isArray(r.nodes) || r.nodes.length < 2) throw new Error('cluster.json 的 nodes 至少要两台');
  const seen = new Set<string>();
  const nodes = r.nodes.map((n: unknown, i: number) => {
    const node = (n || {}) as Record<string, unknown>;
    if (typeof node.id !== 'string' || !ID_RE.test(node.id)) throw new Error(`nodes[${i}].id 只能用字母、数字、点、横线、下划线`);
    if (seen.has(node.id)) throw new Error(`nodes 里 ${node.id} 重复了`);
    seen.add(node.id);
    return { id: node.id, url: nodeUrl(node.url, `nodes[${i}]`) };
  });
  const member = r.member === true;
  const self = typeof r.self === 'string' ? r.self : '';
  if (member ? !ID_RE.test(self) || seen.has(self) : !seen.has(self)) {
    throw new Error(member ? 'cluster.json 的 self（加入的开发机）不能和 nodes 里的固定节点同名' : 'cluster.json 的 self 必须是 nodes 里的一个 id');
  }
  const pollMs = positive(r.pollMs, 1000, 'pollMs');
  const failoverMs = positive(r.failoverMs, 8000, 'failoverMs');
  const startupMs = positive(r.startupMs, 3000, 'startupMs');
  return {
    self, member, secret: r.secret, nodes, pollMs, failoverMs, startupMs,
    isolatedMs: positive(r.isolatedMs, 2 * failoverMs + startupMs, 'isolatedMs'),
  };
}

/** 数据目录里有 cluster.json 就读出来；没有返回 null（单机 relay）。 */
export function loadClusterConfig(dataDir: string): ClusterConfig | null {
  const file = path.join(dataDir, CLUSTER_FILE);
  if (!fs.existsSync(file)) return null;
  return parseClusterConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
}

function mac(secret: string, text: string): string {
  return crypto.createHmac('sha256', secret).update(text).digest('base64url');
}

/** 节点之间每个请求带的签名：谁发的、什么时候、请求的是哪个方法和路径。 */
export function signRequest(cfg: ClusterConfig, method: string, pathWithQuery: string, now = Date.now()): string {
  const base = `${cfg.self}.${now}`;
  return `${base}.${mac(cfg.secret, `${base}.${method.toUpperCase()} ${pathWithQuery}`)}`;
}

/** 验签：通过返回发请求的节点 id，否则 null。只认 nodes 里的节点（含已并进来的成员）、时间窗内的签名。 */
export function verifyRequest(cfg: ClusterConfig, header: unknown, method: string, pathWithQuery: string, now = Date.now()): string | null {
  if (typeof header !== 'string') return null;
  const parts = /^(.+)\.(\d+)\.([\w-]+)$/.exec(header);   // 节点 id 里可以有点（laptop-a.local），从右边数
  if (!parts) return null;
  const [, id, ts, sig] = parts as unknown as [string, string, string, string];
  if (!cfg.nodes.some((n) => n.id === id)) return null;
  const at = Number(ts);
  if (!Number.isSafeInteger(at) || Math.abs(now - at) > SIGNATURE_WINDOW_MS) return null;
  const want = Buffer.from(mac(cfg.secret, `${id}.${ts}.${method.toUpperCase()} ${pathWithQuery}`));
  const got = Buffer.from(sig);
  return got.length === want.length && crypto.timingSafeEqual(got, want) ? id : null;
}

export function rankOf(cfg: ClusterConfig, id: string): number {
  return cfg.nodes.findIndex((n) => n.id === id);
}

export function nodeById(cfg: ClusterConfig, id: string): ClusterNode | undefined {
  return cfg.nodes.find((n) => n.id === id);
}

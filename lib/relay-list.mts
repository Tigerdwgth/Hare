// lib/relay-list.mts
// 多入口 relay（docs/multi-relay.md 第 6 节）：daemon 记住集群里的几台 relay，当前这台连不上时换下一台。
//
// relay 在 relay_hello 里带上 cluster: { leader, nodes: [{ id, url: 'http(s)://主机:端口' }] }。
// daemon 把它换成 WebSocket 地址（沿用配置里 centralServer.url 的路径，比如 /ws），主排第一，
// 存到 <HARE_HOME>/relays.json；下次启动时配置里那台连不上，也能直接去连别的。
// 配置里的 centralServer.url 换了，旧的记录作废（可能是另一个集群）。
import fs from 'node:fs';

export interface ClusterHint { leader?: unknown; nodes?: unknown }

interface Saved { configured: string; urls: string[] }

/** http(s)://主机:端口 → ws(s)://主机:端口<path>；不合法返回 null。 */
function toWs(nodeUrl: unknown, wsPath: string): string | null {
  if (typeof nodeUrl !== 'string') return null;
  let u: URL;
  try { u = new URL(nodeUrl); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  return `${u.protocol === 'https:' ? 'wss:' : 'ws:'}//${u.host}${wsPath}`;
}

/** relay_hello 的 cluster 字段 → WebSocket 地址列表（主在最前）。字段不合法返回空列表。 */
export function urlsFromHint(hint: ClusterHint | undefined, configuredUrl: string): string[] {
  if (!hint || !Array.isArray(hint.nodes)) return [];
  let wsPath = '/ws';
  try { wsPath = new URL(configuredUrl).pathname + new URL(configuredUrl).search; } catch { /* 用默认 */ }
  const nodes = hint.nodes.filter((n): n is { id: unknown; url: unknown } => !!n && typeof n === 'object');
  const leader = nodes.filter((n) => n.id === hint.leader);
  const urls: string[] = [];
  for (const n of [...leader, ...nodes]) {
    const ws = toWs(n.url, wsPath);
    if (ws && !urls.includes(ws)) urls.push(ws);
  }
  return urls;
}

export class RelayList {
  readonly #file: string;
  readonly #configured: string;
  #learned: string[];

  constructor(file: string, configuredUrl: string) {
    this.#file = file;
    this.#configured = configuredUrl;
    this.#learned = this.#load();
  }

  /** 依次尝试的地址：集群告诉过的（主在前），再加配置里那台。 */
  candidates(): string[] {
    return [...new Set([...this.#learned, this.#configured])];
  }

  /** 收到 relay_hello 的 cluster 字段：更新并落盘。列表没变不写。 */
  learn(hint: ClusterHint | undefined): void {
    const urls = urlsFromHint(hint, this.#configured);
    if (!urls.length || urls.join('\n') === this.#learned.join('\n')) return;
    this.#learned = urls;
    const saved: Saved = { configured: this.#configured, urls };
    try {
      fs.writeFileSync(this.#file, JSON.stringify(saved, null, 2) + '\n', { mode: 0o600 });
    } catch (error) {
      console.error(`[ws-client] 记不下 relay 列表（${this.#file}）：${(error as Error).message}`);
    }
  }

  #load(): string[] {
    try {
      const saved = JSON.parse(fs.readFileSync(this.#file, 'utf8')) as Saved;
      if (saved.configured !== this.#configured || !Array.isArray(saved.urls)) return [];
      return saved.urls.filter((u) => typeof u === 'string' && /^wss?:\/\//.test(u));
    } catch { return []; }
  }
}

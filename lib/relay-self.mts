// lib/relay-self.mts
// 用这台机器的令牌问 relay「认不认我、看不看得到我在线、我报的是哪个版本」（GET /api/machines/self，docs/install.md 第 5、7 节）。
// `hare doctor` 查连通性与令牌、`hare setup` 确认连上、`hare upgrade` 确认新版本真的连上了，都用它。
//
// 与 daemon 连 relay 走同一条路：centralServer.url 推出 HTTP 前缀（lib/join.js 的 resolveServerUrls），
// 配了 SOCKS5 代理（TAILSCALE_SOCKS5 / centralServer.socks5Proxy，见 lib/daemon.js）就经同一个代理。
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import type { Agent } from 'node:http';
import joinLib from './join.js';
import configLib from './config.js';

const require = createRequire(import.meta.url);

export interface SelfInfo {
  machineId: string;
  bound: boolean;
  online: boolean;
  daemon: { version: string | null; commit: string | null; node: string | null; backend: string | null } | null;
  relay: { version: string; commit: string | null } | null;
}

export type SelfResult =
  | { kind: 'ok'; httpBase: string; body: SelfInfo }
  /** 网络层失败（连不上、超时、代理不通）。 */
  | { kind: 'unreachable'; httpBase: string; error: string }
  | { kind: 'unauthorized'; httpBase: string }
  /** relay 太旧，没有这个接口。 */
  | { kind: 'unsupported'; httpBase: string }
  | { kind: 'http'; httpBase: string; status: number }
  /** 配置里没有 relay 地址或令牌。 */
  | { kind: 'unconfigured' };

/** daemon 连 relay 用的 SOCKS5 代理（与 lib/daemon.js 同一个判据）。 */
export function socksProxy(cfg: { centralServer?: { socks5Proxy?: string } } = configLib.loadConfig()): string | null {
  const env = process.env.TAILSCALE_SOCKS5;
  if (env && env !== 'disabled') return env;
  return cfg.centralServer?.socks5Proxy || null;
}

function get(url: string, headers: Record<string, string>, { agent, timeoutMs }: { agent?: Agent; timeoutMs: number }): Promise<{ status: number; text: string }> {
  const lib = url.startsWith('https:') ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.get(url, { headers, agent, timeout: timeoutMs }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode || 0, text }));
    });
    req.on('timeout', () => req.destroy(new Error(`${timeoutMs / 1000} 秒内没有响应`)));
    req.on('error', reject);
  });
}

export async function fetchSelf({ timeoutMs = 10000 }: { timeoutMs?: number } = {}): Promise<SelfResult> {
  const cfg = configLib.loadConfig();
  const cs = cfg.centralServer || {};
  if (!cs.url || !cs.machineToken) return { kind: 'unconfigured' };
  const { httpBase } = joinLib.resolveServerUrls(cs.url);
  const proxy = socksProxy(cfg);
  const agent = proxy ? new (require('socks-proxy-agent').SocksProxyAgent)(proxy) as Agent : undefined;
  const headers: Record<string, string> = { 'x-machine-token': cs.machineToken, 'x-machine-id': configLib.getMachineId() };
  let res: { status: number; text: string };
  try {
    res = await get(`${httpBase}/api/machines/self`, headers, { agent, timeoutMs });
  } catch (e) {
    return { kind: 'unreachable', httpBase, error: `${(e as Error).message}${proxy ? `（经 SOCKS5 代理 ${proxy}）` : ''}` };
  }
  if (res.status === 401) return { kind: 'unauthorized', httpBase };
  if (res.status === 404) return { kind: 'unsupported', httpBase };
  if (res.status !== 200) return { kind: 'http', httpBase, status: res.status };
  return { kind: 'ok', httpBase, body: JSON.parse(res.text) as SelfInfo };
}

/**
 * 等 relay 上看到这台机器在线（且满足 accept）。超时返回最后一次的结果。
 * @param accept 在线之外的额外条件（升级：上报的是新版本）
 */
export async function waitOnline({ timeoutMs, accept = () => true }: { timeoutMs: number; accept?: (body: SelfInfo) => boolean }): Promise<{ ok: boolean; last: SelfResult }> {
  const deadline = Date.now() + timeoutMs;
  let last: SelfResult = { kind: 'unconfigured' };
  for (;;) {
    last = await fetchSelf({ timeoutMs: Math.min(5000, Math.max(1000, deadline - Date.now())) });
    if (last.kind === 'ok' && last.body.online && accept(last.body)) return { ok: true, last };
    if (last.kind === 'unconfigured' || last.kind === 'unauthorized' || Date.now() >= deadline) return { ok: false, last };
    await new Promise((r) => { setTimeout(r, 500); });
  }
}

/** 给人看的一句话（doctor / setup / upgrade 失败时用）。 */
export function describeSelf(r: SelfResult): string {
  switch (r.kind) {
    case 'ok': return r.body.online ? `relay（${r.httpBase}）看得到这台机器在线` : `relay（${r.httpBase}）认这台机器的令牌，但此刻看不到它在线（daemon 没连上）`;
    case 'unreachable': return `连不上 relay ${r.httpBase}：${r.error}`;
    case 'unauthorized': return `relay ${r.httpBase} 不认这台机器的令牌（无效或已被撤销）`;
    case 'unsupported': return `relay ${r.httpBase} 版本较旧，没有 /api/machines/self（升级 relay 后才能做这项检查）`;
    case 'http': return `relay ${r.httpBase} 返回 HTTP ${r.status}`;
    case 'unconfigured': return '配置里没有 relay 地址或机器令牌（还没 hare join）';
  }
}

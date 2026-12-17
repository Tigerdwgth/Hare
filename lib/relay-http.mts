// lib/relay-http.mts
// 开发机连 relay 的那一层：证书怎么校验、要不要经 SOCKS5 代理、HTTP 请求怎么发、证书校验失败时怎么跟人说。
// daemon 的 WebSocket（lib/ws-client.js）、`hare join` / `hare invite`（lib/join.js）、`hare doctor` / `setup` / `upgrade`
// 问 relay「认不认我」（lib/relay-self.mts）、用量上报（lib/usage-collector.js）都走这里，证书规则只有一份。
//
// 证书默认**校验**（系统 CA）。配置在 ~/.hare/config.json 的 centralServer 里（docs/install.md「relay 证书校验」）：
//   caFile                 额外信任的 CA 证书（PEM，给自签 / 内网 CA 用）；相对路径按配置目录算。系统 CA 照样信任
//   insecureSkipTlsVerify  true = 不校验证书。能劫持网络的人可以冒充 relay、拿走机器令牌并在这台机器上执行命令
// ws:// / http:// 明文的 relay 不涉及证书，这两项对它不起作用。
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import tls from 'node:tls';
import { createRequire } from 'node:module';
import type { Agent } from 'node:http';
import configLib from './config.js';
import paths from './paths.js';

const require = createRequire(import.meta.url);

export interface RelayTlsSettings {
  caFile?: string;
  insecureSkipTlsVerify?: boolean;
}

/** 直接展开进 https.request / new WebSocket 的选项。 */
export interface RelayTlsOptions {
  rejectUnauthorized: boolean;
  ca?: string[];
}

/** caFile 的绝对路径（相对路径按配置目录算）。 */
export function resolveCaFile(caFile: string): string {
  return path.resolve(paths.getBaseDir(), caFile);
}

/**
 * 按 centralServer 的配置算出 TLS 选项。caFile 读不出来直接抛错（说清是哪个文件）：
 * 配了 CA 却悄悄退回「只信系统 CA」，连自签 relay 时报的就成了不相干的「证书不受信任」。
 */
export function relayTlsOptions(cs: RelayTlsSettings = configLib.loadConfig().centralServer || {}): RelayTlsOptions {
  if (cs.insecureSkipTlsVerify === true) return { rejectUnauthorized: false };
  if (!cs.caFile) return { rejectUnauthorized: true };
  const file = resolveCaFile(cs.caFile);
  let pem: string;
  try {
    pem = fs.readFileSync(file, 'utf8');
  } catch (e) {
    throw new Error(`centralServer.caFile 读不出来：${file}（${(e as NodeJS.ErrnoException).code || (e as Error).message}）`);
  }
  if (!pem.includes('-----BEGIN CERTIFICATE-----')) throw new Error(`centralServer.caFile 不是 PEM 格式的证书：${file}`);
  // ca 会替换掉默认的信任列表；把系统 CA 一起带上，relay 以后换成公共 CA 签的证书也照样连得上
  return { rejectUnauthorized: true, ca: [...tls.rootCertificates, pem] };
}

/** daemon 连 relay 用的 SOCKS5 代理（与 lib/daemon.js 同一个判据：环境变量优先，其次配置）。 */
export function socksProxy(cfg: { centralServer?: { socks5Proxy?: string; tailcatAddress?: string } } = configLib.loadConfig()): string | null {
  if (cfg.centralServer?.tailcatAddress) return null;
  const env = process.env.TAILSCALE_SOCKS5;
  if (env && env !== 'disabled') return env;
  return cfg.centralServer?.socks5Proxy || null;
}

export function socksAgent(proxy: string | null): Agent | undefined {
  return proxy ? new (require('socks-proxy-agent').SocksProxyAgent)(proxy) as Agent : undefined;
}

// ── 证书校验失败的识别与说明 ─────────────────────────────────────

/** OpenSSL / Node 报「证书没通过校验」的错误码 → 给人看的一句话。不在表里的 TLS 错误（握手协议不匹配之类）按网络故障处理。 */
const TLS_VERIFY_REASONS: Record<string, string> = {
  DEPTH_ZERO_SELF_SIGNED_CERT: '自签证书',
  SELF_SIGNED_CERT_IN_CHAIN: '证书链里有不受信任的自签 CA',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: '签发证书的 CA 不受信任',
  UNABLE_TO_GET_ISSUER_CERT: '找不到签发证书的 CA',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: '本机不信任签发证书的 CA',
  CERT_UNTRUSTED: '证书不受信任',
  CERT_HAS_EXPIRED: '证书已过期',
  CERT_NOT_YET_VALID: '证书还没到生效时间',
  CERT_REVOKED: '证书已被吊销',
  CERT_SIGNATURE_FAILURE: '证书签名校验失败',
  ERR_TLS_CERT_ALTNAME_INVALID: '证书上的域名 / IP 与 relay 地址对不上',
  HOSTNAME_MISMATCH: '证书上的域名与 relay 地址对不上',
};

/** 是证书校验失败就返回错误码，否则 null。fetch 之类会把底层错误包在 cause 里，一并看。 */
export function tlsVerifyCode(err: unknown): string | null {
  for (let e = err as { code?: unknown; cause?: unknown } | undefined, depth = 0; e && depth < 4; e = e.cause as typeof e, depth += 1) {
    if (typeof e.code === 'string' && e.code in TLS_VERIFY_REASONS) return e.code;
  }
  return null;
}

export function tlsReason(code: string): string {
  return TLS_VERIFY_REASONS[code] || code;
}

/**
 * 证书校验失败时的两种修法。flags = true 时按 `hare join` 的参数写（还没有配置文件），否则按配置文件写。
 */
export function tlsFixes({ flags = false }: { flags?: boolean } = {}): string {
  const cfg = paths.getConfigPath();
  return flags
    ? [
      'relay 用的是自签 / 内网 CA 签的证书：把 CA 证书（自签就是证书本身，PEM）拷到这台机器上，加参数 --ca-file <证书路径>；',
      '确实不想校验（只在可信网络里）：加 --insecure-skip-tls-verify —— 能劫持网络的人可以冒充 relay、拿到机器令牌并在这台机器上执行命令。',
    ].join('\n')
    : [
      `relay 用的是自签 / 内网 CA 签的证书：把 CA 证书（自签就是证书本身，PEM）拷到这台机器上，在 ${cfg} 的 centralServer 里写 "caFile": "<证书路径>"，再重启 daemon；`,
      `确实不想校验（只在可信网络里）：在 centralServer 里写 "insecureSkipTlsVerify": true，再重启 daemon —— 能劫持网络的人可以冒充 relay、拿到机器令牌并在这台机器上执行命令。`,
    ].join('\n');
}

export function describeTlsFailure(code: string, target: string): string {
  return `relay ${target} 的 TLS 证书没通过校验（${code}：${tlsReason(code)}）`;
}

// ── HTTP 请求 ────────────────────────────────────────────────

export interface RelayRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  tls?: RelayTlsOptions;
  agent?: Agent;
}

export interface RelayResponse {
  status: number;
  text: string;
}

/** 发一个 HTTP(S) 请求给 relay，读完整个响应体。不跟随跳转（relay 的接口不跳）。 */
export function relayRequest(url: string, { method = 'GET', headers = {}, body, timeoutMs = 10000, tls: tlsOpts = { rejectUnauthorized: true }, agent }: RelayRequestOptions = {}): Promise<RelayResponse> {
  const secure = url.startsWith('https:');
  const lib = secure ? https : http;
  const all: Record<string, string | number> = { ...headers };
  if (body !== undefined) all['Content-Length'] = Buffer.byteLength(body);
  return new Promise((resolve, reject) => {
    const req = lib.request(url, { method, headers: all, agent, timeout: timeoutMs, ...(secure ? tlsOpts : {}) }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode || 0, text }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`${timeoutMs / 1000} 秒内没有响应`)));
    req.on('error', reject);
    req.end(body);
  });
}

/** fetch 的一个子集（join / invite / 用量上报原来用全局 fetch，它不认自定义 CA）。 */
export interface RelayFetchResponse {
  ok: boolean;
  status: number;
  text(): Promise<string>;
  json(): Promise<unknown>;
}

export async function relayFetch(url: string, init: RelayRequestOptions = {}): Promise<RelayFetchResponse> {
  const { status, text } = await relayRequest(url, init);
  return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) };
}

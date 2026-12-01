// packages/server/outbound-guard.mts
// relay「替用户」向外发请求时的守门（docs/notifications.md 第 6 节）。目的地址是用户提交的（推送订阅的 endpoint、飞书 webhook），
// 不设防的话任何登录用户都能让 relay 去 POST 一个内网地址 —— 多租户托管下这就是 SSRF 跳板。两道关：
//
//   1. 地址本身（checkUrl，保存设置时与发送前各查一次）：必须是规范写法的 https、不带用户名密码、不指定端口、主机名不以点结尾，
//      主机名属于这一类请求的白名单（下面带出处的清单 + relay 环境变量追加的）；
//   2. 实际连接（prepare / post）：解析一次 DNS，所有解析结果都不能落在回环、私有网段、链路本地、CGNAT、IPv6 ULA / 链路本地 / 映射地址、
//      元数据地址等特殊段里；之后**按这次解析出的地址连接**（Agent 的 lookup 只回这一组地址），TLS 的 SNI 与证书校验、Host 头仍用原主机名
//      —— 校验的地址就是连接的地址，DNS 重绑定换不了目标。不跟随跳转（https.request 本来就不跟，推送 / 飞书也不该跳）。
//
// 以后 relay 再有「代用户发请求」的地方（webhook、回调……）也走这里：在 CHANNELS 里加一类白名单即可。
//
// 测试与自建推送服务的人用 relay 的环境变量放行（不是「测试就放行」的后门，产品里同样可用、默认关闭）：
//   HARE_PUSH_EXTRA_HOSTS / HARE_FEISHU_EXTRA_HOSTS  逗号分隔的追加主机：`push.example.com`、`*.push.example.com`（子域）、`push.example.com:8443`（只认这个端口）
//   HARE_OUTBOUND_ALLOW_PRIVATE=1                    允许回环 / 私有网段 / CGNAT / ULA（自建推送服务在内网时）；链路本地、元数据地址等仍然拒绝
//   HARE_OUTBOUND_CA_FILE                            额外信任的 CA（PEM），自建推送服务用内网 CA 时
import dns from 'node:dns';
import fs from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import type { LookupAddress } from 'node:dns';

export type Channel = 'push' | 'feishu' | 'feishu-docs';

export interface HostRule {
  host: string;
  /** true = host 的任意子域（`*.push.apple.com`），不含 host 本身。 */
  suffix: boolean;
  /** 只认这个端口；不给 = 只认默认端口（URL 里不写端口）。 */
  port?: number;
}

/**
 * 推送服务（Web Push endpoint 的主机名）。出处（2026-11-30 查证）：
 *   - Chrome / Edge 的 FCM：Chromium components/push_messaging/push_messaging_constants.cc，
 *     kPushMessagingGcmEndpoint = "https://fcm.googleapis.com/fcm/send/"、kPushMessagingWebpushEndpoint = "https://fcm.googleapis.com/wp/"
 *     （同文件里的 jmt17.google.com 是 staging，不收）；
 *   - Firefox 的 autopush：mozilla-services/autopush-rs docs/src/http.md，endpoint 形如 "https://updates.push.services.mozilla.com/wpush/v1/…"；
 *   - Safari / iOS 的 APNs：Apple「Sending web push notifications in web apps and browsers」，
 *     "If your network infrastructure limits which URLs your server can access, allow access for https://*.push.apple.com"；
 *   - Windows（旧版 Edge / WNS）：Microsoft Learn「Adding WNS Traffic to the Firewall Allowlist」，CloudServiceDNS = "*.notify.windows.com"。
 * 对照：开源推送服务 ntfy 的 server/server_webpush.go 用的是同一组（另收 jmt17.google.com 与 *.mozaws.net，后者是 Mozilla 旧的 / 测试用域名，这里不收）。
 */
export const PUSH_HOSTS: readonly HostRule[] = Object.freeze([
  { host: 'fcm.googleapis.com', suffix: false },
  { host: 'updates.push.services.mozilla.com', suffix: false },
  { host: 'push.apple.com', suffix: true },
  { host: 'notify.windows.com', suffix: true },
]);

/**
 * 飞书 / Lark 群自定义机器人的 webhook 主机名。出处（2026-11-30 查证）：
 *   - 飞书开放平台「自定义机器人使用指南」（open.feishu.cn/document/client-docs/bot-v3/add-custom-bot）："https://open.feishu.cn/open-apis/bot/v2/hook/xxxxxxxxxxxxxxxxx"；
 *   - Lark 开放平台同名文档（open.larksuite.com/document/client-docs/bot-v3/add-custom-bot）："https://open.larksuite.com/open-apis/bot/v2/hook/xxxxxxxxxxxxxxxxx"。
 */
export const FEISHU_HOSTS: readonly HostRule[] = Object.freeze([
  { host: 'open.feishu.cn', suffix: false },
  { host: 'open.larksuite.com', suffix: false },
]);

export type Lookup = (hostname: string) => Promise<LookupAddress[]>;

export interface OutboundConfig {
  hosts: Record<Channel, readonly HostRule[]>;
  allowPrivate: boolean;
  /** 额外信任的 CA；不给 = 系统 CA。 */
  ca: string[] | null;
  lookup: Lookup;
}

const systemLookup: Lookup = (hostname) => dns.promises.lookup(hostname, { all: true, verbatim: true });

/** `a.example.com, *.b.example.com, c.example.com:8443` → 规则。写错的条目直接抛错（relay 启动就报，不悄悄忽略）。 */
export function parseHostRules(list: string | undefined): HostRule[] {
  return String(list || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean).map((entry) => {
    const m = /^(\*\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/.exec(entry);
    if (!m) throw new Error(`追加主机写法不对：${entry}（例：push.example.com、*.push.example.com、push.example.com:8443）`);
    return { host: m[2] as string, suffix: !!m[1], ...(m[3] ? { port: Number(m[3]) } : {}) };
  });
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): OutboundConfig {
  const caFile = env.HARE_OUTBOUND_CA_FILE;
  return {
    hosts: {
      'feishu-docs': (env.HARE_FEISHU_DOMAIN === 'lark'
        ? ['open.larksuite.com', 'accounts.larksuite.com'] : ['open.feishu.cn', 'accounts.feishu.cn']).map(host => ({ host, suffix: false })),
      push: [...PUSH_HOSTS, ...parseHostRules(env.HARE_PUSH_EXTRA_HOSTS)],
      feishu: [...FEISHU_HOSTS, ...parseHostRules(env.HARE_FEISHU_EXTRA_HOSTS)],
    },
    allowPrivate: env.HARE_OUTBOUND_ALLOW_PRIVATE === '1',
    ca: caFile ? [...tls.rootCertificates, fs.readFileSync(caFile, 'utf8')] : null,
    lookup: systemLookup,
  };
}

let current: OutboundConfig = configFromEnv();

/** relay 启动时按环境变量算好（模块加载时）；测试里换配置，返回旧的以便还原。 */
export function configureOutbound(patch: Partial<OutboundConfig>): OutboundConfig {
  const before = current;
  current = { ...current, ...patch };
  return before;
}

export function outboundConfig(): OutboundConfig {
  return current;
}

// ── 第一关：地址 ───────────────────────────────────────────────

export type UrlReason = 'invalid' | 'not_canonical' | 'not_https' | 'userinfo' | 'trailing_dot' | 'host' | 'port';

export const REASON_TEXT: Record<UrlReason, string> = {
  invalid: '不是合法的地址',
  not_canonical: '不是规范写法（主机名大小写、编码、IP 的其它写法等）',
  not_https: '必须是 https',
  userinfo: '不能带用户名 / 密码',
  trailing_dot: '主机名不能以点结尾',
  host: '主机名不在允许的名单里',
  port: '不能指定端口',
};

export type UrlVerdict = { ok: true; url: URL } | { ok: false; reason: UrlReason; host: string };

/** URL 里的主机名（IPv6 去掉方括号）。 */
const bareHost = (url: URL): string => url.hostname.replace(/^\[(.*)\]$/, '$1');

function ruleMatches(rule: HostRule, host: string, port: string): 'yes' | 'port' | 'no' {
  const r = rule.host.replace(/^\[(.*)\]$/, '$1');
  const hostOk = rule.suffix ? host.endsWith(`.${r}`) : host === r;
  if (!hostOk) return 'no';
  return port === (rule.port ? String(rule.port) : '') ? 'yes' : 'port';
}

/**
 * 只看地址本身（不解析 DNS）：保存设置时用它判，发送前也再判一次（白名单收紧之前存下的旧数据同样被拦）。
 * 「规范写法」= 原文与 WHATWG URL 解析后的 href 完全一致：十进制 / 八进制 IP、大写主机名、全角字符、反斜杠这类写法一律不收 ——
 * web-push 库内部用旧的 url.parse，两个解析器对怪写法的理解可能不同，只收两边都不会有歧义的规范写法。
 */
export function checkUrl(raw: unknown, channel: Channel, config: OutboundConfig = current): UrlVerdict {
  if (typeof raw !== 'string' || raw.length > 2048) return { ok: false, reason: 'invalid', host: '' };
  let url: URL;
  try { url = new URL(raw); } catch { return { ok: false, reason: 'invalid', host: '' }; }
  const host = bareHost(url);
  if (url.href !== raw) return { ok: false, reason: 'not_canonical', host };
  if (url.protocol !== 'https:') return { ok: false, reason: 'not_https', host };
  if (url.username || url.password) return { ok: false, reason: 'userinfo', host };
  if (host.endsWith('.')) return { ok: false, reason: 'trailing_dot', host };
  let portOnly = false;
  for (const rule of config.hosts[channel]) {
    const m = ruleMatches(rule, host, url.port);
    if (m === 'yes') return { ok: true, url };
    if (m === 'port') portOnly = true;
  }
  return { ok: false, reason: portOnly ? 'port' : 'host', host };
}

// ── 第二关：解析出来的地址 ───────────────────────────────────────

/**
 * IPv4 与 IPv6 各一份 BlockList：同一份里混放时，Node 拿 IPv4 地址去比 IPv6 规则会先把它当成映射地址（::ffff:a.b.c.d），
 * 于是任何 IPv4 都会命中 ::ffff:0:0/96 这条。
 */
interface Ranges { v4: net.BlockList; v6: net.BlockList }

function blockList(v4: [string, number][], v6: [string, number][]): Ranges {
  const r = { v4: new net.BlockList(), v6: new net.BlockList() };
  for (const [a, p] of v4) r.v4.addSubnet(a, p, 'ipv4');
  for (const [a, p] of v6) r.v6.addSubnet(a, p, 'ipv6');
  return r;
}

const inRanges = (r: Ranges, address: string, family: number): boolean => (family === 4 ? r.v4.check(address, 'ipv4') : r.v6.check(address, 'ipv6'));

/** 无论如何都不连：本网络、链路本地（含 169.254.169.254 元数据）、组播与保留、文档 / 测试网段、云厂商元数据、IPv6 映射 / 兼容 / 翻译 / 隧道地址。 */
const ALWAYS = blockList([
  ['0.0.0.0', 8], ['169.254.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4],
  ['192.0.0.0', 24],            // IETF 协议分配（含 Oracle Cloud 元数据 192.0.0.192）
  ['192.0.2.0', 24], ['198.51.100.0', 24], ['203.0.113.0', 24],   // 文档用
  ['198.18.0.0', 15],           // 基准测试
  ['192.88.99.0', 24],          // 6to4 中继
  ['100.100.100.200', 32],      // 阿里云元数据（在 CGNAT 段里，放行私有地址时也不放）
  ['168.63.129.16', 32],        // Azure WireServer（公网段里的平台地址）
], [
  ['::', 128],                  // 未指定（IPv4 兼容地址 ::a.b.c.d 不在 2000::/3 里，由下面的「只收全球单播」拦；这里不写 ::/96，它把 ::1 也包进去了）
  ['::ffff:0:0', 96],           // IPv4 映射：用来绕过 IPv4 的判断
  ['64:ff9b::', 96], ['64:ff9b:1::', 48],   // NAT64：同上
  ['100::', 64],                // 丢弃
  ['2001::', 32], ['2002::', 16],           // Teredo、6to4：内嵌 IPv4
  ['2001:db8::', 32],           // 文档用
  ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],   // 链路本地、站点本地（废弃）、组播
  ['fd00:ec2::254', 128],       // AWS IMDS 的 IPv6 地址（在 ULA 里，放行私有地址时也不放）
]);

/** 私有：回环、RFC 1918、CGNAT、IPv6 回环与 ULA。HARE_OUTBOUND_ALLOW_PRIVATE=1 时放行。 */
const PRIVATE = blockList([
  ['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16], ['100.64.0.0', 10],
], [
  ['::1', 128], ['fc00::', 7],
]);

/** IPv6 只收全球单播段（2000::/3）里的，其余（上面没列到的）一律当特殊地址。 */
const GLOBAL6 = blockList([], [['2000::', 3]]);

/** 不能连就返回原因（中文一句话），能连返回 null。 */
export function forbiddenAddress(address: string, { allowPrivate }: { allowPrivate: boolean } = current): string | null {
  const family = net.isIP(address);
  if (!family) return `${address} 不是 IP 地址`;
  if (inRanges(ALWAYS, address, family)) return `${address} 是保留 / 链路本地 / 元数据 / 映射地址`;
  if (inRanges(PRIVATE, address, family)) return allowPrivate ? null : `${address} 是回环或内网地址`;
  if (family === 6 && !inRanges(GLOBAL6, address, 6)) return `${address} 不是全球单播地址`;
  return null;
}

export class OutboundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutboundError';
  }
}

export interface Prepared {
  url: URL;
  /** 解析出来、全部通过检查的地址。 */
  addresses: LookupAddress[];
  /** 只会连到 addresses 的 Agent（给 https.request / web-push 用）。 */
  agent: https.Agent;
}

/** Agent 的 lookup：只认这一个主机名，只回已经检查过的那组地址。 */
export function pinnedLookup(hostname: string, addresses: LookupAddress[]) {
  return (name: string, options: dns.LookupOptions, callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void): void => {
    if (name !== hostname) {
      callback(Object.assign(new Error(`连接时的主机名 ${name} 与检查过的 ${hostname} 不一致`), { code: 'EHOSTMISMATCH' }), '');
      return;
    }
    if (options?.all) callback(null, addresses);
    else callback(null, (addresses[0] as LookupAddress).address, (addresses[0] as LookupAddress).family);
  };
}

/** 两道关都过了才返回一个只会连到检查过的地址的 Agent。 */
export async function prepare(raw: string, channel: Channel, config: OutboundConfig = current): Promise<Prepared> {
  const v = checkUrl(raw, channel, config);
  if (!v.ok) throw new OutboundError(`${v.host || '地址'}：${REASON_TEXT[v.reason]}`);
  const host = bareHost(v.url);
  const literal = net.isIP(host);
  const addresses = literal ? [{ address: host, family: literal }] : await config.lookup(host);
  if (!addresses.length) throw new OutboundError(`${host} 没有解析出地址`);
  for (const a of addresses) {
    const why = forbiddenAddress(a.address, config);
    if (why) throw new OutboundError(`${host} 解析到 ${why}，不发`);
  }
  const agent = new https.Agent({
    lookup: pinnedLookup(v.url.hostname, addresses) as unknown as typeof dns.lookup,
    ...(config.ca ? { ca: config.ca } : {}),
    keepAlive: false,
  });
  return { url: v.url, addresses, agent };
}

/** POST 一次（JSON 之类的小请求），读完响应。不跟随跳转。 */
export async function post(raw: string, channel: Channel, { headers = {}, body, timeoutMs }: { headers?: Record<string, string>; body: string; timeoutMs: number }): Promise<{ status: number; text: string }> {
  const { url, agent } = await prepare(raw, channel);
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method: 'POST', agent, timeout: timeoutMs, headers: { ...headers, 'Content-Length': Buffer.byteLength(body) } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c: string) => { if (text.length < 64 * 1024) text += c; });
      res.on('end', () => resolve({ status: res.statusCode || 0, text }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`${timeoutMs / 1000} 秒内没有响应`)));
    req.on('error', reject);
    req.end(body);
  });
}

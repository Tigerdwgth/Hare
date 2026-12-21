// lib/direct-ticket.mts
// 终端直连（docs/direct-terminal.md）的入场票：relay 签，开发机的 daemon 验。
//
// 浏览器和开发机在同一个局域网 / tailnet 里时，终端的输出与键盘输入不必绕到 relay 再折回来。
// 但开发机自己不认识浏览器的登录态，「这个人能不能看这个会话」只有 relay 判得了：
// relay 判完权限签一张短期票，浏览器拿票直连开发机，开发机只认票。
//
// 密钥是 relay 在开发机每次登记时新生成、经已认证的机器连接下发的（direct_key），不落盘、不出这两端。
// 票的格式：base64url(JSON 负载) + "." + base64url(HMAC-SHA256(密钥, 负载段))。

import crypto from 'node:crypto';

/** 开发机声明自己开了直连端口（register 的 capabilities 里）。 */
export const DIRECT_CAPABILITY = 'direct-terminal/1';
/**
 * daemon 认得 relay_feed {sessionId, on}：某个会话的观众都走直连、没有人经 relay 看时，
 * relay 让 daemon 别再往 relay 发这个会话的 pty_data，等有人经 relay 打开（pty_open 之前）再让它恢复。
 * 没收到过 off 就照发；每次连上 relay 都从「照发」开始。
 */
export const RELAY_FEED_CAPABILITY = 'relay-feed/1';
/** 票从签发到被用掉的最长时间：只管「入场」这一下，入场之后的订阅由 relay 用 direct_close 收回。 */
export const TICKET_TTL_MS = 30_000;

export interface DirectTicket {
  /** 签给哪台开发机：别的机器不认 */
  machineId: string;
  /** 能看、能往里打字的会话 */
  sessionId: string;
  /** 这条订阅的编号：relay 记着它，观众走了 / 权限没了就让开发机按它断开 */
  subId: string;
  /** 过期时刻（毫秒） */
  exp: number;
}

const b64url = (buf: Buffer): string => buf.toString('base64url');

function mac(key: Buffer, body: string): Buffer {
  return crypto.createHmac('sha256', key).update(body).digest();
}

/** 新的签名密钥（relay 每次开发机登记时生成一把）。 */
export function newTicketKey(): string {
  return b64url(crypto.randomBytes(32));
}

export function signTicket(key: string, ticket: DirectTicket): string {
  const body = b64url(Buffer.from(JSON.stringify(ticket)));
  return `${body}.${b64url(mac(Buffer.from(key, 'base64url'), body))}`;
}

const isText = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 512;

/** 验签 + 验过期 + 验字段；任何一项不对都返回 null（不区分原因：给浏览器的回执只有「不认」）。 */
export function verifyTicket(key: string, token: unknown, now: number = Date.now()): DirectTicket | null {
  if (typeof token !== 'string' || token.length > 4096) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1), 'base64url');
  const expected = mac(Buffer.from(key, 'base64url'), body);
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  if (!parsed || typeof parsed !== 'object') return null;
  const t = parsed as Record<string, unknown>;
  if (!isText(t.machineId) || !isText(t.sessionId) || !isText(t.subId) || typeof t.exp !== 'number') return null;
  if (!(now <= t.exp)) return null;
  return { machineId: t.machineId, sessionId: t.sessionId, subId: t.subId, exp: t.exp };
}

/** 直连地址只收 ws:// 与 wss:// 的根路径，不带账号、查询串（防开发机报上来奇怪的东西被前端拿去连）。 */
export function isDirectUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 256) return false;
  try {
    const u = new URL(value);
    return (u.protocol === 'ws:' || u.protocol === 'wss:') && !!u.hostname && u.pathname === '/'
      && !u.username && !u.password && !u.search && !u.hash;
  } catch {
    return false;
  }
}

// lib/relay-up.mts
// 本机托管的 relay 起来没有：`hare server init` 装完之后、`hare upgrade` 重启之后都要等它真的应答。
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import service from './service.js';

const ANY_ADDRESS: Record<string, string> = { '0.0.0.0': '127.0.0.1', '::': '::1' };

/** 从本机连监听在 host 上的 relay 用哪个地址：监听全部网卡时走回环，否则就是那个地址。 */
export const localHost = (host: string): string => ANY_ADDRESS[host] ?? host;

/** 本机 relay 托管单元里写的监听地址与端口（没装 relay 托管时 null）。单元没写 HOST 时 relay 监听 0.0.0.0。 */
export function relayUnit(platform: string | null): { host: string; port: number } | null {
  const file = platform ? service.serviceFilePath(platform, 'relay') : null;
  if (!file || !fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  const read = (name: string) => new RegExp(`\\b${name}(?:=|</key>\\s*<string>)([^\\s"<]+)`).exec(text)?.[1];
  const port = Number(read('PORT'));
  return port ? { host: read('HOST') ?? '0.0.0.0', port } : null;
}

/** 不带令牌问一次 /api/machines/self，回 HTTP 状态码。证书不校验：只看有没有应答，不送任何凭据。 */
function selfStatus(client: typeof http | typeof https, host: string, port: number): Promise<number | null> {
  return new Promise((resolve) => {
    const req = client.get({ host, port, path: '/api/machines/self', timeout: 3000, rejectUnauthorized: false }, (res) => {
      res.resume();
      resolve(res.statusCode ?? null);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
    req.on('close', () => resolve(null));
  });
}

/** 此刻在 host:port 上应答的是不是 relay。没带令牌时回 401 的才是；配了证书的 relay 只认 https。 */
export async function relayAnswers(host: string, port: number): Promise<boolean> {
  for (const client of [http, https]) {
    if (await selfStatus(client, localHost(host), port) === 401) return true;
  }
  return false;
}

/** 限定时间内 relay 在 host:port 上应答就回 true。 */
export async function waitRelayUp(host: string, port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await relayAnswers(host, port)) return true;
    await new Promise((r) => { setTimeout(r, 500); });
  }
  return false;
}

// packages/server/tests/helpers/local-https.mts
// 通知测试里扮演推送服务 / 飞书服务器的本机 HTTPS 服务端：现生成自签证书（openssl，不进仓库），并经 outbound-guard 的**公开配置**
// 放行它（追加 localhost:<端口>、允许回环、信任这张证书）—— 与自建推送服务的人用 HARE_PUSH_EXTRA_HOSTS / HARE_OUTBOUND_ALLOW_PRIVATE /
// HARE_OUTBOUND_CA_FILE 是同一条路，产品代码里没有「是测试就放行」的分支。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { execFileSync } from 'node:child_process';
import * as outbound from '../../outbound-guard.mts';
import type { Channel, HostRule } from '../../outbound-guard.mts';

/** 自签证书；names 进 subjectAltName（DNS 名）。 */
export function makeCert(names: string[] = ['localhost']): { key: string; cert: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hare-cert-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
      '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '1', '-subj', `/CN=${names[0]}`,
      '-addext', `subjectAltName=${names.map((n) => `DNS:${n}`).join(',')}`], { stdio: 'ignore' });
    return { key: fs.readFileSync(path.join(dir, 'k.pem'), 'utf8'), cert: fs.readFileSync(path.join(dir, 'c.pem'), 'utf8') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * 放行本机服务：在默认白名单之外追加 localhost:<端口>（按通道）、允许回环地址、额外信任 cert。返回还原函数。
 */
export function allowLocal(ports: Partial<Record<Channel, number[]>>, cert: string): () => void {
  const base = outbound.configFromEnv({});
  const extra = (ch: Channel): HostRule[] => (ports[ch] || []).map((port) => ({ host: 'localhost', suffix: false, port }));
  const before = outbound.configureOutbound({
    hosts: { 'feishu-docs': outbound.configFromEnv({}).hosts['feishu-docs'], push: [...base.hosts.push, ...extra('push')], feishu: [...base.hosts.feishu, ...extra('feishu')] },
    allowPrivate: true,
    ca: [...tls.rootCertificates, cert],
  });
  return () => { outbound.configureOutbound(before); };
}

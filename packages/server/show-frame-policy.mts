import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import { forbiddenAddress, pinnedLookup } from './outbound-guard.mts';

type Verdict = { allowed: true } | { allowed: false; reason: 'self' | 'mixed_content' | 'private_address' | 'frame_policy' | 'unverified' };

function matchesAncestor(source: string, page: URL, parent: URL): boolean {
  if (source === '*') return true;
  if (source === "'self'") return parent.origin === page.origin;
  if (/^https?:$/.test(source)) return parent.protocol === source || source === 'http:' && parent.protocol === 'https:';
  const match = /^(?:(https?):\/\/)?(\*|(?:\*\.)?[\w.-]+)(?::(\d+|\*))?(\/.*)?$/i.exec(source);
  if (!match) return false;
  const [, scheme, host, port, path] = match;
  const proto = scheme ? scheme.toLowerCase() + ':' : page.protocol;
  if (proto !== parent.protocol && !(proto === 'http:' && parent.protocol === 'https:')) return false;
  const name = host.toLowerCase();
  if (!(name === '*' || (name.startsWith('*.') ? parent.hostname.endsWith(name.slice(1)) : parent.hostname === name))) return false;
  if (path && path !== '/') return false;
  return port === '*' || (port ? port === (parent.port || (parent.protocol === 'https:' ? '443' : '80')) : !parent.port);
}

export function frameHeadersPermit(headers: http.IncomingHttpHeaders, page: URL, parent: URL): boolean {
  // Separate enforced CSP policies intersect. An enforced frame-ancestors supersedes XFO.
  const policies = [headers['content-security-policy']].flat().filter((p): p is string => typeof p === 'string').flatMap(p => p.split(','));
  let enforced = false;
  for (const policy of policies) {
    const ancestors = policy.split(';').map(d => d.trim().split(/\s+/)).find(d => d[0].toLowerCase() === 'frame-ancestors');
    if (!ancestors) continue;
    enforced = true;
    if (!ancestors.slice(1).some(s => matchesAncestor(s, page, parent))) return false;
  }
  const xfo = headers['x-frame-options'];
  return enforced || !xfo || String(xfo).toUpperCase() === 'SAMEORIGIN' && parent.origin === page.origin;
}

export async function inspectFrame(raw: unknown, origin: unknown): Promise<Verdict> {
  const unknown: Verdict = { allowed: false, reason: 'unverified' };
  if (typeof raw !== 'string' || typeof origin !== 'string' || !URL.canParse(raw) || !URL.canParse(origin)) return unknown;
  const parent = new URL(origin);
  let page = new URL(raw);
  const seen = new Set<string>();
  // One deadline covers redirects and the complete exchange. No response body or caller credentials are sent back.
  const signal = AbortSignal.timeout(6000);
  try {
    while (!seen.has(page.href) && seen.size <= 20) {
      seen.add(page.href);
      if (!['http:', 'https:'].includes(page.protocol) || page.username || page.password) return unknown;
      if (page.origin === parent.origin) return { allowed: false, reason: 'self' };
      if (parent.protocol === 'https:' && page.protocol === 'http:') return { allowed: false, reason: 'mixed_content' };
      const host = page.hostname.replace(/^\[|\]$/g, '');
      const family = net.isIP(host);
      const addresses = family ? [{ address: host, family }] : await dns.promises.lookup(host, { all: true });
      const local = Object.values(os.networkInterfaces()).flat().map(i => i?.address);
      if (!addresses.length || addresses.some(a => local.includes(a.address) || forbiddenAddress(a.address, { allowPrivate: false }))) {
        return { allowed: false, reason: 'private_address' };
      }
      const transport = page.protocol === 'https:' ? https : http;
      const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const req = transport.get(page, { agent: false, signal, lookup: pinnedLookup(host, addresses) as typeof dns.lookup,
          headers: { Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } }, resolve);
        req.on('error', reject);
      });
      response.destroy();
      const status = response.statusCode!;
      if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
        page = new URL(response.headers.location, page);
        continue;
      }
      if (!frameHeadersPermit(response.headers, page, parent)) return { allowed: false, reason: 'frame_policy' };
      return status >= 200 && status < 300 && status !== 204 && status !== 205 ? { allowed: true } : unknown;
    }
  } catch {
    // DNS, TLS and HTTP errors are surfaced in the panel as an unverifiable destination.
    return unknown;
  }
  return unknown;
}

import { createHash, randomBytes } from 'node:crypto';
import { FeishuApi, parseFeishuLink, type WikiObject } from './feishu-api.mts';
import type { FeishuSync } from './feishu-sync.mts';
import { SyncError } from '../../lib/doc-sync-files.mts';

// The web-component algorithm differs from client JSAPI: strip query AND hash,
// and use milliseconds. SHA-1 is required by Feishu's signature protocol.
export function componentPageUrl(value: unknown, origin: string | undefined, host: string | undefined): string {
  if (typeof value !== 'string') throw new SyncError('sync_invalid_field', { field: 'url' });
  let url: URL;
  try { url = new URL(value); } catch { throw new SyncError('sync_bad_origin'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.origin !== origin || url.host !== host) throw new SyncError('sync_bad_origin');
  return value.split(/[?#]/, 1)[0];
}
export function componentSignature(ticket: string, nonceStr: string, timestamp: number, url: string): string {
  return createHash('sha1').update(`jsapi_ticket=${ticket}&noncestr=${nonceStr}&timestamp=${timestamp}&url=${url}`).digest('hex');
}
export async function componentAuth(api: FeishuApi, appId: string, url: string) {
  const user = await api.request<{ open_id: string }>('GET', 'authen/v1/user_info');
  const data = await api.request<{ ticket: string; expire_in: number }>('POST', 'jssdk/ticket/get');
  if (typeof user.open_id !== 'string' || !user.open_id || typeof data.ticket !== 'string' || !data.ticket) throw new SyncError('sync_api_error', { apiCode: 'component_response', status: 200 });
  const timestamp = Date.now(), nonceStr = randomBytes(16).toString('hex');
  return { appId, openId: user.open_id, timestamp, nonceStr, url, signature: componentSignature(data.ticket, nonceStr, timestamp, url), jsApiList: ['DocsComponent'] };
}
export function wikiComponentUrl(link: string, node: WikiObject): string {
  const paths: Record<string, string> = { doc: 'docs', docx: 'docx', sheet: 'sheets' };
  if (!Object.hasOwn(paths, node.obj_type)) throw new SyncError('embed_unsupported');
  const url = new URL(link);
  url.pathname = `/${paths[node.obj_type]}/${encodeURIComponent(node.obj_token)}`;
  return url.href;
}
export async function embedAuth(sync: FeishuSync | null, username: string, url: string, documentUrl: unknown) {
  if (!sync) throw new SyncError('embed_not_configured');
  if (sync.config.domain !== 'feishu') throw new SyncError('embed_region');
  if (sync.connectionStatus(username) !== 'connected') throw new SyncError('embed_connect');
  if (typeof documentUrl !== 'string') throw new SyncError('sync_invalid_field', { field: 'documentUrl' });
  const { kind, token } = parseFeishuLink(documentUrl, sync.config.domain, ['wiki', 'docx']);
  const access = await sync.accessToken(username);
  // Both calls must refer to the same authorized identity, even during reconnect.
  const api = new FeishuApi(sync.config.domain, async () => access, sync.controller.signal, token => sync.store.expireIfCurrent(username, token));
  const src = kind === 'wiki' ? wikiComponentUrl(documentUrl, await api.wikiNode(token)) : documentUrl;
  const auth = await componentAuth(api, sync.config.appId, url);
  const current = sync.store.connection(username);
  if (!current || current.access !== access) throw new SyncError('sync_connection_changed');
  return { src, auth };
}

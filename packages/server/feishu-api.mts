import https from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { prepare } from './outbound-guard.mts';
import { SyncError, assetDirectory, type ImageFile } from '../../lib/doc-sync-files.mts';
import type { RemoteSnapshot } from './feishu-sync-state.mts';

export type FeishuDomain = 'feishu' | 'lark';
export interface FeishuConfig { appId: string; appSecret: string; domain: FeishuDomain }
export function feishuConfig(env = process.env): FeishuConfig | null {
  if (!env.HARE_FEISHU_APP_ID && !env.HARE_FEISHU_APP_SECRET) return null;
  if (!env.HARE_FEISHU_APP_ID || !env.HARE_FEISHU_APP_SECRET || (env.HARE_FEISHU_DOMAIN && !['feishu', 'lark'].includes(env.HARE_FEISHU_DOMAIN))) throw new Error('Invalid HARE_FEISHU configuration');
  return { appId: env.HARE_FEISHU_APP_ID, appSecret: env.HARE_FEISHU_APP_SECRET, domain: env.HARE_FEISHU_DOMAIN === 'lark' ? 'lark' : 'feishu' };
}
export const hosts = (domain: FeishuDomain) => domain === 'lark' ? { api: 'open.larksuite.com', accounts: 'accounts.larksuite.com', docs: 'www.larksuite.com' } : { api: 'open.feishu.cn', accounts: 'accounts.feishu.cn', docs: 'www.feishu.cn' };
export const SCOPES = ['offline_access', 'docx:document:create', 'docx:document:readonly', 'docx:document:write_only', 'docx:document.block:convert', 'docs:document.content:read', 'docs:document.media:upload', 'docs:document.media:download', 'wiki:node:read'];
interface Envelope<T> { code: number; msg?: string; error?: { permission_violations?: { subject: string }[] }; data: T }
interface HttpResult { status: number; headers: IncomingHttpHeaders; body: Buffer }
// Official throttling: HTTP 429 or 99991400. Retrying only these replies cannot duplicate an accepted edit.
export async function feishuRequest(url: string, method: string, headers: Record<string, string>, body?: Buffer, signal?: AbortSignal): Promise<HttpResult> {
  let backoff = 1000;
  for (;;) {
    const { agent } = await prepare(url, 'feishu-docs');
    let result: HttpResult;
    try {
      result = await new Promise<HttpResult>((resolve, reject) => {
        const req = https.request(url, { method, agent, headers, signal }, res => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('error', reject);
          res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
        });
        req.setTimeout(30000, () => req.destroy(new SyncError('sync_api_error', { status: 0, apiCode: 'network_timeout' })));
        req.on('error', reject); req.end(body);
      });
    } finally { agent.destroy(); }
    const json = String(result.headers['content-type']).includes('json') ? JSON.parse(result.body.toString()) as { code?: number } : null;
    if (result.status !== 429 && json?.code !== 99991400) return result;
    const retryAfter = Number(result.headers['retry-after']);
    await delay(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoff, undefined, { signal });
    backoff = Math.min(backoff * 2, 60000);
  }
}
export interface OAuthResponse { code: number | string; access_token: string; refresh_token: string; expires_in: number; refresh_token_expires_in: number; scope: string }
export async function exchangeToken(config: FeishuConfig, fields: Record<string, string>, signal?: AbortSignal): Promise<OAuthResponse> {
  const payload = { client_id: config.appId, client_secret: config.appSecret, ...fields };
  const lark = config.domain === 'lark';
  const body = Buffer.from(lark ? JSON.stringify(payload) : new URLSearchParams(payload).toString());
  const url = lark ? 'https://open.larksuite.com/open-apis/authen/v2/oauth/token' : 'https://accounts.feishu.cn/oauth/v3/token';
  const result = await feishuRequest(url, 'POST', { 'Content-Type': lark ? 'application/json; charset=utf-8' : 'application/x-www-form-urlencoded' }, body, signal);
  const data = JSON.parse(result.body.toString()) as OAuthResponse;
  if (Number(data.code) !== 0 || result.status >= 400) {
    if ([20008, 20009, 20010, 20026, 20037, 20064, 20066, 20073].includes(Number(data.code))) throw new SyncError('sync_reauthorize');
    throw new SyncError('sync_api_error', { apiCode: data.code, status: result.status });
  }
  if (!data.refresh_token) throw new SyncError('sync_missing_scope', { scope: 'offline_access' });
  return data;
}
export interface Block { block_id: string; block_type: number; parent_id?: string; children?: string[]; image?: { token: string }; table?: { merge_info?: unknown }; [key: string]: unknown }
interface Converted { blocks: Block[]; first_level_block_ids: string[]; block_id_to_image_urls?: { block_id: string; image_url: string }[] }
interface EditResult { document_revision_id: number; block_id_relations: { temporary_block_id: string; block_id: string }[] }
export interface DocumentPort {
  revision(id: string): Promise<number>;
  read(id: string, filePath: string): Promise<RemoteSnapshot>;
  write(id: string, markdown: string, revision: number, readImage: (relative: string) => Promise<ImageFile>): Promise<number>;
}
export class FeishuApi implements DocumentPort {
  domain: FeishuDomain;
  token: () => Promise<string>;
  signal: AbortSignal | undefined;
  constructor(domain: FeishuDomain, token: () => Promise<string>, signal?: AbortSignal) { this.domain = domain; this.token = token; this.signal = signal; }
  async request<T>(method: string, route: string, data?: object | FormData): Promise<T> {
    const headers: Record<string, string> = { Authorization: `Bearer ${await this.token()}` };
    let body: Buffer | undefined;
    if (data instanceof FormData) {
      const req = new Request('https://example.com', { method: 'POST', body: data });
      headers['Content-Type'] = req.headers.get('content-type')!;
      body = Buffer.from(await req.arrayBuffer());
    } else if (data !== undefined) { headers['Content-Type'] = 'application/json'; body = Buffer.from(JSON.stringify(data)); }
    const result = await feishuRequest(`https://${hosts(this.domain).api}/open-apis/${route}`, method, headers, body, this.signal);
    const envelope = JSON.parse(result.body.toString()) as Envelope<T>;
    if (envelope.code !== 0 || result.status >= 400) {
      if ([99991663, 99991668, 99991669, 99991671, 99991677].includes(envelope.code) || result.status === 401) throw new SyncError('sync_reauthorize');
      if (envelope.code === 99991679 || envelope.code === 99991672) throw new SyncError('sync_missing_scope', { apiCode: envelope.code, scope: envelope.error && envelope.error.permission_violations ? envelope.error.permission_violations.map(p => p.subject).join(' ') : SCOPES.join(' ') });
      throw new SyncError('sync_api_error', { apiCode: envelope.code, status: result.status });
    }
    return envelope.data;
  }
  async convert(markdown: string): Promise<Converted> {
    return markdown.length ? this.request<Converted>('POST', 'docx/v1/documents/blocks/convert', { content_type: 'markdown', content: markdown }) : { blocks: [], first_level_block_ids: [] };
  }
  async title(markdown: string, filename: string): Promise<string> {
    const converted = await this.convert(markdown);
    const blocks = new Map(converted.blocks.map(block => [block.block_id, block]));
    for (const id of converted.first_level_block_ids) {
      const block = blocks.get(id)!;
      if (block.block_type !== 3) continue;
      const heading = block.heading1 as { elements: { text_run?: { content: string } }[] };
      return heading.elements.map(element => element.text_run ? element.text_run.content : '').join('');
    }
    return filename;
  }
  async create(title: string, folder = ''): Promise<string> {
    const data = await this.request<{ document: { document_id: string } }>('POST', 'docx/v1/documents', { title, folder_token: folder });
    return data.document.document_id;
  }
  async delete(id: string): Promise<void> { await this.request('DELETE', `drive/v1/files/${encodeURIComponent(id)}?type=docx`); }
  async resolve(link: string): Promise<string> {
    const { kind, token } = parseFeishuLink(link, this.domain, ['docx', 'wiki']);
    if (kind === 'docx') return token;
    const data = await this.request<{ node: { obj_type: string; obj_token: string } }>('GET', `wiki/v2/spaces/get_node?token=${encodeURIComponent(token)}`);
    if (data.node.obj_type !== 'docx') throw new SyncError('sync_not_docx');
    return data.node.obj_token;
  }
  async document(id: string): Promise<{ revision_id: number; title: string }> {
    const data = await this.request<{ document: { revision_id: number; title: string } }>('GET', `docx/v1/documents/${encodeURIComponent(id)}`);
    return data.document;
  }
  async revision(id: string): Promise<number> { return (await this.document(id)).revision_id; }
  async blocks(id: string, revision: number): Promise<Block[]> {
    const blocks: Block[] = []; let page = '';
    do {
      const result = await this.request<{ items: Block[]; has_more: boolean; page_token?: string }>('GET', `docx/v1/documents/${id}/blocks?document_revision_id=${revision}&page_size=500&page_token=${encodeURIComponent(page)}`);
      blocks.push(...result.items);
      if (!result.has_more) break;
      page = result.page_token!;
    } while (true);
    return blocks;
  }
  async read(id: string, filePath: string): Promise<RemoteSnapshot> {
    const document = await this.document(id), revision = document.revision_id;
    const data = await this.request<{ content: string }>('GET', `docs/v1/content?doc_token=${id}&doc_type=docx&content_type=markdown`);
    const blocks = await this.blocks(id, revision);
    let markdown = exportBody(data.content, document.title);
    const images: ImageFile[] = [];
    for (const block of blocks) {
      if (block.block_type !== 27 || !block.image) continue;
      const token = block.image.token;
      const result = await feishuRequest(`https://${hosts(this.domain).api}/open-apis/drive/v1/medias/${encodeURIComponent(token)}/download`, 'GET', { Authorization: `Bearer ${await this.token()}` }, undefined, this.signal);
      if (result.status !== 200) throw new SyncError('sync_api_error', { status: result.status, apiCode: 'media_download' });
      const mime = String(result.headers['content-type']).split(';')[0];
      const ext = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/avif': 'avif', 'image/bmp': 'bmp', 'image/tiff': 'tiff' } as Record<string, string>)[mime];
      if (!ext) throw new SyncError('sync_image_format', { mime });
      const relative = `${assetDirectory(filePath)}/${block.block_id}.${ext}`;
      images.push({ path: relative, data: result.body.toString('base64') });
      // The content endpoint may omit image blocks. Never silently claim a complete export.
      const marker = new RegExp(`!\\[[^\\]]*\\]\\([^\\n)]*${token}[^\\n)]*\\)`, 'g');
      if (!marker.test(markdown)) throw new SyncError('sync_image_export');
      markdown = markdown.replace(marker, `![](${path.posix.relative(path.posix.dirname(filePath), relative)})`);
    }
    if (await this.revision(id) !== revision) throw new SyncError('sync_remote_changed');
    return { revision, markdown, images };
  }
  async write(id: string, markdown: string, revision: number, readImage: (relative: string) => Promise<ImageFile>): Promise<number> {
    const converted = await this.convert(markdown);
    const oldBlocks = await this.blocks(id, revision);
    const root = oldBlocks.find(b => b.block_id === id)!;
    const oldCount = root.children ? root.children.length : 0;
    const imageData = new Map<string, ImageFile>();
    for (const item of converted.block_id_to_image_urls ?? []) {
      // URLs stay under the project's path policy; no arbitrary relay-side URL fetches.
      if (/^[a-z][a-z0-9+.-]*:/i.test(item.image_url) || item.image_url.startsWith('//')) throw new SyncError('sync_image_relative');
      imageData.set(item.block_id, await readImage(decodeURIComponent(item.image_url)));
    }
    for (const b of converted.blocks) { delete b.parent_id; delete b.revision_id; if (b.table) delete b.table.merge_info; }
    const byId = new Map(converted.blocks.map(b => [b.block_id, b]));
    // Batch by complete subtrees: a table's cells must be created in the same request.
    const subtrees = converted.first_level_block_ids.map(top => {
      const found: Block[] = [];
      const collect = (key: string): void => { const b = byId.get(key)!; found.push(b); for (const child of b.children ?? []) collect(child); };
      collect(top); return { top, blocks: found };
    });
    if (subtrees.some(s => s.blocks.length > 1000)) throw new SyncError('sync_block_limit');
    let currentRevision = revision;
    const unchanged = async (): Promise<void> => { if (await this.revision(id) !== currentRevision) throw new SyncError('sync_remote_changed'); };
    for (let offset = 0; offset < subtrees.length;) {
      const batch: Block[] = [], children: string[] = [];
      while (offset < subtrees.length && batch.length + subtrees[offset].blocks.length <= 1000) {
        children.push(subtrees[offset].top); batch.push(...subtrees[offset].blocks); offset++;
      }
      await unchanged();
      const inserted = await this.request<EditResult>('POST', `docx/v1/documents/${id}/blocks/${id}/descendant?document_revision_id=${currentRevision}&client_token=${randomUUID()}`, { children_id: children, descendants: batch, index: -1 });
      currentRevision = inserted.document_revision_id;
      for (const relation of inserted.block_id_relations) {
        const image = imageData.get(relation.temporary_block_id);
        if (!image) continue;
        await unchanged();
        currentRevision = await this.uploadImage(id, relation.block_id, image, currentRevision);
      }
    }
    // Keep the old body until all new blocks and images have been accepted.
    if (oldCount) {
      await unchanged();
      const deleted = await this.request<EditResult>('DELETE', `docx/v1/documents/${id}/blocks/${id}/children/batch_delete?document_revision_id=${currentRevision}`, { start_index: 0, end_index: oldCount });
      currentRevision = deleted.document_revision_id;
    }
    return currentRevision;
  }
  async uploadImage(id: string, blockId: string, image: ImageFile, revision: number): Promise<number> {
    const bytes = Buffer.from(image.data, 'base64'), form = new FormData();
    form.set('file_name', path.posix.basename(image.path)); form.set('parent_type', 'docx_image'); form.set('parent_node', blockId); form.set('size', String(bytes.length));
    form.set('extra', JSON.stringify({ drive_route_token: id })); form.set('file', new Blob([bytes]), path.posix.basename(image.path));
    const uploaded = await this.request<{ file_token: string }>('POST', 'drive/v1/medias/upload_all', form);
    if (await this.revision(id) !== revision) throw new SyncError('sync_remote_changed');
    const edited = await this.request<EditResult>('PATCH', `docx/v1/documents/${id}/blocks/${blockId}?document_revision_id=${revision}`, { replace_image: { token: uploaded.file_token } });
    return edited.document_revision_id;
  }

}
export function parseFeishuLink(link: string, domain: FeishuDomain, kinds: string[]): { kind: string; token: string } {
  let url: URL;
  try { url = new URL(link); } catch { throw new SyncError('sync_bad_link'); }
  const suffix = domain === 'lark' ? 'larksuite.com' : 'feishu.cn';
  const match = /^\/(?:drive\/)?(docx|wiki|folder)\/([A-Za-z0-9]+)\/?$/.exec(url.pathname);
  if (url.protocol !== 'https:' || url.username || url.password || !(url.hostname === suffix || url.hostname.endsWith('.' + suffix)) || !match || !kinds.includes(match[1])) throw new SyncError('sync_bad_link');
  return { kind: match[1], token: match[2] };
}

// The official content endpoint prepends the page title, escaped as a Markdown
// heading. It is document metadata, not a body block: pushing it back would add
// another title on every roundtrip. Remove exactly that one metadata line.
export function exportBody(content: string, title: string): string {
  const end = content.indexOf('\n'), first = end < 0 ? content : content.slice(0, end);
  if (!title && first !== '# ') return content;
  const plain = first.slice(2).replace(/\\([\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e])/g, '$1');
  if (!first.startsWith('# ') || plain !== title) throw new SyncError('sync_api_error', { apiCode: 'markdown_title', status: 200 });
  return end < 0 ? '' : content.slice(end + 1).replace(/^\n/, '');
}

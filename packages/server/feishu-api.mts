import { updateBlocks } from './feishu-diff.mts';
import type { Baseline } from './feishu-sync-state.mts';
import https from 'node:https';
import type { IncomingHttpHeaders } from 'node:http';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { prepare } from './outbound-guard.mts';
import { SyncError, assetDirectory, type ImageFile } from '../../lib/doc-sync-files.mts';
import { blocksToMarkdown, type Block } from './feishu-blocks.mts';
import { retryUpload, RateLimited, type DocumentText, type EditGuard } from './feishu-document.mts';
import type { RemoteSnapshot } from './feishu-sync-state.mts';

export type FeishuDomain = 'feishu' | 'lark';
export interface WikiObject { obj_type: string; obj_token: string; title: string; /** Seconds, as text */ obj_edit_time?: string }
export interface FeishuConfig { appId: string; appSecret: string; domain: FeishuDomain }
export function feishuConfig(env = process.env): FeishuConfig | null {
  if (!env.HARE_FEISHU_APP_ID && !env.HARE_FEISHU_APP_SECRET) return null;
  if (!env.HARE_FEISHU_APP_ID || !env.HARE_FEISHU_APP_SECRET || (env.HARE_FEISHU_DOMAIN && !['feishu', 'lark'].includes(env.HARE_FEISHU_DOMAIN))) throw new Error('Invalid HARE_FEISHU configuration');
  return { appId: env.HARE_FEISHU_APP_ID, appSecret: env.HARE_FEISHU_APP_SECRET, domain: env.HARE_FEISHU_DOMAIN === 'lark' ? 'lark' : 'feishu' };
}
export const hosts = (domain: FeishuDomain) => domain === 'lark' ? { api: 'open.larksuite.com', accounts: 'accounts.larksuite.com', docs: 'www.larksuite.com' } : { api: 'open.feishu.cn', accounts: 'accounts.feishu.cn', docs: 'www.feishu.cn' };
export const SCOPES = ['offline_access', 'docx:document', 'docx:document.block:convert', 'docs:document.media:upload', 'docs:document.media:download', 'wiki:node:read'];
interface Envelope<T> { code: number; msg?: string; error?: { permission_violations?: { subject: string }[] }; data: T }
interface HttpResult { status: number; headers: IncomingHttpHeaders; body: Buffer }
// Only reads may retry here. Mutations return rate limits to their orchestrator.
export async function feishuRequest(url: string, method: string, headers: Record<string, string>, body?: Buffer, signal?: AbortSignal, readOnly = method === 'GET'): Promise<HttpResult> {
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
    if (!readOnly) throw new RateLimited(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 0);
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
export type { Block } from './feishu-blocks.mts';
export interface Converted { blocks: Block[]; first_level_block_ids: string[]; block_id_to_image_urls?: { block_id: string; image_url: string }[] }
export interface EditResult { document_revision_id: number; block_id_relations: { temporary_block_id: string; block_id: string }[] }
export class FeishuApi {
  domain: FeishuDomain;
  token: () => Promise<string>;
  signal: AbortSignal | undefined;
  unauthorized: (access: string) => void;
  constructor(domain: FeishuDomain, token: () => Promise<string>, signal?: AbortSignal, unauthorized: (access: string) => void = () => {}) { this.domain = domain; this.token = token; this.signal = signal; this.unauthorized = unauthorized; }
  async request<T>(method: string, route: string, data?: object | FormData): Promise<T> {
    const access = await this.token();
    const headers: Record<string, string> = { Authorization: `Bearer ${access}` };
    let body: Buffer | undefined;
    if (data instanceof FormData) {
      const req = new Request('https://example.com', { method: 'POST', body: data });
      headers['Content-Type'] = req.headers.get('content-type')!;
      body = Buffer.from(await req.arrayBuffer());
    } else if (data !== undefined) { headers['Content-Type'] = 'application/json'; body = Buffer.from(JSON.stringify(data)); }
    if (body) headers['Content-Length'] = String(body.length);
    const result = await feishuRequest(`https://${hosts(this.domain).api}/open-apis/${route}`, method, headers, body, this.signal, method === 'GET' || route === 'docx/v1/documents/blocks/convert' || route === 'jssdk/ticket/get');
    const envelope = JSON.parse(result.body.toString()) as Envelope<T>;
    if (envelope.code !== 0 || result.status >= 400) {
      if ([99991663, 99991668, 99991669, 99991671, 99991677].includes(envelope.code) || result.status === 401) { this.unauthorized(access); throw new SyncError('sync_reauthorize'); }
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
    const node = await this.wikiNode(token);
    if (node.obj_type !== 'docx') throw new SyncError('sync_not_docx');
    return node.obj_token;
  }
  /** What a link leads to, for the list of a project: a page of the knowledge base can also be a sheet, slides or a file, which have no document id. */
  async describe(link: string): Promise<{ name: string; documentId: string | null }> {
    const { kind, token } = parseFeishuLink(link, this.domain, ['docx', 'wiki']);
    if (kind === 'docx') return { name: (await this.document(token)).title, documentId: token };
    const { obj_type, obj_token, title } = await this.wikiNode(token);
    return { name: title, documentId: obj_type === 'docx' ? obj_token : null };
  }
  async wikiNode(token: string): Promise<WikiObject> {
    const data = await this.request<{ node: WikiObject }>('GET', `wiki/v2/spaces/get_node?token=${encodeURIComponent(token)}`);
    return data.node;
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
    const blocks = await this.blocks(id, revision);
    const imagePaths = new Map<string, string>();
    const images: ImageFile[] = [];
    for (const block of blocks) {
      if (block.block_type !== 27 || !block.image) continue;
      const image = await this.downloadImage(block.image.token);
      const relative = `${assetDirectory(filePath)}/${block.block_id}.${image.extension}`;
      images.push({ path: relative, data: image.data });
      imagePaths.set(block.block_id, path.posix.relative(path.posix.dirname(filePath), relative).split('/').map(encodeURIComponent).join('/'));
    }
    if (await this.revision(id) !== revision) throw new SyncError('sync_remote_changed');
    return { revision, markdown: blocksToMarkdown(blocks, id, imagePaths), images, blocks };
  }
  async text(link: string, known: DocumentText | null): Promise<DocumentText | null> {
    const { kind, token } = parseFeishuLink(link, this.domain, ['docx', 'wiki']);
    let node = kind === 'wiki' && !known ? await this.wikiNode(token) : null;
    if (node && node.obj_type !== 'docx') throw new SyncError('sync_not_docx');
    const id = known?.id ?? node?.obj_token ?? token, { revision_id: revision, title } = await this.document(id);
    if (known?.revision === revision) return null;
    // Only the knowledge base says when a document was changed, without a further permission
    if (kind === 'wiki') node ??= await this.wikiNode(token);
    return { id, title, revision, ...(node?.obj_edit_time && { changedAt: Number(node.obj_edit_time) * 1000 }), markdown: blocksToMarkdown(await this.blocks(id, revision), id, null) };
  }
  async block(id: string, blockId: string): Promise<Block> {
    const data = await this.request<{ block: Block }>('GET', `docx/v1/documents/${id}/blocks/${blockId}`);
    return data.block;
  }
  async write(id: string, markdown: string, revision: number, readImage: (relative: string) => Promise<ImageFile>, edit: EditGuard, baseline: Baseline | null = null): Promise<number> {
    const desired = await this.convert(markdown);
    const old = baseline && baseline.blocks ? baseline.blocks : await this.blocks(id, baseline ? baseline.revision : revision);
    return updateBlocks(this, id, old, desired, revision, readImage, edit);
  }
  async downloadImage(token: string): Promise<{ data: string; extension: string }> {
    const result = await feishuRequest(`https://${hosts(this.domain).api}/open-apis/drive/v1/medias/${encodeURIComponent(token)}/download`, 'GET', { Authorization: `Bearer ${await this.token()}` }, undefined, this.signal);
    if (result.status !== 200) throw new SyncError('sync_api_error', { status: result.status, apiCode: 'media_download' });
    const mime = String(result.headers['content-type']).split(';')[0];
    const extension = ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/avif': 'avif', 'image/bmp': 'bmp', 'image/tiff': 'tiff' } as Record<string, string>)[mime];
    if (!extension) throw new SyncError('sync_image_format', { mime });
    return { data: result.body.toString('base64'), extension };
  }

  async uploadImage(id: string, blockId: string, image: ImageFile, revision: number, edit: EditGuard): Promise<number> {
    const bytes = Buffer.from(image.data, 'base64'), form = new FormData();
    form.set('file_name', path.posix.basename(image.path)); form.set('parent_type', 'docx_image'); form.set('parent_node', blockId); form.set('size', String(bytes.length));
    form.set('extra', JSON.stringify({ drive_route_token: id })); form.set('file', new Blob([bytes]), path.posix.basename(image.path));
    const uploaded = await retryUpload(() => this.request<{ file_token: string }>('POST', 'drive/v1/medias/upload_all', form), this.signal);
    const edited = await edit(revision, () => this.request<EditResult>('PATCH', `docx/v1/documents/${id}/blocks/${blockId}?document_revision_id=${revision}`, { replace_image: { token: uploaded.file_token } }));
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

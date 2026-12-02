import { componentPageUrl, embedAuth } from './feishu-embed.mts';
import { randomBytes } from 'node:crypto';
import { SyncError, syncErrorFields } from '../../lib/doc-sync-files.mts';
import type { FeishuSync, BindInput } from './feishu-sync.mts';
interface Request { user: { username: string }; body: Record<string, unknown>; query: Record<string, unknown>; params: Record<string, string>; protocol: string; get(name: string): string | undefined }
interface Response { set(name: string, value: string): void; json(value: object): void; status(code: number): Response; redirect(location: string): void }
type Handler = (req: Request, res: Response, next: (error?: unknown) => void) => void;
interface App { get(path: string, ...handlers: Handler[]): void; post(path: string, ...handlers: Handler[]): void; delete(path: string, ...handlers: Handler[]): void }
export function registerFeishuRoutes(app: App, authenticated: Handler, current: () => FeishuSync | null): void {
  const service = (): FeishuSync => { const sync = current(); if (!sync) throw new SyncError('sync_disabled'); return sync; };
  const route = (run: (req: Request, res: Response) => Promise<void>): Handler => (req, res, next) => { void run(req, res).catch(error => { res.status(error instanceof SyncError ? 400 : 500).json(syncErrorFields(error)); }); };
  app.get('/api/feishu/callback', route(async (req, res) => {
    try {
      res.redirect(await service().callback(String(req.query.state || ''), String(req.query.code || ''), !!req.query.error, oauthNonce(req)));
    } catch (error) { res.redirect(`/?feishu=${encodeURIComponent(syncErrorFields(error).code)}`); }
  }));
  app.get('/api/feishu', authenticated, route(async (req, res) => { const sync = current(); res.json(sync ? sync.list(req.user.username) : { enabled: false }); }));
  app.get('/api/feishu/bindings/:id/conflict', authenticated, route(async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ conflict: service().store.owned(req.params.id, req.user.username).conflict });
  }));
  app.post('/api/feishu/embed', authenticated, route(async (req, res) => {
    const url = componentPageUrl(req.body.url, req.get('origin'), req.get('host'));
    res.set('Cache-Control', 'no-store');
    res.json(await embedAuth(current(), req.user.username, url, req.body.documentUrl));
  }));
  app.post('/api/feishu/connect', authenticated, route(async (req, res) => {
    const origin = req.get('origin');
    const url = origin && URL.parse(origin);
    if (!url || !['https:', 'http:'].includes(url.protocol) || url.origin !== origin || url.host !== req.get('host')) throw new SyncError('sync_bad_origin');
    const nonce = oauthNonce(req) || randomBytes(24).toString('base64url');
    res.set('Set-Cookie', `hare_feishu_nonce=${nonce}; HttpOnly; SameSite=Lax; Path=/api/feishu; Max-Age=300${url.protocol === 'https:' ? '; Secure' : ''}`);
    res.json({ url: service().authorize(req.user.username, origin, req.body.returnPath === '/m' ? '/m' : '/', nonce) });
  }));
  app.delete('/api/feishu/connection', authenticated, route(async (req, res) => { await service().disconnect(req.user.username); res.json({ ok: true }); }));
  app.post('/api/feishu/bindings', authenticated, route(async (req, res) => {
    for (const field of ['machineId', 'root', 'path', 'link', 'folder']) if (typeof req.body[field] !== 'string') throw new SyncError('sync_invalid_field', { field });
    if (!['create', 'bind', 'import'].includes(req.body.mode as string)) throw new SyncError('sync_invalid_field', { field: 'mode' });
    const sync = service();
    res.json(sync.summary(await sync.bind(req.user.username, req.body as unknown as BindInput)));
  }));
  app.post('/api/feishu/bindings/:id/sync', authenticated, route(async (req, res) => {
    const sync = service(), binding = sync.store.owned(req.params.id, req.user.username);
    const choice = req.body.choice;
    if (choice !== undefined && choice !== 'local' && choice !== 'remote') throw new SyncError('sync_invalid_field', { field: 'choice' });
    let expected: { sha256: string | null; revision: number } | undefined;
    if (choice) {
      if ((req.body.sha256 !== null && typeof req.body.sha256 !== 'string') || typeof req.body.revision !== 'number') throw new SyncError('sync_invalid_field', { field: 'revision' });
      expected = { sha256: req.body.sha256, revision: req.body.revision };
    }
    res.json(sync.summary(await sync.sync(binding.id, choice, expected)));
  }));
  app.delete('/api/feishu/bindings/:id', authenticated, route(async (req, res) => { await service().unbind(req.user.username, req.params.id); res.json({ ok: true }); }));
}

function oauthNonce(req: Request): string {
  const cookie = req.get('cookie');
  return cookie ? (/(?:^|;\s*)hare_feishu_nonce=([A-Za-z0-9_-]{32})(?:;|$)/.exec(cookie)?.[1] || '') : '';
}

import { AnnotationError } from './doc-annotations.mts';
import type { LocalDocs } from './local-docs.mts';
import * as folders from './session-folders.mts';
import { parseEdit } from './folder-panel.mts';
import { hosts } from './feishu-api.mts';
import type { FeishuSync } from './feishu-sync.mts';
import { SyncError, syncErrorFields } from '../../lib/doc-sync-files.mts';
interface Request { user: { username: string }; params: { folderId: string }; body: unknown }
interface Response { status(code: number): Response; json(body: object): void }
type Handler = (req: Request, res: Response, next: (error?: unknown) => void) => void;
interface App { post(path: string, ...handlers: Handler[]): void }
interface Relay { localDocs: LocalDocs; feishu: FeishuSync | null; _pushProjectFolders(username: string): void }
export function registerFolderPanelRoutes(app: App, authenticated: Handler, current: () => Relay): void {
  const route = (create: boolean): Handler => (req, res) => {
    void (async () => {
      const owner = req.user.username, relay = current();
      const folder = folders.listFolders(owner).find(f => f.id === req.params.folderId);
      if (!folder) throw new SyncError('folder_not_found');
      const sync = relay.feishu;
      if (create) {
        if (!sync) throw new SyncError('sync_disabled');
        const id = await sync.api(owner).create(folder.name);
        const url = `https://${hosts(sync.config.domain).docs}/docx/${id}`;
        // Creation has already succeeded remotely. Report its URL if local association fails.
        try { folders.updatePanel(owner, folder.id, { collection: 'documents', action: 'add', url, name: folder.name }, { name: folder.name, documentId: id }); }
        catch (error) { throw new SyncError('folder_document_unlinked', { url, detail: String(error) }); }
      } else {
        const edit = parseEdit(req.body);
        let resolved: { name: string; documentId: string } | undefined;
        if (edit.collection === 'documents' && edit.kind === 'local' && edit.action === 'add') edit.path = (await relay.localDocs.check(edit.machineId!, edit.path!)).path;
        if ((edit.kind === undefined || edit.kind === 'feishu') && edit.collection === 'documents' && edit.action === 'add' && sync && sync.connectionStatus(owner) === 'connected') {
          const api = sync.api(owner), documentId = await api.resolve(edit.url!);
          resolved = { name: (await api.document(documentId)).title, documentId };
        }
        folders.updatePanel(owner, folder.id, edit, resolved);
      }
      relay._pushProjectFolders(owner);
      res.json({ ok: true });
    })().catch(error => res.status(error instanceof SyncError || error instanceof AnnotationError ? 400 : 500).json(error instanceof SyncError ? syncErrorFields(error) : error instanceof AnnotationError ? { code: error.code, params: error.params } : { code: 'folder_save_failed', params: { detail: String(error) } }));
  };
  app.post('/api/project-folders/:folderId/items', authenticated, route(false));
  app.post('/api/project-folders/:folderId/documents', authenticated, route(true));
}

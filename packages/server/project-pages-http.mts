import owners from './session-owners.js';
import { folderSessions, ownsFolder } from './session-folders.mts';
import { editPage, newestOnce, pageOf, parsePageEdit, suggestedRoots, type ProjectPage, type ReportedRoot } from './project-pages.mts';
import type { SessionShows } from './session-show.mts';
import type { FeishuSync } from './feishu-sync.mts';
import { SyncError, syncErrorFields } from '../../lib/doc-sync-files.mts';

/** Advertised in whoami.features: without it the browser neither asks for a page nor offers to add a directory. */
export const PROJECT_DOCS_FEATURE = 'project-docs/1';
/** The same for choosing the project document. */
export const PROJECT_MAIN_FEATURE = 'project-main/1';

/** The same for a Feishu document as the project document: this relay reads its text for the page. */
export const PROJECT_FEISHU_FEATURE = 'project-main-feishu/1';

interface User { username: string; role: string }
interface Request { user: User; params: { folderId: string }; query: Record<string, unknown>; body: unknown }
interface Response { set(name: string, value: string): Response; status(code: number): Response; json(body: object): void }
type Handler = (req: Request, res: Response, next: (error?: unknown) => void) => void;
interface App { get(path: string, ...handlers: Handler[]): void; post(path: string, ...handlers: Handler[]): void }
interface Relay { feishu: FeishuSync | null; shows: SessionShows; _rootsOf(username: string, folderId: string): { machineId: string; roots: ReportedRoot[] }[]; _machineHasSession(machineId: string, sessionId: string): boolean; _pushProjectPage(username: string, folderId: string): void }

/**
 * What the browser cannot put together itself. The documents of sessions it can see are pushed to it anyway (show_state);
 * of a session that has ended it does not know the folder. Whoever lost access to the session no longer gets them.
 */
export function pageView(relay: Relay, user: User, folderId: string): Omit<ProjectPage, 'refused'> & { suggested: { machineId: string; path: string }[] } {
  const { roots, docs, hidden, main } = pageOf(folderId), suggested = suggestedRoots(folderId, relay._rootsOf(user.username, folderId));
  const ended = folderSessions(user.username, folderId).filter(s => !relay._machineHasSession(s.machineId, s.sessionId))
    .flatMap(s => relay.shows.shownIn(s).map(item => ({ ...item, ...s })));
  return { roots, docs: newestOnce([...docs, ...ended], hidden).filter(doc => owners.canAccess(user, doc.machineId, doc.sessionId)), hidden, main, suggested };
}

export function registerProjectPageRoutes(app: App, authenticated: Handler, current: () => Relay): void {
  const route = (change: boolean): Handler => (req, res) => {
    const { user, params: { folderId } } = req, relay = current();
    try {
      if (!ownsFolder(user.username, folderId)) throw new SyncError('folder_not_found');
      if (change) {
        editPage(folderId, parsePageEdit(req.body));
        relay._pushProjectPage(user.username, folderId);
      }
      res.set('Cache-Control', 'no-store').json(pageView(relay, user, folderId));
    } catch (error) {
      if (!(error instanceof SyncError)) throw error;
      res.status(error.code === 'folder_save_failed' ? 500 : 400).json(syncErrorFields(error));
    }
  };
  // The project document when it is one of Feishu. Which one is not up to the request: only what has been chosen is read
  app.get('/api/project-folders/:folderId/main', authenticated, (req, res, next) => {
    void (async () => {
      const { user, params: { folderId } } = req, { feishu } = current();
      if (!ownsFolder(user.username, folderId)) throw new SyncError('folder_not_found');
      const { main } = pageOf(folderId);
      if (!main || !('url' in main)) throw new SyncError('sync_bad_link');
      if (!feishu) throw new SyncError('sync_disabled');
      const { title, revision, changedAt, markdown } = await feishu.texts.read(user.username, main.url);
      // Asked every minute, and some are hundreds of pages long
      const same = req.query.revision === `${revision}` && req.query.url === main.url;
      res.set('Cache-Control', 'no-store').json({ url: main.url, title, revision, changedAt, ...(!same && { content: markdown }) });
    })().catch(error => { if (error instanceof SyncError) res.status(400).json(syncErrorFields(error)); else next(error); });
  });
  app.get('/api/project-folders/:folderId/page', authenticated, route(false));
  app.post('/api/project-folders/:folderId/page', authenticated, route(true));
}

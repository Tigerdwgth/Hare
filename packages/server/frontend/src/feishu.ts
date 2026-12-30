import { useCallback, createContext, useEffect, useState } from 'react';
export const FeishuEnabled = createContext(false);
export interface Failure { code: string; params: Record<string, string | number>; at?: number }
export type SyncStatus = 'synced' | 'syncing' | 'conflict' | 'offline' | 'reauthorize' | 'error';
export interface ConflictVersion { sha256: string | null; revision: number }
export interface Conflict extends ConflictVersion { local: string; remote: string }
export interface Binding {
  id: string; machineId: string; root: string; path: string; url: string; documentId: string;
  status: SyncStatus; lastSyncAt: number | null; online: boolean;
  error: Failure | null;
  conflict: ConflictVersion | null;
}
export interface FeishuState { enabled: boolean; connection: 'connected' | 'disconnected' | 'reauthorize'; machines: string[]; bindings: Binding[] }
export interface DocumentVisit { documentId: string; url?: string; path?: string; hash?: string; search?: string }
/** Which document is open on a project page, and the ones before and after it. No visits: the page itself. */
export interface DocumentNavigation { visits: DocumentVisit[]; index: number }
export const PROJECT_FRONT: DocumentNavigation = { visits: [], index: 0 };
export interface FeishuProject { folderId: string; documentId: string; url?: string }
// OAuth returns to / or /m. Keep the panel selection in the tab that started it.
export const returnKey = 'hare-feishu-project-return';
export function returningProject(): FeishuProject | null {
  if (new URLSearchParams(location.search).get('feishu') !== 'connected') return null;
  const saved = sessionStorage.getItem(returnKey);
  return saved === null ? null : JSON.parse(saved);
}
/** half: on a tablet each half of the screen has a session list of its own (docs/split-view.md); this one's project page it is. */
type LinkedProject = { folderId: string; visit?: DocumentVisit; half?: string };
/** The document that is open on a project page of the phone or tablet, kept in the history entry so that a reload comes back to it. */
export function savedDocument(half?: string): LinkedProject | null {
  const saved = history.state?.folderDocument;
  return saved && (saved.half ?? half) === half ? saved : null;
}
export const saveDocument = (folderDocument: LinkedProject | null) => history.replaceState({ ...history.state, folderDocument }, '');
/**
 * The half whose session list opens with a project page (useLinkedProject), of those the page starts with. A document that was open in
 * a half that is not there any more moves to the active one: else it is lost, and comes up in the next half that gets the same name.
 */
export function linkedHalf<Id extends string>(halves: Id[], active: Id): Id | undefined {
  if (returningProject()) return active;
  const saved = history.state?.folderDocument as LinkedProject | undefined;
  if (!saved) return undefined;
  const at = halves.find(id => id === (saved.half ?? id));
  if (!at) saveDocument({ ...saved, half: active });
  return at ?? active;
}

/** The project to open with: the one a link names (feishu-link.ts), the one Feishu was connected from, or the one before a reload. */
export function useLinkedProject(half?: string) {
  const [linked] = useState<LinkedProject | null>(() => {
    const back = returningProject();
    return back ? { folderId: back.folderId, visit: { documentId: back.documentId, url: back.url } } : savedDocument(half);
  });
  useEffect(() => {
    const url = new URL(location.href);
    if (!url.searchParams.has('feishu')) return;
    if (returningProject()) {
      url.searchParams.delete('feishu');
      history.replaceState(history.state, '', url);
    }
    sessionStorage.removeItem(returnKey);
  }, []);
  return linked;
}

/** The project page of the phone's session list. returnTo: the project to open with, when no document is being returned to. */
export function useFeishuProjectSelection(returnTo?: string | null, half?: string) {
  const [panelHistories] = useState(() => new Map<string, DocumentNavigation>());
  const linked = useLinkedProject(half);
  const [selection, setSelection] = useState(linked ?? (returnTo ? { folderId: returnTo } : null));
  const setProjectId = useCallback((folderId: string | null) => {
    if (savedDocument(half)) saveDocument(null);
    setSelection(folderId ? { folderId } : null);
  }, [half]);
  return { panelHistories, setProjectId, projectId: selection?.folderId, initialVisit: selection?.visit };
}

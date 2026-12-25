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
export interface DocumentNavigation { visits: DocumentVisit[]; index: number }
export interface FeishuProject { folderId: string; documentId: string; url?: string }
// OAuth returns to / or /m. Keep the panel selection in the tab that started it.
export const returnKey = 'hare-feishu-project-return';
export function returningProject(): FeishuProject | null {
  if (new URLSearchParams(location.search).get('feishu') !== 'connected') return null;
  const saved = sessionStorage.getItem(returnKey);
  return saved === null ? null : JSON.parse(saved);
}
/** returnTo: the project to open with, when no document is being returned to. */
export function useFeishuProjectSelection(returnTo?: string | null) {
  const [panelHistories] = useState(() => new Map<string, DocumentNavigation>());
  const [selection, setSelection] = useState<{ folderId: string; documentId?: string; url?: string } | null>(() =>
    returningProject() ?? (history.state?.folderDocument ? { folderId: history.state.folderDocument.folderId } : returnTo ? { folderId: returnTo } : null));
  useEffect(() => {
    const url = new URL(location.href);
    if (!url.searchParams.has('feishu')) return;
    if (returningProject()) {
      url.searchParams.delete('feishu');
      history.replaceState(history.state, '', url);
    }
    sessionStorage.removeItem(returnKey);
  }, []);
  const setProjectId = useCallback((folderId: string | null) => {
    history.replaceState({ ...history.state, folderDocument: null }, '');
    setSelection(folderId ? { folderId } : null);
  }, []);
  return { panelHistories, setProjectId, projectId: selection?.folderId, initialDocumentId: selection?.documentId, initialUrl: selection?.url };
}

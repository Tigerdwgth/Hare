import { readSessionToken } from './session-ticket';
import { createContext, useContext, useCallback, useEffect, useState } from 'react';
export const FeishuEnabled = createContext(false);
export interface Failure { code: string; params: Record<string, string | number>; at?: number }
export type SyncStatus = 'synced' | 'syncing' | 'conflict' | 'offline' | 'reauthorize' | 'error';
export interface ConflictVersion { sha256: string | null; revision: number }
export interface Conflict extends ConflictVersion { local: string; remote: string }
export interface Binding {
  id: string; machineId: string; root: string; path: string; url: string;
  status: SyncStatus; lastSyncAt: number | null; online: boolean;
  error: Failure | null;
  conflict: ConflictVersion | null;
}
export interface FeishuState { enabled: boolean; connection: 'connected' | 'disconnected' | 'reauthorize'; machines: string[]; bindings: Binding[] }
export async function feishuRequest<T>(route = '', method = 'GET', body?: object, token = readSessionToken()): Promise<T> {
  const response = await fetch(`/api/feishu${route}`, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw data;
  return data as T;
}
export interface DocumentVisit { documentId: string; url?: string; path?: string; hash?: string }
export interface DocumentNavigation { visits: DocumentVisit[]; index: number }
export interface FeishuProject { folderId: string; documentId: string; url?: string }
// OAuth returns to / or /m. Keep the panel selection in the tab that started it.
const returnKey = 'hare-feishu-project-return';
export async function connectFeishu(token: string, project?: FeishuProject) {
  const { url } = await feishuRequest<{ url: string }>('/connect', 'POST', { returnPath: location.pathname }, token);
  if (project) sessionStorage.setItem(returnKey, JSON.stringify(project));
  else sessionStorage.removeItem(returnKey);
  location.href = url;
}
export function returningProject(): FeishuProject | null {
  if (new URLSearchParams(location.search).get('feishu') !== 'connected') return null;
  const saved = sessionStorage.getItem(returnKey);
  return saved === null ? null : JSON.parse(saved);
}
export function useFeishuProjectSelection() {
  const [panelHistories] = useState(() => new Map<string, DocumentNavigation>());
  const [selection, setSelection] = useState<{ folderId: string; documentId?: string; url?: string } | null>(() =>
    returningProject() ?? (history.state?.folderDocument ? { folderId: history.state.folderDocument.folderId } : null));
  useEffect(() => {
    const url = new URL(location.href);
    if (!url.searchParams.has('feishu')) return;
    if (returningProject()) {
      url.searchParams.delete('feishu');
      history.replaceState(history.state, '', url);
    }
    sessionStorage.removeItem(returnKey);
  }, []);
  return { panelHistories, projectId: selection?.folderId, initialDocumentId: selection?.documentId, initialUrl: selection?.url,
    setProjectId: (folderId: string | null) => {
      history.replaceState({ ...history.state, folderDocument: null }, '');
      setSelection(folderId ? { folderId } : null);
    } };
}
export function failureOf(error: unknown): Failure {
  if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string') return error as Failure;
  return { code: 'sync_failed', params: { detail: error instanceof Error ? error.message : String(error) } };
}
export function useFeishu(token?: string) {
  const enabled = useContext(FeishuEnabled);
  const [state, setState] = useState<FeishuState | null>(null), [error, setError] = useState<Failure | null>(null);
  const reload = useCallback(async () => {
    if (!enabled) return;
    try { setState(await feishuRequest<FeishuState>('', 'GET', undefined, token)); setError(null); }
    catch (error) { setError(failureOf(error)); }
  }, [token, enabled]);
  useEffect(() => { if (!enabled) return; void reload(); const interval = setInterval(() => void reload(), 5000); return () => clearInterval(interval); }, [reload, enabled]);
  return { state, error, reload };
}
// Align on equal lines without allocating an N*M matrix for long documents.
export function diffLines(local: string, remote: string): { local: string | null; remote: string | null; changed: boolean }[] {
  const a = local.split('\n'), b = remote.split('\n'), rows: { local: string | null; remote: string | null; changed: boolean }[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { rows.push({ local: a[i++], remote: b[j++], changed: false }); continue; }
    const nextB = i < a.length ? b.indexOf(a[i], j + 1) : -1;
    const nextA = j < b.length ? a.indexOf(b[j], i + 1) : -1;
    if (nextB !== -1 && (nextA === -1 || nextB - j <= nextA - i)) {
      while (j < nextB) rows.push({ local: null, remote: b[j++], changed: true });
    } else if (nextA !== -1) {
      while (i < nextA) rows.push({ local: a[i++], remote: null, changed: true });
    } else rows.push({ local: i < a.length ? a[i++] : null, remote: j < b.length ? b[j++] : null, changed: true });
  }
  return rows;
}

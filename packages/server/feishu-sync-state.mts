import type { Block } from './feishu-api.mts';
import type { FileSnapshot, ImageFile } from '../../lib/doc-sync-files.mts';
export type SyncStatus = 'synced' | 'syncing' | 'conflict' | 'offline' | 'reauthorize' | 'error';
export interface RemoteSnapshot { revision: number; markdown: string; images: ImageFile[]; blocks?: Block[] }
export interface Baseline { sha256: string; revision: number; markdown: string; blocks?: Block[] }
export interface Binding {
  id: string; username: string; machineId: string; root: string; path: string;
  documentId: string; url: string; baseline: Baseline | null;
  importPending?: true;
  status: SyncStatus; lastSyncAt: number | null;
  error: { code: string; params: Record<string, string | number>; at: number } | null;
  conflict: { local: string; remote: string; sha256: string | null; revision: number } | null;
}
export type Decision = 'none' | 'push' | 'pull' | 'conflict' | 'offline' | 'reauthorize' | 'missing';
export function decideSync(baseline: Baseline | null, local: FileSnapshot | null, remoteRevision: number, authorized: boolean, choice?: 'local' | 'remote'): Decision {
  if (!authorized) return 'reauthorize';
  if (local === null) return 'offline';
  if (choice === 'remote') return 'pull';
  if (local.sha256 === null) return 'missing';
  if (choice === 'local') return 'push';
  if (baseline === null) return 'conflict';
  const localChanged = local.sha256 !== baseline.sha256;
  const remoteChanged = remoteRevision !== baseline.revision;
  if (localChanged && remoteChanged) return 'conflict';
  if (localChanged) return 'push';
  if (remoteChanged) return 'pull';
  return 'none';
}

import { createContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { lazyPanel } from '../lazy-chunk';
import { LazyPanel } from '../LazyPanel';
import { LatestDocs } from './latest-docs';
import type { createDocClient } from './doc-client';

const FolderDocumentViewer = lazyPanel(() => import('./FolderDocuments').then(m => ({ default: m.FolderDocumentViewer })));

interface Machine {
  machineId: string;
  capabilities?: string[];
}
export interface DocSession {
  machineId: string;
  sessionId: string;
  agent?: string;
  cwd?: string;
  autoSpawned?: boolean;
  mtime?: number | string;
  folderId?: string;
}
interface Folder {
  id: string;
  name: string;
  /** The directories on its project page */
  roots?: { machineId: string; path: string }[];
}
export interface FolderDocsContext {
  isAdmin: boolean;
  client: ReturnType<typeof createDocClient>;
  token: string;
  folders: Folder[] | null;
  machines: Machine[];
  sessions: DocSession[];
  features: string[] | null;
  publicHttpsOrigin: string | null;
}
export const Docs = createContext<FolderDocsContext | null>(null);
export function FolderDocsProvider({ value: { isAdmin, client, token, folders, machines, sessions, features, publicHttpsOrigin }, children }: { value: FolderDocsContext; children: ReactNode }) {
  const value = useMemo(() => ({ isAdmin, client, token, folders, machines, sessions, features, publicHttpsOrigin }),
    [isAdmin, client, token, folders, machines, sessions, features, publicHttpsOrigin]);
  const latest = useRef(value);
  useLayoutEffect(() => { latest.current = value; }, [value]);
  const [getLatest] = useState(() => () => latest.current);
  const params = new URLSearchParams(location.search);
  const path = params.get('document'),
    machineId = params.get('machine');
  return (
    <Docs.Provider value={value}><LatestDocs.Provider value={getLatest}>
      {path && machineId ? (
        <main style={{ height: '100dvh', display: 'flex', flexDirection: 'column' }}>
          <LazyPanel>
            <FolderDocumentViewer
              machineId={machineId}
              initialPath={path}
              sessionId={params.get('session') ?? undefined}
              initialHash={params.get('hash') ?? ''}
              initialSearch={params.get('search') ?? ''}
              folderId={params.get('folder')}
              mobile={matchMedia('(max-width: 700px)').matches}
            />
          </LazyPanel>
        </main>
      ) : (
        children
      )}
    </LatestDocs.Provider></Docs.Provider>
  );
}

import { createContext, type ReactNode } from 'react';
import { lazyPanel } from '../lazy-chunk';
import { LazyPanel } from '../LazyPanel';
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
  mtime?: number | string;
  folderId?: string;
}
interface Folder {
  id: string;
  name: string;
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
export function FolderDocsProvider({ value, children }: { value: FolderDocsContext; children: ReactNode }) {
  const params = new URLSearchParams(location.search);
  const path = params.get('document'),
    machineId = params.get('machine');
  return (
    <Docs.Provider value={value}>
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
    </Docs.Provider>
  );
}

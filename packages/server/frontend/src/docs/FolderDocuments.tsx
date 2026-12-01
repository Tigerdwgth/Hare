import { lazy, Suspense, createContext, useContext, useState, type ReactNode } from 'react';
import type { createDocClient } from './doc-client';
import { useT } from '../i18n/react';
import { describeServerMessage } from '../i18n/server-errors';
import { useLaunchMachine } from '../DefaultMachine';
import { shortMachineId } from '../machine-name';
import { useTheme } from '../theme';
const DocViewer = lazy(() => import('./DocViewer'));
import { siteSupport } from './site-preview';
import { AnnotationPanel } from './AnnotationPanel';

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
interface Context {
  client: ReturnType<typeof createDocClient>;
  token: string;
  folders: Folder[] | null;
  machines: Machine[];
  sessions: DocSession[];
  features: string[];
}
const Docs = createContext<Context | null>(null);
export function FolderDocsProvider({ value, children }: { value: Context; children: ReactNode }) {
  const params = new URLSearchParams(location.search);
  const path = params.get('document'),
    machineId = params.get('machine');
  return (
    <Docs.Provider value={value}>
      {path && machineId ? (
        <main style={{ height: '100dvh', display: 'flex', flexDirection: 'column' }}>
          <FolderDocumentViewer
            machineId={machineId}
            initialPath={path}
            folderId={params.get('folder')}
            mobile={matchMedia('(max-width: 700px)').matches}
          />
        </main>
      ) : (
        children
      )}
    </Docs.Provider>
  );
}
async function addDocument(context: Context, folder: string, machineId: string, path: string) {
  const response = await fetch(`/api/project-folders/${encodeURIComponent(folder)}/items`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${context.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      collection: 'documents',
      action: 'add',
      kind: 'local',
      machineId,
      path,
      name: path.split('/').pop(),
    }),
  });
  if (!response.ok) throw new Error(describeServerMessage(await response.json(), response.statusText));
}
export function AddLocalDocument({ folderId }: { folderId: string }) {
  const context = useContext(Docs);
  return context && <LocalForm context={context} folderId={folderId} />;
}
function LocalForm({ context, folderId }: { context: Context; folderId: string }) {
  const t = useT(),
    { machineId, choose } = useLaunchMachine(context.machines);
  const [path, setPath] = useState(''),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  return (
    <details className="local-doc-form">
      <summary>{t('project.addLocal')}</summary>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setError('');
          try {
            await addDocument(context, folderId, machineId, path);
            setPath('');
          } catch (e) {
            setError((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <label>
          {t('project.localPath')}
          <input
            required
            value={path}
            onChange={(e) => setPath(e.target.value)}
            placeholder="/home/alice/project/README.md"
          />
        </label>
        <details>
          <summary>{t('project.otherMachines')}</summary>
          <select aria-label={t('project.otherMachines')} value={machineId} onChange={(e) => choose(e.target.value)}>
            {context.machines.map((m) => (
              <option key={m.machineId} value={m.machineId}>
                {shortMachineId(m.machineId)}
              </option>
            ))}
          </select>
        </details>
        {!machineId && <p>{t('errors.annotation_offline')}</p>}
        <button disabled={busy || !machineId || !path}>{t('project.add')}</button>
        {error && <p role="alert">{error}</p>}
      </form>
    </details>
  );
}
export function AddToFolder({ machineId, path }: { machineId: string; path: string }) {
  const ctx = useContext(Docs),
    t = useT();
  const [open, setOpen] = useState(false),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false);
  if (!ctx || !ctx.folders || !/\.(md|markdown|html|htm)$/i.test(path)) return null;
  return (
    <span>
      <button onClick={() => setOpen(!open)}>{t('project.addToFolder')}</button>
      {open && (
        <select
          aria-label={t('project.addToFolder')}
          value=""
          disabled={busy}
          onChange={async (e) => {
            const folder = e.target.value;
            setBusy(true);
            setError('');
            try {
              await addDocument(ctx, folder, machineId, path);
              setOpen(false);
            } catch (e) {
              setError((e as Error).message);
            } finally {
              setBusy(false);
            }
          }}
        >
          <option value="">{t(ctx.folders.length ? 'project.chooseFolder' : 'project.noFolders')}</option>
          {ctx.folders.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
      )}
      {error && <span role="alert">{error}</span>}
    </span>
  );
}
export function FolderDocumentViewer({
  machineId,
  initialPath,
  folderId,
  mobile,
  onBack,
}: {
  machineId: string;
  initialPath: string;
  folderId: string | null;
  mobile: boolean;
  onBack?: () => void;
}) {
  const ctx = useContext(Docs)!,
    t = useT(),
    theme = useTheme();
  const [location, navigate] = useState({ path: initialPath, hash: '', seq: 0 });
  const machine = ctx.machines.find((m) => m.machineId === machineId);
  const params = new URLSearchParams({ machine: machineId, document: location.path });
  if (folderId) params.set('folder', folderId);
  return (
    <div
      className="folder-doc-viewer"
      style={{
        display: 'flex',
        flex: 1,
        minHeight: 0,
        flexDirection: 'column',
        background: theme.bgBase,
        color: theme.textPrimary,
      }}
    >
      <div style={{ padding: 8, display: 'flex', gap: 10 }}>
        {onBack && (
          <>
            <button onClick={onBack}>{t('project.backList')}</button>
            <a
              style={{ color: theme.accent, alignSelf: 'center' }}
              href={'/?' + params}
              target="_blank"
              rel="noreferrer"
            >
              {t('docs.newTab')}
            </a>
          </>
        )}
      </div>
      {machine ? (
        <AnnotationPanel
          key={machineId + '\n' + location.path}
          ws={ctx.client.ws}
          machineId={machineId}
          path={location.path}
          sessions={ctx.sessions}
          folderId={folderId}
        >
          <Suspense fallback={<p>{t('common.loading')}</p>}>
            <DocViewer
              client={ctx.client}
              machineId={machineId}
              path={location.path}
              hash={location.hash}
              seq={location.seq}
              assetCwd={location.path.slice(0, location.path.lastIndexOf('/')) || '/'}
              visible
              touch={mobile}
              sitePreview={siteSupport(ctx.features, machine)}
              annotated
              onOpenDoc={(path: string, hash: string) => navigate((prev) => ({ path, hash, seq: prev.seq + 1 }))}
            />
          </Suspense>
        </AnnotationPanel>
      ) : (
        <p role="status">{t('errors.annotation_offline')}</p>
      )}
    </div>
  );
}

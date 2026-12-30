import { FolderDocumentHeader } from './FolderDocumentHeader';
import { Icon } from '../icons';
import { lazy, Suspense, useContext, useState, type CSSProperties, type ReactNode } from 'react';
import { Docs, type FolderDocsContext } from './FolderDocsProvider';
import { useT } from '../i18n/react';
import { describeServerMessage } from '../i18n/server-errors';
import { useLaunchMachine } from '../DefaultMachine';
import { shortMachineId } from '../machine-name';
import { useTheme } from '../theme';
import ErrorText from '../ErrorText';
const DocViewer = lazy(() => import('./DocViewer'));
import { siteSupport } from './site-preview';
import { AnnotationPanel } from './AnnotationPanel';
import { feishuDocumentUrl } from '../feishu-link';
import type { ShowItem } from './useSessionShow';

const supportsAnnotations = (path: string) => /\.(md|markdown|html|htm)$/i.test(path);
/** The request that keeps a document in a folder: a file of a machine, or what a session has shown (item). */
export function documentToAdd(machineId: string, path: string, item?: ShowItem) {
  const remote = item && (item.kind === 'feishu' || item.kind === 'web');
  return {
    collection: 'documents',
    action: 'add',
    ...(remote ? {kind: item.kind === 'feishu' && feishuDocumentUrl(path) ? 'feishu' : 'web', url: path}
      : {kind: 'local', machineId, path}),
    name: item ? item.title : path.split('/').pop(),
  };
}
async function addDocument(context: FolderDocsContext, folder: string, machineId: string, path: string, item?: ShowItem) {
  const response = await fetch(`/api/project-folders/${encodeURIComponent(folder)}/items`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${context.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(documentToAdd(machineId, path, item)),
  });
  if (!response.ok) throw new Error(describeServerMessage(await response.json(), response.statusText));
}
export function AddLocalDocument({ folderId }: { folderId: string }) {
  const context = useContext(Docs);
  return context && <LocalForm context={context} folderId={folderId} />;
}
function LocalForm({ context, folderId }: { context: FolderDocsContext; folderId: string }) {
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
        {error && <ErrorText>{error}</ErrorText>}
      </form>
    </details>
  );
}
export function AddToFolder({ machineId, path, showItem, sessionId, style }: { machineId: string; path: string; showItem?: ShowItem; sessionId?: string; style?: CSSProperties }) {
  const ctx = useContext(Docs),
    t = useT();
  const [open, setOpen] = useState(false),
    [error, setError] = useState(''),
    [busy, setBusy] = useState(false), [saved, setSaved] = useState(false);
  if (!ctx || !ctx.folders || (!showItem && !supportsAnnotations(path))) return null;
  const sessionFolder = sessionId && ctx.sessions.find(s => s.machineId === machineId && s.sessionId === sessionId)?.folderId;
  const defaultFolder = ctx.folders.find(f => f.id === sessionFolder);
  async function save(folder: string) {
    setBusy(true); setError('');
    try {
      await addDocument(ctx!, folder, machineId, path, showItem);
      setOpen(false); setSaved(true);
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  const label = showItem && saved ? t('docs.showFiled') : t('project.addToFolder');
  return (
    <span>
      <button disabled={busy || (!!defaultFolder && saved)} onClick={() => defaultFolder ? void save(defaultFolder.id) : setOpen(!open)} style={style}
        aria-label={label} title={label}>{showItem ? <Icon name={saved ? 'check' : 'folder-plus'} size={16}/> : label}</button>
      {open && (
        <select
          aria-label={t('project.addToFolder')}
          value=""
          disabled={busy}
          onChange={e => void save(e.target.value)}
        >
          <option value="">{t(ctx.folders.length ? 'project.chooseFolder' : 'project.noFolders')}</option>
          {ctx.folders.map((f) => (
            <option key={f.id} value={f.id}>
              {f.name}
            </option>
          ))}
        </select>
      )}
      {error && <ErrorText compact>{error}</ErrorText>}
    </span>
  );
}
export function FolderDocumentViewer({
  machineId,
  sessionId,
  initialPath,
  folderId,
  mobile,
  onBack, actions, historyControls, entries, onLocalLink, onDocumentLink, initialHash = '', initialSearch = '', seq = 0, visible = true, visit,
}: {
  machineId: string;
  initialPath: string;
  sessionId?: string;
  folderId: string | null;
  mobile: boolean;
  onBack?: () => void; actions?: ReactNode; historyControls?: ReactNode; initialHash?: string; initialSearch?: string;
  /** What the project page can do with the document, in its menu; each needs a relay with that feature */
  entries?: { feature?: string; label: string; start: (path: string) => void }[];
  onLocalLink?: (path: string, hash: string, search?: string) => void; onDocumentLink?: (url: string) => void;
  /** 带着同一个锚点又打开一次时要变，好再滚过去 */
  seq?: number; visible?: boolean; visit?: object;
}) {
  const ctx = useContext(Docs)!,
    t = useT(),
    theme = useTheme();
  const [location, navigate] = useState({ path: initialPath, hash: initialHash, search: initialSearch, seq: 0 });
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const [title, setTitle] = useState<string | null>(null);
  const machine = ctx.machines.find((m) => m.machineId === machineId);
  // 打开过就一直挂着：daemon 或 relay 重启的那几秒，正在写的批注和看到的位置都得留着
  const [seen, setSeen] = useState<string | null>(null);
  if (machine && seen !== machineId) setSeen(machineId);
  const params = new URLSearchParams({ machine: machineId, document: location.path });
  if (sessionId) params.set('session', sessionId);
  if (folderId) params.set('folder', folderId);
  if (location.hash) params.set('hash', location.hash);
  if (location.search) params.set('search', location.search);
  const annotated = supportsAnnotations(location.path);
  const viewer = (
    <Suspense fallback={<p>{t('common.loading')}</p>}>
      <DocViewer
        client={ctx.client}
        machineId={machineId}
        sessionId={sessionId}
        path={location.path}
        hash={location.hash}
        search={location.search}
        seq={location.seq + seq}
        includeProjectRoot
        assetCwd={location.path.slice(0, location.path.lastIndexOf('/')) || '/'}
        visible={visible}
        visit={visit}
        touch={mobile}
        sitePreview={siteSupport(ctx.features, machine)}
        folderToolbar={toolbar}
        onTitle={setTitle}
        entries={entries}
        annotated={annotated}
        onDocumentLink={onDocumentLink}
        onOpenDoc={onLocalLink ?? ((path: string, hash: string, search = '') => navigate((prev) => ({ path, hash, search, seq: prev.seq + 1 })))}
      />
    </Suspense>
  );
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
      {onBack && <FolderDocumentHeader historyControls={historyControls} onBack={onBack} name={location.path.split('/').pop()!} title={title} url={'/?' + params} externalLabel={t('docs.newTab')} actions={actions}>
        <div ref={setToolbar} />
      </FolderDocumentHeader>}
      {!machine && <p role="status">{t('errors.annotation_offline')}</p>}
      {seen !== machineId ? null : annotated ? (
        <AnnotationPanel
          quiet
          key={machineId + '\n' + location.path}
          ws={ctx.client.ws}
          machineId={machineId}
          online={!!machine?.capabilities?.includes('local-docs/1')}
          path={location.path}
          sessions={ctx.sessions}
          folderId={folderId}
        >
          {viewer}
        </AnnotationPanel>
      ) : viewer}
    </div>
  );
}

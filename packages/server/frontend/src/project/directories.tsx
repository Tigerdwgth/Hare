import { useContext, useEffect, useRef, useState } from 'react';
import { useLaunchMachine } from '../DefaultMachine';
import { Docs } from '../docs/FolderDocsProvider';
import { GIT_MARKS, docAbsPath, docTitle, formatRelativeTime } from '../docs/doc-paths';
import useProjectDocs from '../docs/useProjectDocs';
import { hasNews } from '../docs/doc-seen';
import { isHome } from '../docs/home';
import { useT } from '../i18n/react';
import { Icon } from '../icons';
import { lazyPanel } from '../lazy-chunk';
import { LazyPanel } from '../LazyPanel';
import { shortMachineId } from '../machine-name';
import { loadLastDir } from '../machine-prefs';
import { basename, parentDir } from '../path-utils';
import { useTheme } from '../theme';
import { documentWork } from './document-work';
import { usePage } from './page-context';
import { Act, MenuButton } from './parts';
import type { Root } from './project-work';
import { directoryDocumentId } from './session-documents';

// Directories of a project (docs/project-page.md): choosing one, the few documents changed last, and all of them.

const DocList = lazyPanel(() => import('../docs/DocList'));
const RECENT = 5;
interface Doc { path: string; kind: string; group: string; mtime: number; git?: string; title?: string }
interface Entry { name: string; path: string; type: string }

function useDirectory(root: Root, active: boolean) {
  const { client, machines } = useContext(Docs)!;
  const online = machines.some(m => m.machineId === root.machineId);
  const { list, error, retry } = useProjectDocs(client, root.machineId, root.path, active && online);
  return { client, online, list: list as { root: string; docs: Doc[]; receivedAt: number } | null, error, retry };
}

/** Its documents, newest first. Read only while it is open and can be seen. */
export function MountedRoot({ root, open: initial }: { root: Root; open: boolean }) {
  const page = usePage(), { p, visible, show, openDocument, pageDocuments } = page, [open, setOpen] = useState(initial), T = useTheme(), t = useT();
  const { online, list, error, retry } = useDirectory(root, visible && open), name = basename(root.path);
  const recent = [...list?.docs ?? []].sort((a, b) => b.mtime - a.mtime).slice(0, RECENT);
  return <section aria-label={name}>
    <div className="pp-item">
      <button type="button" className="pp-root" aria-expanded={open} title={root.auto ? `${root.path}\n${p('autoRoot')}` : root.path} onClick={() => setOpen(!open)}>
        <Icon name={open ? 'folder-open' : 'folder'} size={16} /><span>{name}</span><small>{shortMachineId(root.machineId)}</small>
        <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} />
      </button>
      <MenuButton label={p('rowMenu', { title: name })} items={[{ label: p('takeOff'), icon: 'close', onClick: () => void pageDocuments.edit({ action: 'unmount', id: root.id }) }]} />
    </div>
    {open && <div className="pp-inside">
      {!online ? <p className="pp-note">{p('directoryOffline', { machine: shortMachineId(root.machineId) })}</p>
        : error ? <p className="pp-error" role="alert">{error} <Act onClick={retry}>{p('retry')}</Act></p>
          : !list ? <p className="pp-note" role="status">{p('loading')}</p>
            : !recent.length && <p className="pp-note">{p('directoryEmpty')}</p>}
      {list && recent.map(doc => {
        const path = docAbsPath(list.root, doc.path), news = hasNews(root.machineId, path, doc.mtime), work = documentWork(page, { machineId: root.machineId, path }), title = docTitle(doc), file = basename(doc.path);
        const place = title ? doc.path : doc.path.slice(0, -file.length - 1);   // several directories may each have a README.md
        const mark = news ? undefined : GIT_MARKS[doc.git as keyof typeof GIT_MARKS];
        return <button key={doc.path} type="button" className="pp-child" title={path} onClick={() => openDocument(directoryDocumentId(root.machineId, path))}>
          <span>{title ?? file}{place && <small> {place}</small>}</span>
          {work && <small>{work}</small>}
          {news && <small style={{ color: T.accent }}>{t('docs.hasNews')}</small>}
          {mark && <small style={{ color: T[mark.tone as 'warning' | 'success'] ?? T.textMuted }}>{mark.label}</small>}
          <small>{formatRelativeTime(doc.mtime, list.receivedAt)}</small>
        </button>;
      })}
      {list && list.docs.length > RECENT && <button type="button" className="pp-all" onClick={() => show({ kind: 'documents', root })}>{p('allDocuments', { count: list.docs.length })}</button>}
    </div>}
  </section>;
}

/** Sessions of the project work there now and then: one press adds it, another takes the offer away for good. */
export function SuggestedRoot({ root: { machineId, path } }: { root: Pick<Root, 'machineId' | 'path'> }) {
  const { p, pageDocuments } = usePage(), [sending, setSending] = useState(false);
  const decide = (action: 'mount' | 'refuse') => { setSending(true); void pageDocuments.edit({ action, machineId, path }).then(() => setSending(false)); };
  return <article className="pp-item" aria-label={basename(path)}>
    <Icon name="folder" size={16} />
    <div className="pp-row-main" title={path}><span>{basename(path)}</span><p className="pp-who"><span>{p('suggestedRoot', { machine: shortMachineId(machineId) })}</span></p></div>
    <Act sends disabled={sending} onClick={() => decide('mount')}>{p('mountRoot')}</Act>
    <Act sends disabled={sending} onClick={() => decide('refuse')}>{p('refuseRoot')}</Act>
  </article>;
}

export function AllDocuments({ root, onPick }: { root: Root; onPick?: (path: string) => void }) {
  const { p, visible, mobile, openDocument } = usePage(), [filter, setFilter] = useState('');
  const { client, online, list, error } = useDirectory(root, visible);
  const problem = !online ? p('directoryOffline', { machine: shortMachineId(root.machineId) }) : error;
  return <>
    {problem && <p className="pp-error" role="alert">{problem}</p>}
    {list && <LazyPanel frame={notice => notice}>
      <DocList list={list} filter={filter} onFilter={setFilter} client={client} machineId={root.machineId} touch={mobile} onOpen={onPick ?? ((path: string) => openDocument(directoryDocumentId(root.machineId, path)))} />
    </LazyPanel>}
  </>;
}

/** Where a session of the project works is one press away; anywhere else is found by walking the directories. */
export function DirectoryPicker({ onDone }: { onDone: () => void }) {
  const { p, sessions, folderId, pageDocuments } = usePage(), { client, machines } = useContext(Docs)!;
  const { machineId, choose } = useLaunchMachine(machines), online = new Set(machines.map(m => m.machineId));
  const [adding, setAdding] = useState(false), [problem, setProblem] = useState('');
  // On whatever machine the sessions are, not only on the one chosen below
  const used = [...new Map(sessions.filter(s => s.folderId === folderId && online.has(s.machineId) && s.cwd && !isHome(s.cwd)).map(s => [`${s.machineId}\n${s.cwd}`, { machineId: s.machineId, path: s.cwd! }])).values()];
  /** The machine says which directory the documents are listed of: inside a repository its top. */
  async function add(machineId: string, path: string) {
    if (adding) return;
    setAdding(true); setProblem('');
    try {
      const { root } = await client.listDocs(machineId, path) as { root: string };
      if (isHome(root)) setProblem(p('homeDirectory'));
      else if (await pageDocuments.edit({ action: 'mount', machineId, path: root })) return onDone();
    } catch (error) { setProblem((error as Error).message); }
    setAdding(false);
  }
  if (!machineId) return <p className="pp-note pp-scroll">{p('fileNoMachine')}</p>;
  return <>
    <div className="pp-scroll" aria-busy={adding}>
      <p className="pp-note">{p('pickHint')}</p>
      {(problem || pageDocuments.error) && <p className="pp-error" role="alert">{problem || pageDocuments.error}</p>}
      {used.length > 0 && <>
        <h3>{p('usedHere')}</h3>
        {used.map(({ machineId, path }) => <button key={`${machineId}\n${path}`} type="button" className="pp-child" title={path} disabled={adding} onClick={() => void add(machineId, path)}>
          <Icon name="folder-plus" size={16} /><span>{basename(path)}</span><small className="pp-path"><bdi>{path}</bdi></small><small className="pp-machine">{shortMachineId(machineId)}</small>
        </button>)}
        <h3>{p('browse')}</h3>
      </>}
      {machines.length > 1 && <select className="pp-input" aria-label={p('directoryMachine')} value={machineId} onChange={event => choose(event.target.value)}>
        {machines.map(m => <option key={m.machineId} value={m.machineId}>{shortMachineId(m.machineId)}</option>)}
      </select>}
      <Browse key={machineId} machineId={machineId} adding={adding} add={path => void add(machineId, path)} />
    </div>
  </>;
}

function Browse({ machineId, adding, add }: { machineId: string; adding: boolean; add: (path: string) => void }) {
  const { p } = usePage(), { client, machines } = useContext(Docs)!;
  const [path, setPath] = useState<string>(() => loadLastDir(machineId) || (machines.find(m => m.machineId === machineId) as { defaultWorkDir?: string }).defaultWorkDir || '/');
  const [draft, setDraft] = useState<string | null>(null), field = useRef<HTMLInputElement>(null);
  const [answer, setAnswer] = useState<{ path: string; entries?: Entry[]; error?: string } | null>(null);
  useEffect(() => {
    let current = true;
    client.request({ type: 'list_dir', machineId, path }).then(
      ({ entries }: { entries: Entry[] }) => { if (current) setAnswer({ path, entries: entries.filter(e => e.type === 'dir') }); },
      (error: Error) => { if (current) setAnswer({ path, error: error.message }); });
    return () => { current = false; };
  }, [client, machineId, path]);
  // The end of a long path is what matters, also after a press on a directory
  useEffect(() => { field.current!.scrollLeft = field.current!.scrollWidth; }, [path]);
  const go = (next: string) => { setDraft(null); setPath(next); };
  const shown = answer?.path === path ? answer : null;
  return <>
    <form className="pp-write pp-path-row" onSubmit={event => { event.preventDefault(); field.current!.blur(); if (draft?.trim()) go(draft.trim()); }}>
      <button type="button" className="pp-more" aria-label={p('parentDirectory')} title={p('parentDirectory')} onClick={() => go(parentDir(path))}><Icon name="arrow-up" size={16} /></button>
      <input ref={field} className="pp-input" aria-label={p('directoryPath')} value={draft ?? path} autoCapitalize="off" autoCorrect="off" spellCheck={false} onChange={event => setDraft(event.target.value)} />
    </form>
    <div className="pp-acts pp-add-directory"><Act main disabled={adding || !shown?.entries || draft !== null || isHome(path)} onClick={() => add(path)}>{p('addDirectory', { name: basename(path) })}</Act></div>
    {isHome(path) && <p className="pp-note">{p('homeDirectory')}</p>}
    {!shown ? <p className="pp-note" role="status">{p('loading')}</p>
      : shown.error ? <p className="pp-error" role="alert">{shown.error}</p>
        : !shown.entries!.length && <p className="pp-note">{p('noDirectories')}</p>}
    {shown?.entries?.map(entry => <button key={entry.path} type="button" className="pp-child" onClick={() => go(entry.path)}><Icon name="folder" size={16} /><span>{entry.name}</span><Icon name="chevron-right" size={14} /></button>)}
  </>;
}

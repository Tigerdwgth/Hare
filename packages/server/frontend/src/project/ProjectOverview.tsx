import { useContext, useEffect, useMemo, useState } from 'react';
import { Docs } from '../docs/FolderDocsProvider';
import { docKindOf } from '../docs/doc-paths';
import { peekList } from '../docs/doc-store';
import useDocContent from '../docs/useDocContent';
import { formatRelativeTime } from '../i18n';
import { describeServerMessage } from '../i18n/server-errors';
import { Icon } from '../icons';
import { lazyPanel } from '../lazy-chunk';
import { LazyPanel } from '../LazyPanel';
import { shortMachineId } from '../machine-name';
import { basename } from '../path-utils';
import { describeReason } from '../session-messages';
import { excerptOf } from './excerpt';
import { SessionPicker } from './layers';
import { MAIN_NAME, PROJECT_MAIN, mainCandidates, type Listed, type LocalFile } from './main-document';
import { usePage } from './page-context';
import { Act, Block, MenuButton } from './parts';
import type { Root } from './project-work';
import { directoryDocumentId } from './session-documents';
import type { SessionRef } from './waiting';

// The project document on the page (docs/project-page.md): where the project stands, in the words of the one document
// the user has chosen for that. Sessions write it, the page only reads it.

const MarkdownDoc = lazyPanel(() => import('../docs/MarkdownDoc'));
const RETRY_MS = 10_000;
const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';

/** Whether this relay keeps a project document, and what is chosen; undefined until it has answered. */
export function useMain() {
  const { pageDocuments: { supported, kept, edit } } = usePage(), { features } = useContext(Docs)!;
  const able = supported && !!features?.includes(PROJECT_MAIN);
  return { able, main: able ? kept?.main : undefined, choose: (document: LocalFile | null) => edit({ action: 'main', document }) };
}

export function ProjectOverview() {
  const { p, show, work: { roots, documents } } = usePage(), { main } = useMain();
  if (main === undefined) return null;
  if (main && 'path' in main) return <Status key={`${main.machineId}\n${main.path}`} main={main} />;
  // One line, the same before and after anything is known of the directories
  if (!roots.length && !documents.some(row => row.kind === 'local')) return null;
  return <section className="pp-block" aria-label={p('mainDocument')}>
    <div className="pp-item pp-no-main"><Icon name="file-text" size={16} /><div className="pp-row-main">{p('noMain')}</div><Act onClick={() => show({ kind: 'pick-main' })}>{p('pickMain')}</Act></div>
  </section>;
}

function Status({ main }: { main: LocalFile }) {
  const { p, visible, now, openDocument, show } = usePage(), { client, machines } = useContext(Docs)!, { choose } = useMain();
  const { machineId, path } = main, online = machines.some(m => m.machineId === machineId), kind = docKindOf(path) as 'md' | 'html';
  const [attempt, setAttempt] = useState(0);
  const { doc, error, refreshError, loadAsset } = useDocContent({ client, machineId, path, assetCwd: parentOf(path), includeProjectRoot: true, skip: !online, visible: visible && online, reloadSeq: attempt });
  const excerpt = useMemo(() => doc && excerptOf(doc.content, kind), [doc, kind]);
  // Just asked for, it is written in a moment
  useEffect(() => {
    if (!error || !visible || !online) return undefined;
    const timer = setTimeout(() => setAttempt(n => n + 1), RETRY_MS);
    return () => clearTimeout(timer);
  }, [error, visible, online, attempt]);
  const open = (file = path) => openDocument(directoryDocumentId(machineId, file));
  const problem = !online ? p('mainOffline', { machine: shortMachineId(machineId) }) : error ?? refreshError;
  const note = excerpt && (problem ?? (excerpt.section ? null : p('noStatusSection')));
  return <Block title={p('status')}>
    <div className="pp-status">
      <p className="pp-who"><span title={`${shortMachineId(machineId)}: ${path}`}><strong>{main.name}</strong></span>
        {doc && <span>{formatRelativeTime(doc.mtime, { now })}</span>}{note && <span>{note}</span>}</p>
      <Act onClick={() => open()}>{p('fullText')}</Act>
      <MenuButton label={p('rowMenu', { title: main.name })} items={[
        { label: p('askUpdate'), icon: 'pencil', onClick: () => show({ kind: 'tell', title: p('askUpdateTitle'), text: p('askUpdateText', { path, machine: machineId }) }) },
        { label: p('changeMain'), icon: 'file-text', onClick: () => show({ kind: 'pick-main' }) },
        { label: p('dropMain'), icon: 'close', onClick: () => void choose(null) },
      ]} />
    </div>
    <div className="pp-status-text" data-kind={excerpt?.kind}>
      {problem && !excerpt ? <p className="pp-note">{problem}</p>
        : !excerpt ? <p className="pp-note" role="status">{p('loading')}</p>
          : !excerpt.text ? <p className="pp-note">{p('statusEmpty')}</p>
            : excerpt.kind === 'text' ? <p>{excerpt.text}</p>
              : <LazyPanel frame={notice => notice}><MarkdownDoc content={excerpt.text} docPath={path} root={doc!.projectRoot} loadAsset={loadAsset}
                onNavigate={(target: { type: string; path?: string; kind?: string | null }) => open(target.type === 'file' && target.kind ? target.path : undefined)} /></LazyPanel>}
    </div>
  </Block>;
}

/** What is in the directories of the project; read once, the page itself reads those that are open again and again. */
function useListed(roots: Root[]): { listed: Listed[]; reading: boolean } {
  const { client, machines } = useContext(Docs)!, [answers, setAnswers] = useState<Record<string, Listed | null>>({});
  const online = new Set(machines.map(m => m.machineId)), wanted = roots.filter(root => online.has(root.machineId)), key = wanted.map(root => root.id).join();
  useEffect(() => {
    let current = true;
    for (const { id, machineId, path } of wanted) {
      const answer = (list: Listed | null) => { if (current) setAnswers(prev => ({ ...prev, [id]: list && { ...list, machineId } })); };
      const known = peekList(client, machineId, path) as Listed | undefined;
      if (known) answer(known); else client.listDocs(machineId, path).then(list => answer(list as unknown as Listed), () => answer(null));
    }
    return () => { current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the directories are the same as long as their ids are
  }, [client, key]);
  return { listed: wanted.flatMap(root => answers[root.id] ?? []), reading: wanted.some(root => !(root.id in answers)) };
}

/** Choosing the project document: the likely ones first, then any other, last a new one. */
export function PickMain({ onDone }: { onDone: () => void }) {
  const { p, now, show, folderId, folders, pageDocuments, work: { roots, documents } } = usePage(), { choose } = useMain(), { listed, reading } = useListed(roots);
  const candidates = mainCandidates(documents, listed), project = folders.find(folder => folder.id === folderId)?.name ?? '';
  const pick = async (file: LocalFile) => { if (await choose(file)) onDone(); };
  const write = ({ machineId, path }: Root) => {
    const file = { machineId, path: `${path.replace(/\/$/, '')}/${MAIN_NAME}`, name: MAIN_NAME };
    show({ kind: 'tell', title: p('askWriteTitle'), text: p('askWriteText', { project, path: file.path, machine: machineId }), onSent: () => void choose(file) });
  };
  return <div className="pp-scroll">
    <p className="pp-note">{p('mainHint')}</p>
    {pageDocuments.error && <p className="pp-error" role="alert">{pageDocuments.error}</p>}
    {(reading || candidates.length > 0) && <h3>{p('mainExisting')}</h3>}
    {candidates.map(file => <button key={`${file.machineId}\n${file.path}`} type="button" className="pp-child" title={file.path} onClick={() => void pick({ machineId: file.machineId, path: file.path, name: file.name })}>
      <Icon name="file-text" size={16} /><span>{file.title ?? file.name}{file.title && <small> {file.name}</small>}</span>{file.mtime !== undefined && <small>{formatRelativeTime(file.mtime, { now })}</small>}
    </button>)}
    {reading && <p className="pp-note" role="status">{p('loading')}</p>}
    {roots.length > 0 && <>
      <h3>{p('mainOther')}</h3>
      {roots.map(root => <button key={root.id} type="button" className="pp-child" title={root.path} onClick={() => show({ kind: 'documents', root, onPick: path => void pick({ machineId: root.machineId, path, name: basename(path) }) })}>
        <Icon name="folder" size={16} /><span>{p('mainFrom', { name: basename(root.path) })}</span><small>{shortMachineId(root.machineId)}</small>
      </button>)}
      <h3>{p('mainNew')}</h3>
      {roots.map(root => <button key={root.id} type="button" className="pp-child" title={root.path} onClick={() => write(root)}>
        <Icon name="pencil" size={16} /><span>{p('askWrite', { name: basename(root.path) })}</span><small>{shortMachineId(root.machineId)}</small>
      </button>)}
      <p className="pp-note">{p('mainNotInGit')}</p>
    </>}
  </div>;
}

/** A message to one session, to be read and changed before it goes. Stays open until the relay has it. */
export function Tell({ text: initial, onSent }: { text: string; onSent: () => void }) {
  const { p, mobile, token } = usePage(), [text, setText] = useState(initial), [sending, setSending] = useState(false), [problem, setProblem] = useState('');
  const send = async ({ machineId, sessionId }: SessionRef) => {
    setSending(true); setProblem('');
    try {
      const response = await fetch('/api/messages/send', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ to: [`${machineId}/${sessionId}`], text: text.trim() }),
      });
      const answer = await response.json(), refused = answer.messages?.find((m: { status: string }) => ['denied', 'undeliverable', 'rejected'].includes(m.status));
      if (!response.ok) setProblem(describeServerMessage(answer, p('tellFailed')));
      else if (refused || !answer.messages.length) setProblem(refused?.reason ? describeReason(refused.reason) : p('tellFailed'));
      else return onSent();
    } catch { setProblem(p('tellUnsure')); }
    setSending(false);
  };
  return <SessionPicker onPick={ref => void send(ref)} disabled={sending || !text.trim()}>
    <textarea autoFocus={!mobile} className="pp-input" rows={7} maxLength={4000} readOnly={sending} aria-label={p('tellText')} value={text} onChange={event => setText(event.target.value)} />
    {problem && <p className="pp-error" role="alert">{problem}</p>}
    <h3>{p(sending ? 'telling' : 'tellWho')}</h3>
  </SessionPicker>;
}

import { useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { firstHeading, pageTitle } from '../../../../../lib/doc-heading.mts';
import { Docs } from '../docs/FolderDocsProvider';
import { docKindOf } from '../docs/doc-paths';
import { peekList } from '../docs/doc-store';
import useDocContent from '../docs/useDocContent';
import { failureOf } from '../feishu-client';
import { feishuDocumentUrl } from '../feishu-link';
import { feishuErrorMessage } from '../FeishuSync';
import { formatRelativeTime } from '../i18n';
import { useLocale } from '../i18n/react';
import { describeServerMessage } from '../i18n/server-errors';
import { Icon } from '../icons';
import { lazyPanel } from '../lazy-chunk';
import { LazyPanel } from '../LazyPanel';
import { shortMachineId } from '../machine-name';
import { basename } from '../path-utils';
import { readSessionToken } from '../session-ticket';
import { documentIdOf, savedDocument } from './document-work';
import { excerptOf, type Excerpt } from './excerpt';
import { SessionPicker } from './layers';
import { MAIN_NAME, PROJECT_FEISHU, PROJECT_MAIN, mainCandidates, type Listed, type LocalFile } from './main-document';
import { usePage } from './page-context';
import { Act, Block, MenuButton } from './parts';
import { documentKey, type Root } from './project-work';
import { directoryDocumentId } from './session-documents';
import type { DocumentPlace, Session } from './waiting';

// The project document on the page (docs/project-page.md): where the project stands, in the words of the one document
// the user has chosen for that. Sessions write it, the page only reads it.

const MarkdownDoc = lazyPanel(() => import('../docs/MarkdownDoc'));
const RETRY_MS = 10_000, FEISHU_MS = 60_000;
const parentOf = (path: string) => path.slice(0, path.lastIndexOf('/')) || '/';

/** Whether this relay keeps a project document, and what is chosen; undefined until it has answered. */
export function useMain() {
  const { pageDocuments: { supported, kept, edit } } = usePage(), { features } = useContext(Docs)!;
  const able = supported && !!features?.includes(PROJECT_MAIN), feishu = able && !!features?.includes(PROJECT_FEISHU);
  /** Files, and the documents of Feishu this relay can read; any other page only has an address. */
  const canBe = (document: DocumentPlace) => 'path' in document ? able && docKindOf(document.path) !== null : feishu && feishuDocumentUrl(document.url) !== null;
  return { canBe, main: able ? kept?.main : undefined, choose: (document: DocumentPlace | null) => edit({ action: 'main', document }) };
}

export function ProjectOverview() {
  const { p, show, work: { roots, documents } } = usePage(), { main, canBe } = useMain();
  if (main === undefined) return null;
  if (main) return 'path' in main ? <FileStatus key={documentKey(main)} main={main} /> : <FeishuStatus key={main.url} main={main} />;
  // One line, the same before and after anything is known of the directories
  if (!roots.length && !documents.map(savedDocument).some(canBe)) return null;
  return <section className="pp-block" aria-label={p('mainDocument')}>
    <div className="pp-item pp-no-main"><Icon name="file-text" size={16} /><div className="pp-row-main">{p('noMain')}</div><Act onClick={() => show({ kind: 'pick-main' })}>{p('pickMain')}</Act></div>
  </section>;
}

function FileStatus({ main }: { main: LocalFile }) {
  const { p, visible, now, openDocument } = usePage(), { client, machines } = useContext(Docs)!;
  const { machineId, path } = main, online = machines.some(m => m.machineId === machineId), kind = docKindOf(path) as 'md' | 'html';
  const [attempt, setAttempt] = useState(0);
  const { doc, error, refreshError, loadAsset } = useDocContent({ client, machineId, path, assetCwd: parentOf(path), includeProjectRoot: true, skip: !online, visible: visible && online, reloadSeq: attempt });
  const excerpt = useMemo(() => doc && excerptOf(doc.content, kind), [doc, kind]);
  const title = useMemo(() => doc && (kind === 'md' ? firstHeading(doc.content) : pageTitle(doc.content)), [doc, kind]);
  // Just asked for, it is written in a moment
  useEffect(() => {
    if (!error || !visible || !online) return undefined;
    const timer = setTimeout(() => setAttempt(n => n + 1), RETRY_MS);
    return () => clearTimeout(timer);
  }, [error, visible, online, attempt]);
  const open = (file = path) => openDocument(directoryDocumentId(machineId, file));
  const problem = !online ? p('mainOffline', { machine: shortMachineId(machineId) }) : error ?? refreshError;
  return <Status name={title ?? main.name} place={`${shortMachineId(machineId)}: ${path}`} time={doc && formatRelativeTime(doc.mtime, { now })} excerpt={excerpt} problem={problem}
    onOpen={() => open()} request={p('askUpdateText', { path, machine: machineId })}>
    {text => <MarkdownDoc content={text} docPath={path} root={doc!.projectRoot} loadAsset={loadAsset}
      onNavigate={(target: { type: string; path?: string; kind?: string | null }) => open(target.type === 'file' && target.kind ? target.path : undefined)} />}
  </Status>;
}

const noAsset = () => Promise.reject(new Error('Not in the text'));

interface FeishuDoc { title: string; revision: number; changedAt?: number; content: string }
/** The relay reads it with the user's own Feishu account, and again every minute while the page is shown. */
function FeishuStatus({ main }: { main: { url: string; name: string } }) {
  const page = usePage(), { p, visible, now, folderId, token, openDocument, work } = page, locale = useLocale();
  const [doc, setDoc] = useState<FeishuDoc | null>(null), shown = useRef<FeishuDoc>(null), [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    if (!visible) return undefined;
    const stop = new AbortController();
    const read = async () => {
      try {
        const response = await fetch(`/api/project-folders/${encodeURIComponent(folderId)}/main?${new URLSearchParams(shown.current ? { url: main.url, revision: `${shown.current.revision}` } : {})}`, { headers: { Authorization: `Bearer ${readSessionToken() ?? token}` }, signal: stop.signal });
        const answer = await response.json();
        if (stop.signal.aborted) return;
        if (response.ok) { shown.current = { ...shown.current, ...answer }; setDoc(shown.current); setProblem(null); } else setProblem(feishuErrorMessage(locale, failureOf(answer)));
      } catch (error) { if (!stop.signal.aborted) setProblem(feishuErrorMessage(locale, failureOf(error))); }
    };
    void read();
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void read(); }, FEISHU_MS);
    return () => { stop.abort(); clearInterval(timer); };
  }, [visible, folderId, token, main.url, locale]);
  const content = doc?.content, excerpt = useMemo(() => content === undefined ? null : excerptOf(content, 'md'), [content]), id = documentIdOf(work, main);
  const open = () => { if (id !== null) openDocument(id); else window.open(main.url, '_blank', 'noopener'); };
  return <Status name={doc?.title || main.name} place={main.url} time={doc?.changedAt && formatRelativeTime(doc.changedAt, { now })} excerpt={excerpt} problem={problem} onOpen={open} request={p('askUpdateFeishu', { url: main.url })}>
    {text => <MarkdownDoc content={text} docPath="" root="" loadAsset={noAsset} onNavigate={open} />}
  </Status>;
}

/** By document, for as long as this page of the browser lives. */
const heights = new Map<string, number>();
/**
 * As high as the text, up to the limit of the style sheet. Decided once while the page is open and remembered for the next
 * time, so that what stands below does not move when the text arrives or changes.
 */
function useStatusHeight(place: string, ready: boolean) {
  const text = useRef<HTMLDivElement>(null), fixed = useRef(false), [height, setHeight] = useState<number | null>(() => heights.get(place) ?? null), [more, setMore] = useState(false);
  useEffect(() => {
    if (!ready) return undefined;
    const box = text.current!, inner = box.firstElementChild as HTMLElement;
    const measure = () => {
      const needed = inner.scrollHeight;
      if (!needed) return;   // out of sight, or the Markdown is still on its way
      if (!fixed.current && inner.querySelector('.md-body, p:not([role])')) {
        fixed.current = true;
        setHeight(needed);
        heights.set(place, needed);
      }
      setMore(needed > box.clientHeight + 1);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(inner); observer.observe(box);
    return () => observer.disconnect();
  }, [ready, place]);
  return { text, height, more };
}

/** Where the project stands: the name of its document, when it was changed, and the section that says so. */
function Status({ name, place, time, excerpt, problem, request, onOpen, children }: {
  name: string; place: string; time?: string | number | null; excerpt: Excerpt | null | undefined; problem: string | null | undefined; request: string; onOpen: () => void;
  children: (markdown: string) => ReactNode;
}) {
  const { p, show } = usePage(), { choose } = useMain();
  const { text, height, more } = useStatusHeight(place, !!excerpt);
  const note = excerpt && (problem ?? (excerpt.section ? null : p('noStatusSection')));
  return <Block title={p('status')}>
    <div className="pp-status">
      <p className="pp-who"><span title={place}><strong>{name}</strong></span>{time && <span>{time}</span>}{note && <span>{note}</span>}</p>
      <Act onClick={onOpen}>{p('fullText')}</Act>
      <MenuButton label={p('rowMenu', { title: name })} items={[
        { label: p('askUpdate'), icon: 'pencil', onClick: () => show({ kind: 'tell', title: p('askUpdateTitle'), text: request }) },
        { label: p('changeMain'), icon: 'file-text', onClick: () => show({ kind: 'pick-main' }) },
        { label: p('dropMain'), icon: 'close', onClick: () => void choose(null) },
      ]} />
    </div>
    <div className="pp-status-text" data-kind={excerpt?.kind} ref={text} data-more={more} style={{ height: height ?? undefined }}><div>
      {problem && !excerpt ? <p className="pp-note">{problem}</p>
        : !excerpt ? <p className="pp-note" role="status">{p('loading')}</p>
          : !excerpt.text ? <p className="pp-note">{p('statusEmpty')}</p>
            : excerpt.kind === 'text' ? <p>{excerpt.text}</p>
              : <LazyPanel frame={notice => notice}>{children(excerpt.text)}</LazyPanel>}
    </div></div>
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
  const { p, now, show, folderId, folders, pageDocuments, work: { roots, documents } } = usePage(), { choose, canBe } = useMain(), { listed, reading } = useListed(roots);
  const candidates = mainCandidates(documents.map(savedDocument).filter(canBe), listed), project = folders.find(folder => folder.id === folderId)?.name ?? '';
  const pick = async (file: DocumentPlace) => { if (await choose(file)) onDone(); };
  const write = ({ machineId, path }: Root) => {
    const file = { machineId, path: `${path.replace(/\/$/, '')}/${MAIN_NAME}`, name: MAIN_NAME };
    show({ kind: 'tell', title: p('askWriteTitle'), text: p('askWriteText', { project, path: file.path, machine: machineId }), onSent: () => void choose(file) });
  };
  return <div className="pp-scroll">
    <p className="pp-note">{p('mainHint')}</p>
    {pageDocuments.error && <p className="pp-error" role="alert">{pageDocuments.error}</p>}
    {(reading || candidates.length > 0) && <h3>{p('mainExisting')}</h3>}
    {candidates.map(file => <button key={documentKey(file)} type="button" className="pp-child" title={'path' in file ? file.path : file.url}
      onClick={() => void pick('path' in file ? { machineId: file.machineId, path: file.path, name: file.name } : { url: file.url, name: file.name })}>
      <Icon name={'path' in file ? 'file-text' : 'book'} size={16} /><span>{file.title ?? file.name}{file.title && <small> {file.name}</small>}</span>{file.mtime !== undefined && <small>{formatRelativeTime(file.mtime, { now })}</small>}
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

const REFUSED: Record<string, 'tellTooOld' | 'tellGone' | 'tellQueueFull'> = { unsupported_daemon: 'tellTooOld', session_gone: 'tellGone', target_queue_full: 'tellQueueFull' };

/** A message to one session, to be read and changed before it goes. Stays open until the relay has it. */
export function Tell({ text: initial, onSent, onClose }: { text: string; onSent?: (to: Session) => void; onClose: () => void }) {
  const { p, mobile, token } = usePage(), [text, setText] = useState(initial), [sending, setSending] = useState(false), [problem, setProblem] = useState('');
  // The browser repeats a request by itself when the answer was lost: the relay sends the same id only once
  const last = useRef({ what: '', id: '' });
  // An answer that comes after this was left must not close what is open by then
  const open = useRef(false);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  const send = async (session: Session) => {
    setSending(true); setProblem('');
    const what = `${session.machineId}/${session.sessionId} ${text.trim()}`;
    if (last.current.what !== what) last.current = { what, id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}` };
    try {
      const response = await fetch('/api/messages/send', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ id: last.current.id, to: [`${session.machineId}/${session.sessionId}`], text: text.trim() }),
      });
      const answer = await response.json(), refused = answer.messages?.find((m: { status: string }) => ['denied', 'undeliverable', 'rejected'].includes(m.status));
      if (!response.ok) setProblem(describeServerMessage(answer, p('tellFailed')));
      else if (refused || !answer.messages.length) setProblem(p(REFUSED[refused?.reason] ?? 'tellFailed'));
      else { onSent?.(session); if (open.current) onClose(); return; }
    } catch { setProblem(p('tellUnsure')); }
    setSending(false);
  };
  return <SessionPicker onPick={session => void send(session)} disabled={sending || !text.trim()}>
    <textarea autoFocus={!mobile} className="pp-input" rows={7} maxLength={4000} readOnly={sending} aria-label={p('tellText')} value={text} onChange={event => setText(event.target.value)} />
    {problem && <p className="pp-error" role="alert">{problem}</p>}
    <h3>{p(sending ? 'telling' : 'tellWho')}</h3>
  </SessionPicker>;
}

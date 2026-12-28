import { useContext, useEffect, useRef, useState } from 'react';
import { Docs } from '../docs/FolderDocsProvider';
import { TASK_DOCUMENT } from '../docs/task-document';
import { basename } from '../path-utils';
import { TASK_TITLE_MAX } from '../tasks';
import { SessionPicker } from './layers';
import type { MenuItem } from './parts';
import { usePage, type PageValue } from './page-context';
import { documentKey, type SessionDocument, type ProjectWork } from './project-work';
import type { FolderDocument } from '../FolderProjectPanel';
import { directoryDocumentId, sessionDocumentId } from './session-documents';
import { UNFILED, type SessionRef, type TaskDocument } from './waiting';

// Work done from a document (docs/project-page.md): handing it over, saying in its row what it is done from, and saying
// beside the document who is at it.

const NAME_MAX = 200;
const named = (name: string) => name.replace(/\s+/g, ' ').trim().slice(0, NAME_MAX);
export const fileToWorkFrom = (machineId: string, path: string, name = basename(path)): TaskDocument => ({ machineId, path, name: named(name) });

export function savedDocument(row: FolderDocument): TaskDocument {
  return row.kind === 'local' ? fileToWorkFrom(row.machineId, row.path, row.name || undefined) : { url: row.url, name: named(row.name || row.url) };
}
export function shownDocument({ item, from }: SessionDocument): TaskDocument {
  return item.kind === 'html' || item.kind === 'md' ? fileToWorkFrom(from.machineId, item.target, item.title || undefined) : { url: item.target, name: named(item.title || item.target) };
}

/** In the menu of a document; empty on a relay that does not know it. */
export function useWorkFrom() {
  const { p, show } = usePage(), { features } = useContext(Docs)!;
  return (document: TaskDocument): MenuItem[] => features?.includes(TASK_DOCUMENT)
    ? [{ label: p('workFrom'), icon: 'arrow-right', onClick: () => show({ kind: 'work-from', document }) }] : [];
}

/** One field that says what to do, and the sessions: a press on one hands it over. Stays open until the relay has it.
 * Without an answer nobody knows whether it has: a second press could give the same work to two sessions, so it says so first. */
export function WorkFrom({ document, onDone }: { document: TaskDocument; onDone: () => void }) {
  const { p, mobile, folderId, source: { tasks } } = usePage();
  const [text, setText] = useState(() => p('workFromText', { name: document.name })), [state, setState] = useState<'idle' | 'sending' | 'unsure'>('idle');
  const open = useRef(true), sending = state === 'sending';
  // Left before the answer came: it is no longer this layer that would be closed
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);
  const send = (assign: SessionRef) => {
    const wanted = text.trim(), title = wanted.split('\n')[0].slice(0, TASK_TITLE_MAX);
    const sent = tasks.create({ title, ...(title === wanted ? {} : { body: wanted }), doc: document, folderId: folderId === UNFILED ? null : folderId, assign },
      {
        onDone: () => { if (open.current) onDone(); },
        onFail: error => { if (open.current) setState(error.code === 'unconfirmed' ? 'unsure' : 'idle'); },
      });
    if (sent) setState('sending');
  };
  return <SessionPicker onPick={send} disabled={sending || !text.trim()}>
    {/* What it says will often do: on a phone the keyboard would only cover the sessions */}
    <textarea autoFocus={!mobile} className="pp-input" rows={3} maxLength={4000} readOnly={sending} aria-label={p('workWanted')} value={text} onChange={event => setText(event.target.value)} />
    {state === 'unsure' && <p className="pp-error" role="alert">{p('workUnsure')}</p>}
    <h3>{p(sending ? 'giving' : 'workWho')}</h3>
  </SessionPicker>;
}

/** Where the page opens a document; null for a page with an address that is no longer among the documents of the project. */
export function documentIdOf({ documents, sessionDocuments }: ProjectWork, document: TaskDocument): string | null {
  const key = documentKey(document);
  const saved = documents.find(row => documentKey(savedDocument(row)) === key), shown = sessionDocuments.find(row => documentKey(shownDocument(row)) === key);
  return saved ? saved.id : shown ? sessionDocumentId(shown) : 'path' in document ? directoryDocumentId(document.machineId, document.path) : null;
}

/** Under the title of a task: the document it is done from. A press opens it. */
export function Basis({ document }: { document?: TaskDocument | null }) {
  const { p, openDocument, work } = usePage();
  if (!document) return null;
  const id = documentIdOf(work, document), text = p('workBasis', { name: document.name });
  if (id !== null) return <button type="button" className="pp-said" title={'path' in document ? document.path : document.url} onClick={() => openDocument(id)}>{text}</button>;
  // A page that has been taken off this project since
  return <a className="pp-said" href={'url' in document ? document.url : undefined} target="_blank" rel="noopener noreferrer">{text}</a>;
}

/** Beside a document: who is working from it, how much is done. */
export function documentWork({ p, documentTasks, nameOf }: Pick<PageValue, 'p' | 'documentTasks' | 'nameOf'>, document: { machineId: string; path: string } | { url: string }): string {
  const { doing = [], done = 0 } = documentTasks.get(documentKey(document)) ?? {};
  const worker = doing.length === 1 && doing[0].assignee!;
  return [
    doing.length > 0 && (worker ? p('documentWorker', { name: nameOf(worker) }) : p('documentDoing', { count: doing.length })),
    done > 0 && p('documentDone', { count: done }),
  ].filter(Boolean).join(' · ');
}

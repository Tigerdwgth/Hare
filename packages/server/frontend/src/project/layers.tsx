import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { flattenFolderPaths } from '../folder-tree';
import { formatRelativeTime } from '../i18n';
import { Icon } from '../icons';
import { lazyPanel } from '../lazy-chunk';
import { shortMachineId } from '../machine-name';
import { LazyPanel } from '../LazyPanel';
import { effectiveSessionPhase } from '../pixel-office/sessionPhase';
import { assignableSessions } from '../tasks';
import { AllDocuments, DirectoryPicker } from './directories';
import { WorkFrom } from './document-work';
import { PickMain, Tell } from './ProjectOverview';
import { basename } from '../path-utils';
import { Act, LayerBox, Light, PageLayer } from './parts';
import { usePage, type Layer } from './page-context';
import { arrival, exchangeOf, type Message } from './project-work';
import { UNFILED, keyOf, type Session, type SessionRef, type Task } from './waiting';

// What opens over the page: messages of a row, details of a task, choosing a session or a project, sending work back.

const TaskDrawer = lazyPanel(() => import('../TaskDrawer'));
const MobileTasks = lazyPanel(() => import('../mobile/MobileTasks'));
const LONG = 400;
const ARRIVAL = { pending: 'notYetArrived', failed: 'notArrived', unknown: 'maybeArrived' } as const;

function Bubble({ message }: { message: Message }) {
  const { p, nameOf, now } = usePage(), [full, setFull] = useState(false);
  const long = message.text.length > LONG, state = arrival(message.status);
  return <article className="pp-bubble" data-mine={!message.from}>
    <p className="pp-who">
      <span><strong>{message.from ? nameOf(message.from) : p('you')}</strong><Icon name="arrow-right" size={12} /> {nameOf(message.to)}</span>
      <span>{formatRelativeTime(message.createdAt, { now })}</span>
      {state !== 'said' && <span data-arrival={state}>{p(ARRIVAL[state])}</span>}
    </p>
    <div>{long && !full ? `${message.text.slice(0, LONG)}…` : message.text}</div>
    {long && !full && <Act onClick={() => setFull(true)}>{p('fullText')}</Act>}
  </article>;
}

function Exchange({ session, task }: { session?: SessionRef; task?: Task }) {
  const { p, messages, source: { messaging: { markSeen }, openSession }, folderId, liveOf, visible } = usePage();
  const list = exchangeOf(messages, session, task), end = useRef<HTMLDivElement>(null), live = liveOf(session);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the list is new on every render; its length is what changes
  useEffect(() => { if (visible) markSeen(list); }, [list.length, visible, markSeen]);
  useLayoutEffect(() => { const box = end.current!.parentElement!; box.scrollTop = box.scrollHeight; }, [list.length]);
  return <>
    <div className="pp-scroll">
      <p className="pp-note">{list.length ? p('exchangeNote') : p('exchangeEmpty')}{task && ` ${p('exchangeTask')}`}</p>
      {list.map(message => <Bubble key={message.id} message={message} />)}
      <div ref={end} />
    </div>
    {live && <footer className="pp-acts"><Act main onClick={() => openSession(live, folderId)}>{p('goTerminal')}</Act></footer>}
  </>;
}

/** Sessions that can take work, the ones of this project first. */
export function SessionPicker({ onPick, disabled, children }: { onPick: (ref: SessionRef) => void; disabled?: boolean; children?: ReactNode }) {
  const { p, sessions, source: { username }, folderId, nameOf, whoOf } = usePage(), [query, setQuery] = useState('');
  const here = (s: Session) => folderId !== UNFILED && s.folderId === folderId;
  const able = (assignableSessions(sessions) as Session[]).filter(s => !s.owner || s.owner === username);
  const wanted = query.trim().toLowerCase();
  const shown = able.filter(s => whoOf(s).toLowerCase().includes(wanted)).sort((a, b) => Number(here(b)) - Number(here(a)) || (b.statusAt ?? 0) - (a.statusAt ?? 0));
  return <div className="pp-scroll">
    {children}
    {able.length > SEARCH_FROM && <input className="pp-input" type="search" aria-label={p('findSession')} placeholder={p('findSession')} value={query} onChange={e => setQuery(e.target.value)} />}
    {!able.length && <p className="pp-note">{p('noSession')}</p>}
    {shown.map(s => <button key={keyOf(s)} type="button" className="pp-child" title={`${s.machineId}/${s.sessionId}`} disabled={disabled} onClick={() => onPick({ machineId: s.machineId, sessionId: s.sessionId })}>
      <Light phase={effectiveSessionPhase(s)} /><span>{nameOf(s)}</span>
      <small>{whoOf(s).split(' / ')[0]}{here(s) && ` · ${p('inThisProject')}`}</small>
    </button>)}
  </div>;
}
const SEARCH_FROM = 8;

function FolderPicker({ onPick }: { onPick: (folderId: string | null) => void }) {
  const { p, folders, folderId } = usePage();
  return <div className="pp-scroll">
    {flattenFolderPaths(folders).filter(f => f.id !== folderId).map(f => <button key={f.id} type="button" className="pp-child" onClick={() => onPick(f.id)}>
      <Icon name="folder" size={16} /><span>{f.label}</span>
    </button>)}
    {folderId !== UNFILED && <button type="button" className="pp-child" onClick={() => onPick(null)}><Icon name="folder-out" size={16} /><span>{p('noProject')}</span></button>}
  </div>;
}

/** Stays open until the relay has taken the comment, so that nothing typed is lost. */
function SendBack({ taskId, onDone }: { taskId: string; onDone: () => void }) {
  const { p, source: { tasks }, isGone, liveOf, nameOf } = usePage();
  const [note, setNote] = useState(''), [picking, setPicking] = useState(false), [sending, setSending] = useState(false);
  const task = tasks.list.find(other => other.id === taskId);
  if (!task) return <p className="pp-note pp-scroll">{p('taskGone')}</p>;
  const worker = task.assignee, gone = !worker || isGone(worker), name = worker ? nameOf(worker) : task.assigneeTitle ?? p('goneSession');
  const send = (target?: SessionRef) => {
    setPicking(false);
    setSending(!!tasks.review(task, 'changes', note.trim(), {
      onDone: returned => { if (target) tasks.assign(returned, target, note.trim()); onDone(); }, onFail: () => setSending(false),
    }));
  };
  if (picking) return <SessionPicker onPick={send} />;
  const hint = gone ? p('sendBackGone', { name }) : liveOf(worker) ? p('sendBackHint', { name }) : p('sendBackAway', { name, machine: shortMachineId(worker.machineId) });
  return <form className="pp-scroll" onSubmit={event => { event.preventDefault(); if (gone) setPicking(true); else send(); }}>
    <p className="pp-note">{hint}</p>
    <textarea autoFocus className="pp-input" rows={5} required maxLength={4000} readOnly={sending} aria-label={p('sendBackPlaceholder')} placeholder={p('sendBackPlaceholder')} value={note} onChange={event => setNote(event.target.value)} />
    <div className="pp-acts"><button type="submit" className="pp-act" data-main disabled={sending || !note.trim()}>{p(gone ? 'sendBackPick' : 'sendBackConfirm')}</button></div>
  </form>;
}

function Detail({ taskId, onClose }: { taskId: string; onClose: () => void }) {
  const { source: { tasks, username, openSession }, sessions, folderId, now, mobile } = usePage();
  const task = tasks.list.find(other => other.id === taskId);
  if (!task) return null;
  const props = { tasks, username, activeSessions: sessions, onClose, onOpenSession: (ref: SessionRef) => openSession(ref, folderId) };
  return <LazyPanel frame={notice => <PageLayer title={task.title} onClose={onClose}>{notice}</PageLayer>}>
    {mobile ? <MobileTasks {...props} taskId={taskId} rebalance={null} />
      : <LayerBox><TaskDrawer {...props} key={taskId} task={task} now={now} /></LayerBox>}
  </LazyPanel>;
}

export function PageLayers({ layer, onClose }: { layer: Layer | null; onClose: () => void }) {
  const { p } = usePage();
  if (!layer) return null;
  switch (layer.kind) {
    case 'exchange': return <PageLayer title={p('exchangeTitle', { name: layer.title })} onClose={onClose}><Exchange session={layer.session} task={layer.task} /></PageLayer>;
    case 'detail': return <Detail taskId={layer.taskId} onClose={onClose} />;
    case 'pick-session': return <PageLayer title={layer.title} onClose={onClose}><SessionPicker onPick={ref => { onClose(); layer.onPick(ref); }} /></PageLayer>;
    case 'work-from': return <PageLayer title={p('workFromTitle', { name: layer.document.name })} onClose={onClose}><WorkFrom document={layer.document} onDone={layer.onDone ?? onClose} /></PageLayer>;
    case 'pick-directory': return <PageLayer title={p('pickDirectory')} onClose={onClose}><DirectoryPicker onDone={onClose} /></PageLayer>;
    case 'documents': return <PageLayer title={basename(layer.root.path)} onClose={onClose}><AllDocuments root={layer.root} onPick={layer.onPick} /></PageLayer>;
    case 'pick-main': return <PageLayer title={p('pickMainTitle')} onClose={onClose}><PickMain onDone={onClose} /></PageLayer>;
    case 'tell': return <PageLayer title={layer.title} onClose={onClose}><Tell text={layer.text} onSent={() => { layer.onSent?.(); onClose(); }} /></PageLayer>;
    case 'pick-folder': return <PageLayer title={layer.title} onClose={onClose}><FolderPicker onPick={id => { onClose(); layer.onPick(id); }} /></PageLayer>;
    case 'send-back': return <PageLayer title={p('sendBackTitle', { title: layer.title })} onClose={onClose}><SendBack taskId={layer.taskId} onDone={onClose} /></PageLayer>;
  }
}

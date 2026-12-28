import type { FolderDocument, Todo } from '../FolderProjectPanel';
import type { ShowItem } from '../docs/useSessionShow';
import { isDescendant } from '../folder-tree';
import { effectiveSessionPhase } from '../pixel-office/sessionPhase';
import { FAILED_STATUSES, PENDING_STATUSES, involves, isAwaitingReply } from '../session-messages';
import {
  DAY, goneFrom, heldTasks, isOldReview, keyOf, waitingCounts, waitingRows, waitsForUser,
  type IsGone, type Session, type SessionRef, type Task, type TaskDocument, type WaitingRow,
} from './waiting';

// Everything one project page shows, merged from what the relay has already sent: sessions, tasks, live messages,
// the folder's own todos and documents, and the documents opened in its sessions. No network, no clock of its own.
// Over all projects and 未归类 together, each session is on one page once, and so is each task of the user.

export interface Message {
  id: string; from: SessionRef | null; to: SessionRef; text: string; createdAt: number; status: string;
  expectReply?: boolean; replyId?: string | null; taskId?: string; taskKind?: string; fromUser?: string;
}
export interface Folder { id: string; name: string; parentId: string | null; panel?: { todos: Todo[]; documents: FolderDocument[] } }
/** What the relay keeps for the page (page-documents.ts). `docs`: opened in sessions of the project that have ended. */
export interface KeptPage { roots: Root[]; docs: KeptDocument[]; hidden: string[]; suggested?: Pick<Root, 'machineId' | 'path'>[]; main?: TaskDocument | null }
/** auto: nobody added it, sessions of the project work there. */
export interface Root { id: string; machineId: string; path: string; auto?: true }
export interface KeptDocument extends SessionRef { kind: ShowItem['kind']; target: string; title: string; at: number }
export interface ProjectData {
  kept?: KeptPage | null;
  folders: Folder[]; sessions: Session[]; tasks: Task[]; messages: Message[]; username: string; now: number;
  shows: Record<string, { entries: ShowItem[] } | undefined>;
  /** Machines that are connected, and those of them that have reported their sessions since. */
  online: ReadonlySet<string>; reported: ReadonlySet<string>;
}

/** What the person or session of a row is doing, most interesting first. */
export const STATES = ['asking', 'working', 'waiting', 'gone', 'nobody', 'offline', 'reviewing', 'taken', 'blocked', 'queued', 'split', 'stopped', 'idle'] as const;
export type State = typeof STATES[number];
/** The newest message the relay still holds, or the last report on the task. */
export type Last = { message: Message } | { said: string };
export interface WorkRow {
  key: string; state: State; session?: Session; task?: Task; at: number;
  /** Days without any sign of life; 0 while it is fresh or working. */
  quietDays: number;
  last?: Last;
  /** The session a `waiting` row waits for. */
  waitingFor?: SessionRef;
}
export type TodoRow = { todo: Todo; task?: undefined } | { task: Task; todo?: undefined };
export interface SessionDocument { item: ShowItem; from: SessionRef }
export interface ChildFolder { id: string; name: string; waiting: number; sessions: number }

const QUIET = 3 * DAY;
const RELEASED = new Set(['task_session_stopped', 'task_auto_released']);

/** The worker went away and the relay took the task back: nobody has it, and the user should decide. */
export const wasReleased = (task: Task) => task.status === 'todo' && !task.assignee && RELEASED.has(task.lastEvent.code ?? '');

/** When something last happened in a session, as the list shows it. statusAt also moves when a relay first hears of a session. */
const activity = (s: Session) => s.mtime ? new Date(s.mtime).getTime() : s.statusAt ?? 0;

function sessionState(session: Session, messages: Message[]): { state: State; waitingFor?: SessionRef } {
  const phase = effectiveSessionPhase(session);
  if (phase === 'permission' || phase === 'question') return { state: 'asking' };
  if (phase === 'working') return { state: 'working' };
  const asked = messages.findLast(m => m.from && keyOf(m.from) === keyOf(session) && isAwaitingReply(m));
  return asked ? { state: 'waiting', waitingFor: asked.to } : { state: 'idle' };
}

/** What is known of a task without looking at what its session does right now. */
function taskState(task: Task, live: boolean, data: ProjectData, open: ReadonlySet<string>): State {
  if (wasReleased(task)) return 'gone';
  if (task.status === 'in_review') return 'reviewing';
  if (!task.assignee) return task.progress.total ? 'split' : 'nobody';
  if (!live) {
    if (!data.online.has(task.assignee.machineId)) return 'offline';
    // Right after the machine connects its list is still empty; that does not mean the session is gone.
    return data.reported.has(task.assignee.machineId) ? 'gone' : 'stopped';
  }
  if (task.status === 'in_progress') return 'taken';
  return task.blockedBy.some(id => open.has(id)) ? 'blocked' : 'queued';
}

/** Whether a message has arrived; one that has not must not read as said. */
export const arrival = (status: string) => PENDING_STATUSES.has(status) ? 'pending' : status === 'unknown' ? 'unknown' : FAILED_STATUSES.has(status) ? 'failed' : 'said';

/** The words a task was handed in with, else its last report, else its result. */
export function reportOf({ lastEvent: { kind, code, text }, latestReport, result }: Task): string | undefined {
  return (kind === 'review_requested' && !code && text) || latestReport || result || undefined;
}

function lastSaid(messages: Message[], session: SessionRef | undefined, task?: Task): Last | undefined {
  const message = exchangeOf(messages, session, task).at(-1), report = task && reportOf(task);
  // Whoever is to approve needs what was handed in; otherwise the newer of the two
  const reported = task?.status === 'in_review' || (task?.lastEvent.kind === 'report' && task.lastEvent.at > (message?.createdAt ?? 0));
  if (report && (reported || !message)) return { said: report };
  return message && { message };
}

/** Messages from and to a row that the relay still holds, oldest first. Handing a task over is not a conversation. */
export function exchangeOf(messages: Message[], session?: SessionRef, task?: Task): Message[] {
  return messages.filter(m => !m.taskKind && ((task && m.taskId === task.id) || (session && involves(m, session.machineId, session.sessionId))));
}

function sessionDocuments(sessions: Session[], shows: ProjectData['shows'], own: FolderDocument[], kept: KeptPage | null | undefined): SessionDocument[] {
  // The relay marks hidden ones with the same key (project-pages.mts)
  const target = (machineId: string, item: { kind: ShowItem['kind']; target: string }) => item.kind === 'html' || item.kind === 'md' ? `${machineId}\n${item.target}` : item.target;
  const known = new Set([...own.map(d => d.kind === 'local' ? `${d.machineId}\n${d.path}` : d.url), ...kept?.hidden ?? []]);
  const found = new Map<string, SessionDocument>();
  for (const { machineId, sessionId } of sessions) {
    for (const item of shows[keyOf({ machineId, sessionId })]?.entries ?? []) {
      const key = target(machineId, item), other = found.get(key);
      if (!known.has(key) && (!other || other.item.at < item.at)) found.set(key, { item, from: { machineId, sessionId } });
    }
  }
  for (const { machineId, sessionId, ...item } of kept?.docs ?? []) {
    const key = target(machineId, item);
    if (!known.has(key) && !found.has(key)) found.set(key, { item: { ...item, pinned: false }, from: { machineId, sessionId } });
  }
  return [...found.values()].sort((a, b) => b.item.at - a.item.at);
}

/** A file is one per machine, a page is the same everywhere. */
export const documentKey = (doc: { machineId: string; path: string } | { url: string }) => 'url' in doc ? doc.url : `${doc.machineId}\n${doc.path}`;

/** What a session is doing from each document, and how much has been done. What nobody has, or waits for an OK, is neither. */
export function workFromDocuments(tasks: Task[], isGone: IsGone): Map<string, { doing: Task[]; done: number }> {
  const work = new Map<string, { doing: Task[]; done: number }>();
  for (const task of tasks) {
    const doing = (task.status === 'todo' || task.status === 'in_progress') && task.assignee && !isGone(task.assignee);
    if (!task.doc || task.folderId === undefined || !(doing || task.status === 'done')) continue;
    const key = documentKey(task.doc), found = work.get(key) ?? { doing: [], done: 0 };
    if (doing) found.doing.push(task); else found.done++;
    work.set(key, found);
  }
  return work;
}

/** Names of sessions that are gone, as their tasks remember them. */
export function rememberedNames(tasks: Task[]): Map<string, string> {
  const names = new Map<string, string>();
  const add = (ref: SessionRef | null | undefined, title: string | null | undefined) => { if (ref && title) names.set(keyOf(ref), title); };
  for (const task of tasks) {
    add(task.createdBy.ref, task.creatorTitle);
    add(task.handedBy?.ref, task.handedBy?.title);
    add(task.assignee, task.assigneeTitle);
  }
  return names;
}

export function projectWork(folderId: string | null, data: ProjectData) {
  const { folders, sessions, tasks, messages, username, now } = data;
  const known = new Set(folders.map(f => f.id));
  const place = (id: string | null | undefined) => known.has(id!) ? id! : null;
  const folder = folders.find(f => f.id === folderId);
  const isGone = goneFrom(sessions, data.reported);
  const held = heldTasks(tasks, now, isGone);
  const allWaiting = waitingRows(sessions, tasks, username, now, isGone, held);
  const counts = waitingCounts(allWaiting, folders);
  const here = (id: string | null | undefined) => place(id) === folderId;
  const placeOf = (s: Session) => place((held.get(keyOf(s)) ?? s).folderId);

  const waiting = allWaiting.filter(row => here(row.folderId)).map((row): WaitingRow & { last?: Last } => ({ ...row, last: lastSaid(messages, row.session, row.task) }));
  const mine = tasks.filter(task => task.folderId !== undefined && here(task.folderId));
  const oldReviews = mine.filter(task => isOldReview(task, now, isGone)).sort((a, b) => a.statusSince - b.statusSince);
  const live = new Map(sessions.map(s => [keyOf(s), s]));
  const open = new Set(tasks.filter(t => t.status !== 'done').map(t => t.id));

  const shownSessions = new Set(allWaiting.flatMap(row => row.session ? [keyOf(row.session)] : []));
  const shownTasks = new Set(allWaiting.flatMap(row => row.task ? [row.task.id] : []));
  const rows: WorkRow[] = [];
  for (const task of mine) {
    const working = task.status === 'in_progress' || (task.status === 'todo' && (task.assignee || wasReleased(task) || task.progress.total > 0))
      || (task.status === 'in_review' && !waitsForUser(task, isGone));
    if (!working || shownTasks.has(task.id)) continue;
    const worker = task.assignee ? live.get(keyOf(task.assignee)) : undefined;
    // What the session does right now is work on one task: the one in progress that it holds. The others only have their own state.
    const session = worker && task.status === 'in_progress' && held.get(keyOf(worker)) === task && !shownSessions.has(keyOf(worker)) ? worker : undefined;
    const doing = session && sessionState(session, messages);
    const state = !doing ? { state: taskState(task, !!worker, data, open) } : doing.state === 'idle' ? { state: 'stopped' as const } : doing;
    const at = Math.max(task.lastEvent.at, session ? activity(session) : 0);
    rows.push({
      key: task.id, task, ...(session && { session }), ...state, at,
      quietDays: state.state === 'working' || now - at < QUIET ? 0 : Math.floor((now - at) / DAY),
      last: lastSaid(messages, session, task),
    });
  }

  const quiet: WorkRow[] = [];
  for (const session of sessions) {
    const key = keyOf(session), task = held.get(key);
    if (shownSessions.has(key) || placeOf(session) !== folderId) continue;
    const state = sessionState(session, messages);
    // Its task has a row. That row speaks for the session while the task is in progress; beside a task that is
    // handed in or not begun, whatever else the session does gets a row of its own.
    if (task && (task.status === 'in_progress' || state.state === 'idle')) continue;
    const at = activity(session);
    const row: WorkRow = { key, session, ...state, at, quietDays: 0, last: lastSaid(messages, session) };
    (state.state === 'idle' && now - at >= QUIET ? quiet : rows).push(row);
  }
  const newest = (a: { at: number }, b: { at: number }) => b.at - a.at;
  rows.sort((a, b) => STATES.indexOf(a.state) - STATES.indexOf(b.state) || newest(a, b));

  const todos: TodoRow[] = [
    ...(folder?.panel?.todos ?? []).filter(todo => todo.completedAt === null).map(todo => ({ todo })),
    ...mine.filter(t => t.status === 'todo' && !t.assignee && !wasReleased(t) && !t.progress.total).map(task => ({ task })),
  ];
  const doneTasks = mine.filter(t => t.status === 'done' || t.status === 'canceled');
  const documents = folder?.panel?.documents ?? [];
  return {
    waiting, oldReviews, work: rows, todos, quiet: quiet.sort(newest),
    done: { tasks: doneTasks.sort((a, b) => (b.doneAt ?? 0) - (a.doneAt ?? 0)), todos: (folder?.panel?.todos ?? []).filter(todo => todo.completedAt !== null) },
    documents, sessionDocuments: sessionDocuments(sessions.filter(s => placeOf(s) === folderId), data.shows, documents, data.kept), roots: data.kept?.roots ?? [], suggested: data.kept?.suggested ?? [],
    children: folders.filter(f => folderId !== null && f.parentId === folderId).map((f): ChildFolder => {
      const inside = [f.id, ...folders.filter(other => isDescendant(folders, other.id, f.id)).map(other => other.id)];
      return {
        id: f.id, name: f.name, sessions: sessions.filter(s => inside.includes(placeOf(s)!)).length,
        waiting: inside.reduce((sum, id) => sum + (counts.get(id) ?? 0), 0),
      };
    }),
  };
}
export type ProjectWork = ReturnType<typeof projectWork>;

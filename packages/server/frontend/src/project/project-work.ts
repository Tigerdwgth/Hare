import type { FolderDocument, Todo } from '../FolderProjectPanel';
import type { ShowItem } from '../docs/useSessionShow';
import { isDescendant } from '../folder-tree';
import { effectiveSessionPhase } from '../pixel-office/sessionPhase';
import { DAY, keyOf, waitingCounts, waitingSessions, type DocumentPlace, type Session, type SessionRef } from './waiting';

// Everything one project page shows, merged from what the relay has already sent: sessions, the folder's own todos and
// documents, and the documents opened in its sessions. No network, no clock of its own.
// Over all projects and 未归类 together, each session is on one page once.

export interface Folder { id: string; name: string; parentId: string | null; panel?: { todos: Todo[]; documents: FolderDocument[] } }
/** What the relay keeps for the page (page-documents.ts). `docs`: opened in sessions of the project that have ended. */
export interface KeptPage { roots: Root[]; docs: KeptDocument[]; hidden: string[]; suggested?: Pick<Root, 'machineId' | 'path'>[]; main?: DocumentPlace | null }
/** auto: nobody added it, sessions of the project work there. */
export interface Root { id: string; machineId: string; path: string; auto?: true }
export interface KeptDocument extends SessionRef { kind: ShowItem['kind']; target: string; title: string; at: number }
export interface ProjectData {
  kept?: KeptPage | null;
  folders: Folder[]; sessions: Session[]; username: string; now: number;
  shows: Record<string, { entries: ShowItem[] } | undefined>;
}

/** What the session of a row is doing, most interesting first. */
export const STATES = ['asking', 'working', 'idle'] as const;
export type State = typeof STATES[number];
export interface WorkRow { session: Session; state: State; at: number }
export interface SessionDocument { item: ShowItem; from: SessionRef }
export interface ChildFolder { id: string; name: string; waiting: number; sessions: number }

const QUIET = 3 * DAY;

/** When something last happened in a session, as the list shows it. statusAt also moves when a relay first hears of a session. */
const activity = (s: Session) => s.mtime ? new Date(s.mtime).getTime() : s.statusAt ?? 0;

function sessionState(session: Session): State {
  const phase = effectiveSessionPhase(session);
  return phase === 'permission' || phase === 'question' ? 'asking' : phase === 'working' ? 'working' : 'idle';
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

export function projectWork(folderId: string | null, data: ProjectData) {
  const { folders, sessions, username, now } = data;
  const known = new Set(folders.map(f => f.id));
  const placeOf = ({ folderId: id }: Session) => known.has(id!) ? id! : null;
  const folder = folders.find(f => f.id === folderId);
  const allWaiting = waitingSessions(sessions, username), counts = waitingCounts(allWaiting, folders);
  const here = sessions.filter(s => placeOf(s) === folderId), waiting = allWaiting.filter(s => placeOf(s) === folderId);

  const shown = new Set(waiting), rows: WorkRow[] = [], quiet: WorkRow[] = [];
  for (const session of here) {
    if (shown.has(session)) continue;
    const row = { session, state: sessionState(session), at: activity(session) };
    (row.state === 'idle' && now - row.at >= QUIET ? quiet : rows).push(row);
  }
  const newest = (a: WorkRow, b: WorkRow) => b.at - a.at;
  rows.sort((a, b) => STATES.indexOf(a.state) - STATES.indexOf(b.state) || newest(a, b));

  const todos = folder?.panel?.todos ?? [], documents = folder?.panel?.documents ?? [];
  return {
    waiting, work: rows, quiet: quiet.sort(newest),
    todos: todos.filter(todo => todo.completedAt === null), done: todos.filter(todo => todo.completedAt !== null),
    documents, sessionDocuments: sessionDocuments(here, data.shows, documents, data.kept), roots: data.kept?.roots ?? [], suggested: data.kept?.suggested ?? [],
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

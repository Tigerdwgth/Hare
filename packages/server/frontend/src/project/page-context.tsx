import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { Docs } from '../docs/FolderDocsProvider';
import { useShow } from '../docs/useSessionShow';
import { shortMachineId } from '../machine-name';
import { distinctSessionTitles, isAutoSessionId, stripSessionPrefix } from '../session-list-utils';
import { usePageDocuments, type PageDocuments } from './page-documents';
import { projectWork, rememberedNames, workFromDocuments, type Folder, type Message, type ProjectWork, type Root } from './project-work';
import { usePageText, type PageText } from './text';
import { UNFILED, goneFrom, keyOf, type Session, type SessionRef, type Task, type TaskDocument } from './waiting';

export interface TaskCallbacks { kind?: string; onDone?: (task: Task) => void; onFail?: (error: { code?: string }) => void }
/** The part of useTasks the page uses. */
export interface TasksApi {
  list: Task[];
  create: (fields: object, callbacks?: TaskCallbacks) => string | null;
  update: (task: Task, patch: object, callbacks?: TaskCallbacks) => string | null;
  assign: (task: Task, target: SessionRef, note?: string, callbacks?: TaskCallbacks) => string | null;
  review: (task: Task, verdict: 'approve' | 'changes', note?: string, callbacks?: TaskCallbacks) => string | null;
  getTask: (id: string) => boolean;
  /** Read by the details of a task, which open over the page. */
  suggestions: object; sessionLabel: (ref: SessionRef) => string;
}
export interface Question { id: string; from: SessionRef; question: string; options: string[]; createdAt: number }
export interface MessagingApi {
  messages: Message[]; questions: Question[]; answering: Map<string, { pending?: boolean; error?: string }>;
  answerQuestion: (question: Question, answer: { choice?: number; text?: string }) => void;
  markSeen: (messages: Message[]) => void;
}
/** What the desktop and the phone shell hand to the page; sessions, folders and machines come from the Docs context. */
export interface PageSource {
  username: string; tasks: TasksApi; messaging: MessagingApi; reported: ReadonlySet<string>;
  openSession: (ref: SessionRef, folderId: string) => void; openFolder: (folderId: string) => void;
}

/** A full-size layer over the page: one at a time. */
export type Layer =
  | { kind: 'exchange'; title: string; session?: SessionRef; task?: Task }
  | { kind: 'detail'; taskId: string }
  | { kind: 'pick-session'; title: string; onPick: (ref: SessionRef) => void }
  | { kind: 'work-from'; document: TaskDocument; onDone?: () => void }
  | { kind: 'pick-directory' }
  | { kind: 'documents'; root: Root; /** Choose one instead of opening it */ onPick?: (path: string) => void }
  | { kind: 'pick-main' }
  | { kind: 'tell'; title: string; text: string; onSent?: () => void }
  | { kind: 'pick-folder'; title: string; onPick: (folderId: string | null) => void }
  | { kind: 'send-back'; taskId: string; title: string };

export interface PageValue {
  p: PageText; mobile: boolean; visible: boolean; now: number; folderId: string; source: PageSource; token: string;
  pageDocuments: PageDocuments; openDocument: (id: string) => void;
  /** By documentKey: the tasks that are done from a document. */
  documentTasks: ReturnType<typeof workFromDocuments>;
  work: ProjectWork; sessions: Session[]; folders: Folder[]; messages: Message[];
  /** Title of a session, also of one that is gone. */
  nameOf: (ref: SessionRef) => string;
  /** The same with its machine in front: `mini / 分镜`. */
  whoOf: (ref: SessionRef) => string;
  liveOf: (ref: SessionRef | null | undefined) => Session | undefined;
  /** Its machine has reported its sessions and this one is not among them. */
  isGone: (ref: SessionRef | null | undefined) => boolean;
  show: (layer: Layer | null) => void;
  /** Ask, then close these tasks; `closing` are the ones still on their way. */
  close: (tasks: Task[]) => void; closing: string[];
}
export const Page = createContext<PageValue | null>(null);
export const usePage = () => useContext(Page)!;

const NONE: Folder[] = [];

function useNow(running: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!running) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [running]);
  return now;
}

export function usePageValue(folderId: string, source: PageSource, token: string, mobile: boolean, visible: boolean): Omit<PageValue, 'show' | 'close' | 'closing' | 'openDocument'> {
  const p = usePageText(), now = useNow(visible), docs = useContext(Docs)!, shows = useShow()?.states;
  const sessions = docs.sessions as Session[], folders = (docs.folders ?? NONE) as Folder[], { machines } = docs;
  const { username, tasks: { list }, messaging: { messages }, reported } = source;
  const pageDocuments = usePageDocuments(folderId, token, visible), { kept } = pageDocuments;
  const online = useMemo(() => new Set(machines.map(m => m.machineId)), [machines]);
  const work = useMemo(() => projectWork(folderId === UNFILED ? null : folderId, {
    folders, sessions, tasks: list, messages, username, now, shows: shows ?? {}, online, reported, kept,
  }), [kept, folderId, folders, sessions, list, messages, username, now, shows, online, reported]);
  const documentTasks = useMemo(() => workFromDocuments(list, goneFrom(sessions, reported)), [list, sessions, reported]);
  const names = useMemo(() => {
    const live = new Map(sessions.map(s => [keyOf(s), s])), gone = goneFrom(sessions, reported);
    const titles = distinctSessionTitles(sessions), full = distinctSessionTitles(sessions, true), old = rememberedNames(list);
    const nameOf = (ref: SessionRef) => titles.get(keyOf(ref)) ?? old.get(keyOf(ref))
      ?? (isAutoSessionId(ref.sessionId) ? p('goneSession') : stripSessionPrefix(ref.sessionId));
    return {
      nameOf, liveOf: (ref: SessionRef | null | undefined) => ref ? live.get(keyOf(ref)) : undefined,
      whoOf: (ref: SessionRef) => full.get(keyOf(ref))?.replace('/', ' / ') ?? `${shortMachineId(ref.machineId)} / ${nameOf(ref)}`,
      isGone: (ref: SessionRef | null | undefined) => !!ref && gone(ref),
    };
  }, [sessions, list, reported, p]);
  return { pageDocuments, p, token, mobile, visible, now, folderId, source, work, documentTasks, sessions, folders, messages, ...names };
}

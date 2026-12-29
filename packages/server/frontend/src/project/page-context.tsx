import { createContext, useContext, useEffect, useMemo, useState } from 'react';
import { Docs } from '../docs/FolderDocsProvider';
import { useShow } from '../docs/useSessionShow';
import { shortMachineId } from '../machine-name';
import { distinctSessionTitles, isAutoSessionId, stripSessionPrefix } from '../session-list-utils';
import { usePageDocuments, type PageDocuments } from './page-documents';
import { projectWork, type Folder, type ProjectWork, type Root } from './project-work';
import { usePageText, type PageText } from './text';
import { UNFILED, goneFrom, keyOf, type Session, type SessionRef } from './waiting';

/** What the desktop and the phone shell hand to the page; sessions, folders and machines come from the Docs context. */
export interface PageSource {
  username: string; reported: ReadonlySet<string>;
  openSession: (ref: SessionRef, folderId: string) => void; openFolder: (folderId: string) => void;
}

/** A full-size layer over the page: one at a time. */
export type Layer =
  | { kind: 'pick-directory' }
  | { kind: 'documents'; root: Root; /** Choose one instead of opening it */ onPick?: (path: string) => void }
  | { kind: 'pick-main' }
  | { kind: 'tell'; title: string; text: string; onSent?: (to: Session) => void };

export interface PageValue {
  p: PageText; mobile: boolean; visible: boolean; now: number; folderId: string; source: PageSource; token: string;
  pageDocuments: PageDocuments; openDocument: (id: string) => void;
  work: ProjectWork; sessions: Session[]; folders: Folder[];
  /** Title of a session, also of one that is gone. */
  nameOf: (ref: SessionRef) => string;
  /** The same with its machine in front: `mini / 分镜`. */
  whoOf: (ref: SessionRef) => string;
  /** Its machine has reported its sessions and this one is not among them. */
  isGone: (ref: SessionRef) => boolean;
  show: (layer: Layer | null) => void;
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

export function usePageValue(folderId: string, source: PageSource, token: string, mobile: boolean, visible: boolean): Omit<PageValue, 'show' | 'openDocument'> {
  const p = usePageText(), now = useNow(visible), docs = useContext(Docs)!, shows = useShow()?.states;
  const sessions = docs.sessions as Session[], folders = (docs.folders ?? NONE) as Folder[];
  const { username, reported } = source;
  const pageDocuments = usePageDocuments(folderId, token, visible), { kept } = pageDocuments;
  const work = useMemo(() => projectWork(folderId === UNFILED ? null : folderId, {
    folders, sessions, username, now, shows: shows ?? {}, kept,
  }), [kept, folderId, folders, sessions, username, now, shows]);
  const names = useMemo(() => {
    const titles = distinctSessionTitles(sessions), full = distinctSessionTitles(sessions, true);
    const nameOf = (ref: SessionRef) => titles.get(keyOf(ref)) 
      ?? (isAutoSessionId(ref.sessionId) ? p('goneSession') : stripSessionPrefix(ref.sessionId));
    return {
      nameOf, isGone: goneFrom(sessions, reported),
      whoOf: (ref: SessionRef) => full.get(keyOf(ref))?.replace('/', ' / ') ?? `${shortMachineId(ref.machineId)} / ${nameOf(ref)}`,
    };
  }, [sessions, reported, p]);
  return { pageDocuments, p, token, mobile, visible, now, folderId, source, work, sessions, folders, ...names };
}

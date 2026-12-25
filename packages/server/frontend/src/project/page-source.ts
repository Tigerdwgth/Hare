import { useMemo } from 'react';
import type { ProjectFolder } from '../useProjectFolders';
import { useCommittedCallback } from '../useCommittedCallback';
import type { PageSource } from './page-context';
import { PROJECT_PAGE, goneFrom, waitingCounts, waitingRows, type Session } from './waiting';

/** What both shells hand to the project page, and the number on each folder row. Nothing without project-page/1: the old panel stays. */
export function useProjectPage(
  features: string[] | null, { username, tasks, messaging, reported, openSession, openFolder }: Pick<PageSource, 'username' | 'tasks' | 'messaging' | 'reported' | 'openSession'> & Partial<PageSource>,
  sessions: Session[], folders: ProjectFolder[] | null,
) {
  const known = features?.includes(PROJECT_PAGE);
  const toSession = useCommittedCallback(openSession), toFolder = useCommittedCallback(openFolder!);   // the phone's list adds its own
  const { list, suggestions, sessionLabel } = tasks, { messages, questions, answering, markSeen } = messaging;
  const page = useMemo<PageSource | undefined>(() => known ? { username, tasks, messaging, reported, openSession: toSession, openFolder: toFolder } : undefined,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- tasks and messaging are new objects on every render; these are the parts that change
    [known, username, list, suggestions, sessionLabel, messages, questions, answering, markSeen, reported, toSession, toFolder]);
  const waiting = useMemo(() => known ? waitingCounts(waitingRows(sessions, list, username, Date.now(), goneFrom(sessions, reported)), folders ?? [], list) : undefined,
    [known, sessions, list, username, folders, reported]);
  return { page, waiting };
}

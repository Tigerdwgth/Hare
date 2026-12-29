import { useMemo } from 'react';
import type { ProjectFolder } from '../useProjectFolders';
import { useCommittedCallback } from '../useCommittedCallback';
import type { PageSource } from './page-context';
import { PROJECT_PAGE, waitingCounts, waitingSessions, type Session } from './waiting';

/** What both shells hand to the project page, and the number on each folder row. Nothing without project-page/1: the old panel stays. */
export function useProjectPage(
  features: string[] | null, { username, reported, openSession, openFolder }: Omit<PageSource, 'openFolder'> & Partial<PageSource>,
  sessions: Session[], folders: ProjectFolder[] | null,
) {
  const known = features?.includes(PROJECT_PAGE);
  const toSession = useCommittedCallback(openSession), toFolder = useCommittedCallback(openFolder!);   // the phone's list adds its own
  const page = useMemo<PageSource | undefined>(() => known ? { username, reported, openSession: toSession, openFolder: toFolder } : undefined,
    [known, username, reported, toSession, toFolder]);
  const waiting = useMemo(() => known ? waitingCounts(waitingSessions(sessions, username), folders ?? []) : undefined, [known, sessions, username, folders]);
  return { page, waiting };
}

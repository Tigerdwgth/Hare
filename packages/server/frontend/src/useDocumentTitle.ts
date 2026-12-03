import { useEffect } from 'react';
import { shortMachineId } from './machine-name';
import { getRunningSessionTitle } from './session-list-utils';

export interface TitleSession {
  machineId: string;
  sessionId: string;
  cwd?: string;
  statusPhase?: string;
}

/** One owner per page: the shell selects the visible session or translated view name. */
export function useDocumentTitle(session: TitleSession | null | undefined, viewName?: string): void {
  const title = viewName ? `${viewName} — Hare`
    : session ? `${(session.statusPhase === 'question' || session.statusPhase === 'permission') ? '● ' : ''}${getRunningSessionTitle(session)} · ${shortMachineId(session.machineId)} — Hare`
      : 'Hare';
  useEffect(() => {
    document.title = title;
    return () => { document.title = 'Hare'; };
  }, [title]);
}

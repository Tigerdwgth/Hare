import { useEffect } from 'react';
import { shortMachineId } from './machine-name';
import { getRunningSessionTitle } from './session-list-utils';

export interface TitleSession {
  machineId: string;
  sessionId: string;
  cwd?: string;
  title?: string;
  statusPhase?: string;
}

/**
 * One owner per page: the shell selects the visible session or translated view name.
 * waiting = how many of my sessions need me (needsYouSessions). It is prefixed as "(N) " on every view,
 * so a background tab shows the count even while the usage or board view is open.
 */
export function useDocumentTitle(session: TitleSession | null | undefined, viewName?: string, waiting = 0): void {
  const base = viewName ? `${viewName} — Hare`
    : session ? `${(session.statusPhase === 'question' || session.statusPhase === 'permission') ? '● ' : ''}${getRunningSessionTitle(session)} · ${shortMachineId(session.machineId)} — Hare`
      : 'Hare';
  const title = waiting > 0 ? `(${waiting}) ${base}` : base;
  useEffect(() => {
    document.title = title;
    return () => { document.title = 'Hare'; };
  }, [title]);
}

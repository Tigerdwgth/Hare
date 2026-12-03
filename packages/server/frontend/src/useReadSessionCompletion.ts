import { useEffect } from 'react';

interface Completion {
  machineId: string;
  sessionId: string;
  statusPhase: string;
  completionId: string | null;
  completionUnread: boolean;
}

interface ReadReceipt {
  type: 'read_session_completion';
  machineId: string;
  sessionId: string;
  completionId: string;
}

export function useReadSessionCompletion(
  session: Completion | null | undefined, visible: boolean, send: (receipt: ReadReceipt) => boolean,
) {
  const completionId = session?.statusPhase === 'done' && session.completionUnread ? session.completionId : null;
  const machineId = session?.machineId;
  const sessionId = session?.sessionId;
  useEffect(() => {
    if (!visible || !completionId || !machineId || !sessionId) return;
    const read = () => {
      if (document.visibilityState === 'visible') send({ type: 'read_session_completion', machineId, sessionId, completionId });
    };
    read();
    document.addEventListener('visibilitychange', read);
    return () => document.removeEventListener('visibilitychange', read);
  }, [machineId, sessionId, completionId, visible, send]);
}

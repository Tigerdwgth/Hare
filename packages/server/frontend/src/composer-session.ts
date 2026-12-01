import { sessionHarness, type HarnessSession } from './session-harness';
import { isSameSession } from './session-key';

type SessionRef = { machineId: string; sessionId: string };
type Machine = { machineId: string; capabilities?: string[] };

/** Pass only primitive props into memoized terminal panels as active_sessions streams in. */
export function composerSession(ref: SessionRef, sessions: (HarnessSession & SessionRef)[], machines: Machine[]) {
  const active = sessions.find(s => isSameSession(s, ref.machineId, ref.sessionId));
  const machine = machines.find(m => m.machineId === ref.machineId);
  return {
    harness: active ? sessionHarness(active)?.id : undefined,
    supportsSkills: machine?.capabilities?.includes('agent-skills/1') === true,
  };
}

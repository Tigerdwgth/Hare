import { sessionHarness, type HarnessSession } from './session-harness';
import { isSameSession } from './session-key';
import { effectiveSessionPhase } from './pixel-office/sessionPhase';

type SessionRef = { machineId: string; sessionId: string };
type Machine = { machineId: string; capabilities?: string[] };

/** Pass only primitive props into memoized terminal panels as active_sessions streams in. */
export function composerSession(ref: SessionRef, sessions: (HarnessSession & SessionRef & Parameters<typeof effectiveSessionPhase>[0])[], machines: Machine[] | null, relayReady: boolean) {
  const active = sessions.find(s => isSameSession(s, ref.machineId, ref.sessionId));
  const machine = machines?.find(m => m.machineId === ref.machineId);
  return {
    connected: relayReady && !!machine && !!active,
    machineOffline: relayReady && machines !== null && !machine,
    harness: active ? sessionHarness(active)?.id : undefined,
    permissionPending: !!active && effectiveSessionPhase(active) === 'permission',
    supportsSkills: machine?.capabilities?.includes('agent-skills/1') === true,
  };
}

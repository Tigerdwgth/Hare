import { sessionHarness, type HarnessSession } from './session-harness';
import { useReducer } from 'react';
import { isSameSession } from './session-key';
import { effectiveSessionPhase } from './pixel-office/sessionPhase';

type SessionRef = { machineId: string; sessionId: string };
type Machine = { machineId: string; capabilities?: string[] };

// Keep the last session list available for browsing while the relay reconnects.
// Input requires a report received on the current connection, and since the machine last came online:
// a returning machine has no sessions listed until it reports again.
type ReportChange = { reported: string } | { online: Machine[] } | 'disconnected';
export function useReportedMachines() {
  return useReducer((reported: Set<string>, change: ReportChange) => {
    if (change === 'disconnected') return new Set<string>();
    if ('reported' in change) return reported.has(change.reported) ? reported : new Set(reported).add(change.reported);
    const kept = change.online.map(m => m.machineId).filter(id => reported.has(id));
    return kept.length === reported.size ? reported : new Set(kept);
  }, new Set<string>());
}

/** Pass only primitive props into memoized terminal panels as active_sessions streams in. */
export function composerSession(ref: SessionRef, sessions: (HarnessSession & SessionRef & Parameters<typeof effectiveSessionPhase>[0])[], machines: Machine[] | null, relayReady: boolean, reported: ReadonlySet<string>) {
  const active = sessions.find(s => isSameSession(s, ref.machineId, ref.sessionId));
  const machine = machines?.find(m => m.machineId === ref.machineId);
  return {
    connected: relayReady && reported.has(ref.machineId) && !!machine && !!active,
    ended: relayReady && reported.has(ref.machineId) && !!machine && !active,
    machineOffline: relayReady && machines !== null && !machine,
    harness: active ? sessionHarness(active)?.id : undefined,
    permissionPending: !!active && effectiveSessionPhase(active) === 'permission',
    supportsSkills: machine?.capabilities?.includes('agent-skills/1') === true,
  };
}

import { sessionHarness, type HarnessSession } from './session-harness';
import { useCallback, useEffect, useRef, useState, type SetStateAction } from 'react';
import { isSameSession } from './session-key';
import { AWAY_AFTER_MS, EMPTY_LIST, withOnline, withReport, withoutMachine } from './session-merge';
import { effectiveSessionPhase } from './pixel-office/sessionPhase';
import type { Offline } from './ReconnectBanner';

type SessionRef = { machineId: string; sessionId: string };
type ListedSession = HarnessSession & SessionRef & Parameters<typeof effectiveSessionPhase>[0];
type Machine = { machineId: string; capabilities?: string[] };

type ListChange = { machineId: string; sessions: object[] } | { machines: Machine[]; removed?: string[] } | 'disconnected';

/**
 * The session list and the machines that vouch for it (rules in session-merge.js). The last list stays for browsing while the page
 * is off the relay, and for a moment until each machine has reported. Input requires a report received on the current connection,
 * and since the machine last came online: hasReported tells it at the moment of sending, reportedMachines when drawing.
 */
export function useSessionList() {
  const [list, setList] = useState(EMPTY_LIST);
  const latest = useRef(list);   // messages come faster than the page is drawn
  const waiting = useRef(new Map<string, ReturnType<typeof setTimeout>>());   // machines with sessions listed that have not reported yet

  const update = useCallback((change: (prev: typeof EMPTY_LIST) => typeof EMPTY_LIST) => {
    latest.current = change(latest.current);
    setList(latest.current);
  }, []);
  const stopWaiting = useCallback(() => {
    for (const timer of waiting.current.values()) clearTimeout(timer);
    waiting.current.clear();
  }, []);
  useEffect(() => stopWaiting, [stopWaiting]);

  /** @param change active_sessions, machine_list, or the end of the connection */
  const recordReport = useCallback((change: ListChange) => {
    if (change === 'disconnected') {
      stopWaiting();   // nobody knows now who is online: the next machine_list starts the wait anew
      update(prev => ({ ...prev, reported: new Set() }));
    } else if ('machines' in change) {
      update(prev => withOnline(prev, change.machines, change.removed));
      for (const { machineId } of latest.current.sessions) {
        if (latest.current.reported.has(machineId) || waiting.current.has(machineId)) continue;
        waiting.current.set(machineId, setTimeout(() => update(prev => withoutMachine(prev, machineId)), AWAY_AFTER_MS));
      }
    } else {
      clearTimeout(waiting.current.get(change.machineId));
      waiting.current.delete(change.machineId);
      update(prev => withReport(prev, change.machineId, change.sessions));
    }
  }, [stopWaiting, update]);

  const setSessions = useCallback((change: SetStateAction<typeof EMPTY_LIST.sessions>) => update(prev => {
    const sessions = typeof change === 'function' ? change(prev.sessions) : change;
    return sessions === prev.sessions ? prev : { ...prev, sessions };
  }), [update]);
  const hasReported = useCallback((machineId: string) => latest.current.reported.has(machineId), []);
  return { sessions: list.sessions, setSessions, awayMachines: list.away, reportedMachines: list.reported, hasReported, recordReport };
}

/**
 * Pass only primitive props into memoized terminal panels as active_sessions streams in.
 * harness and permissionPending are undefined when the session is not listed.
 */
export function composerSession(ref: SessionRef, sessions: ListedSession[], machines: Machine[] | null, relayReady: boolean, reported: ReadonlySet<string>) {
  const active = sessions.find(s => isSameSession(s, ref.machineId, ref.sessionId));
  const machine = machines?.find(m => m.machineId === ref.machineId);
  return {
    connected: relayReady && reported.has(ref.machineId) && !!machine && !!active,
    ended: relayReady && reported.has(ref.machineId) && !!machine && !active,
    machineOffline: relayReady && machines !== null && !machine,
    away: relayReady && machines !== null && !machine && !active,
    harness: active ? sessionHarness(active)?.id : undefined,
    permissionPending: active && effectiveSessionPhase(active) === 'permission',
    asking: !!active && ['permission', 'question'].includes(effectiveSessionPhase(active)),
    supportsSkills: machine?.capabilities?.includes('agent-skills/1') === true,
    supportsModel: machine?.capabilities?.includes('agent-model/1') === true,
  };
}

/** Most drops are over by then: until that only the light turns grey. */
const SHORT_DROP_MS = 2000;

function useLongDrop(dropped: boolean) {
  const [long, setLong] = useState(false);
  useEffect(() => {
    if (!dropped) return undefined;
    const timer = setTimeout(() => setLong(true), SHORT_DROP_MS);
    return () => { clearTimeout(timer); setLong(false); };
  }, [dropped]);
  return dropped && long;
}

/** What the title of the terminal on the screen says about its connection. */
export interface TerminalLink {
  connected: boolean;
  ended: boolean;
  /** The machine is not online */
  away: boolean;
  /** Not connected for longer than a short drop */
  longDrop: boolean;
  /** Off the relay for that long: the title says so, and a bar does where no terminal is on the screen */
  offline?: Offline;
}

/** @param terminal the one on the screen, if any */
export function useTerminalLink(terminal: SessionRef | null, sessions: ListedSession[], machines: Machine[] | null,
  relay: Offline & { wsReady: boolean; disconnected: boolean }, reported: ReadonlySet<string>): TerminalLink {
  const { connected, ended, away } = terminal ? composerSession(terminal, sessions, machines, relay.wsReady, reported) : { connected: relay.wsReady, ended: false, away: false };
  const longDrop = useLongDrop(relay.disconnected || !(connected || ended || away));
  return { connected, ended, away, longDrop, offline: longDrop && relay.disconnected ? { retryAt: relay.retryAt, onRetry: relay.onRetry } : undefined };
}

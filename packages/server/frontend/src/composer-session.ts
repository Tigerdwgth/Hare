import { sessionHarness, type HarnessSession } from './session-harness';
import { useCallback, useEffect, useRef, useState, type SetStateAction } from 'react';
import { isSameSession } from './session-key';
import { AWAY_AFTER_MS, EMPTY_LIST, withOnline, withReport, withoutMachine } from './session-merge';
import { effectiveSessionPhase } from './pixel-office/sessionPhase';
import type { Offline } from './ReconnectBanner';

type SessionRef = { machineId: string; sessionId: string };
type ListedSession = HarnessSession & SessionRef & Parameters<typeof effectiveSessionPhase>[0];
type Machine = { machineId: string; capabilities?: string[] };

type ListChange = { machineId: string; sessions: object[] } | { online: Machine[] } | 'disconnected';

/**
 * The session list and the machines that vouch for it (rules in session-merge.js). The last list stays for browsing while the page
 * is off the relay, and for a moment while a machine is. Input requires a report received on the current connection, and since the
 * machine last came online: hasReported tells it at the moment of sending, reportedMachines when drawing.
 */
export function useSessionList() {
  const [list, setList] = useState(EMPTY_LIST);
  const latest = useRef(list);
  useEffect(() => { latest.current = list; }, [list]);
  const known = useRef(new Set<string>());
  const absent = useRef(new Map<string, ReturnType<typeof setTimeout>>());   // the machines that are missing, and until when their sessions stay

  const machineBack = useCallback((id: string) => {
    clearTimeout(absent.current.get(id));
    absent.current.delete(id);
  }, []);
  const forgetAbsent = useCallback(() => { for (const id of [...absent.current.keys()]) machineBack(id); }, [machineBack]);
  useEffect(() => forgetAbsent, [forgetAbsent]);

  const recordReport = useCallback((change: ListChange) => {
    if (change === 'disconnected') {
      forgetAbsent();   // nobody knows now who is online: the next machine_list starts the wait anew
      setList(prev => ({ ...prev, reported: new Set() }));
    } else if ('online' in change) {
      const online = new Set(change.online.map(m => m.machineId));
      for (const id of known.current) {
        if (online.has(id)) machineBack(id);
        else if (!absent.current.has(id)) absent.current.set(id, setTimeout(() => setList(prev => withoutMachine(prev, id)), AWAY_AFTER_MS));
      }
      setList(prev => withOnline(prev, change.online));
    } else {
      known.current.add(change.machineId);
      setList(prev => withReport(prev, change.machineId, change.sessions));
    }
  }, [forgetAbsent, machineBack]);

  const setSessions = useCallback((change: SetStateAction<typeof EMPTY_LIST.sessions>) => setList(prev => {
    const sessions = typeof change === 'function' ? change(prev.sessions) : change;
    return sessions === prev.sessions ? prev : { ...prev, sessions };
  }), []);
  const hasReported = useCallback((machineId: string) => latest.current.reported.has(machineId), []);
  return { sessions: list.sessions, setSessions, awayMachines: list.away, reportedMachines: list.reported, hasReported, recordReport };
}

/** Pass only primitive props into memoized terminal panels as active_sessions streams in. */
export function composerSession(ref: SessionRef, sessions: ListedSession[], machines: Machine[] | null, relayReady: boolean, reported: ReadonlySet<string>) {
  const active = sessions.find(s => isSameSession(s, ref.machineId, ref.sessionId));
  const machine = machines?.find(m => m.machineId === ref.machineId);
  return {
    connected: relayReady && reported.has(ref.machineId) && !!machine && !!active,
    ended: relayReady && reported.has(ref.machineId) && !!machine && !active,
    machineOffline: relayReady && machines !== null && !machine,
    away: relayReady && machines !== null && !machine && !active,
    harness: active ? sessionHarness(active)?.id : undefined,
    permissionPending: !!active && effectiveSessionPhase(active) === 'permission',
    supportsSkills: machine?.capabilities?.includes('agent-skills/1') === true,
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

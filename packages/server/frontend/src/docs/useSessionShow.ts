import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { sessionKey } from '../session-key';
import { parseWsMessage } from '../ws-message';
import type { createDocClient } from './doc-client';

export interface ShowSession { machineId: string; sessionId: string }
export interface ShowItem {
  target: string; title: string; kind: 'html' | 'md' | 'web' | 'feishu'; at: number; pinned: boolean;
}
interface ShowState extends ShowSession {
  entries: ShowItem[]; presentationId: string | null; presentationTarget: string | null;
}
export interface Visit { item: ShowItem; presentationId?: string; hash?: string; search?: string }
interface Options {
  client: ReturnType<typeof createDocClient>; enabled: boolean; username: string;
  sessions: ShowSession[]; current: ShowSession | null; mobile?: boolean;
  onOpen: (ref: ShowSession) => void; onError: (message: string) => void;
}
const keyOf = (ref: ShowSession) => sessionKey(ref.machineId, ref.sessionId);
const identity = ({ machineId, sessionId }: ShowSession) => ({ machineId, sessionId });
function send(ws: WebSocket | null, payload: object) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

export function useSessionShow({ client, enabled, username, current, sessions, mobile = false, onOpen, onError }: Options) {
  const ws: WebSocket | null = client.ws;
  const [states, setStates] = useState<Record<string, ShowState>>({});
  const [visits, setVisits] = useState<Record<string, Visit[]>>({});
  const [banner, setBanner] = useState<(ShowSession & Visit) | null>(null);
  const [foreground, setForeground] = useState(document.visibilityState === 'visible');
  const [ackVersion, setAckVersion] = useState(0);
  const requested = useRef(new Set<string>());
  const currentKey = current && keyOf(current);
  const [linked] = useState(() => {
    const params = new URLSearchParams(location.search), target = params.get('show'), session = params.get('open');
    return target && session ? { session, target } : null;
  });
  const handledLink = useRef(false);
  const callbacks = useRef({ onOpen, onError, currentKey });
  useLayoutEffect(() => { callbacks.current = { onOpen, onError, currentKey }; });
  const seenKey = (id: string) => JSON.stringify(['hare-show-seen', username, id]);

  useEffect(() => {
    const changed = () => setForeground(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', changed);
    return () => document.removeEventListener('visibilitychange', changed);
  }, []);
  useLayoutEffect(() => {
    requested.current.clear();
    setStates({});
    if (!ws || !enabled) return;
    function receive(event: MessageEvent) {
      const message = parseWsMessage(event);
      if (message?.type === 'show_state') {
        const state: ShowState = message;
        setStates(previous => ({ ...previous, [keyOf(state)]: state }));
      }
    }
    ws.addEventListener('message', receive);
    return () => ws.removeEventListener('message', receive);
  }, [ws, enabled, username]);

  useEffect(() => {
    if (!enabled || !ws) return;
    const visible = new Set(sessions.map(keyOf));
    const removed = [...requested.current].filter(key => !visible.has(key));
    if (removed.length) {
      for (const key of removed) requested.current.delete(key);
      setStates(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => visible.has(key))));
      setVisits(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => visible.has(key))));
      setBanner(previous => previous && visible.has(keyOf(previous)) ? previous : null);
    }
    for (const session of sessions) {
      const key = keyOf(session);
      if (!requested.current.has(key)) {
        requested.current.add(key);
        void client.showRequest({ type: 'show_history', ...identity(session) }).catch((err: Error) => {
          if (ws.readyState === WebSocket.OPEN) callbacks.current.onError(err.message);
        });
      }
    }
  }, [client, enabled, sessions, ws]);

  const machineId = current?.machineId, sessionId = current?.sessionId;
  useEffect(() => {
    if (!enabled || !ws || !foreground || !machineId || !sessionId) return;
    send(ws, { type: 'show_view', machineId, sessionId, active: true });
    return () => send(ws, { type: 'show_view', machineId, sessionId, active: false });
  }, [enabled, ws, machineId, sessionId, foreground]);

  const navigate = useCallback((ref: ShowSession, visit: Visit) => {
    const key = keyOf(ref);
    setVisits(previous => {
      const stack = previous[key] ?? [];
      const prefix = stack.at(-1)?.item.target === visit.item.target ? stack.slice(0, -1) : stack;
      return { ...previous, [key]: [...prefix, visit] };
    });
    setBanner(null);
    callbacks.current.onOpen(ref);
  }, []);
  const acknowledge = useCallback((ref: ShowSession, id: string, displayed: boolean) => {
    if (document.visibilityState !== 'visible') return;
    sessionStorage.setItem(JSON.stringify(['hare-show-seen', username, id]), '1');
    send(ws, { type: 'show_seen', ...identity(ref), presentationId: id, displayed });
    setAckVersion(v => v + 1);
  }, [ws, username]);
  const pending = (ref: ShowSession) => {
    const state = states[keyOf(ref)];
    if (!state?.presentationId || sessionStorage.getItem(seenKey(state.presentationId))) return null;
    const item = state.entries.find(entry => entry.target === state.presentationTarget);
    return item ? { item, presentationId: state.presentationId } : null;
  };
  const incoming = current && pending(current);
  const incomingId = incoming?.presentationId;
  // Opening a panel rerenders the shell before its lazy chunk mounts and acknowledges.
  const offered = useRef('');
  useEffect(() => {
    if (!enabled || !foreground || !current || !incoming) { offered.current = ''; return; }
    if (offered.current === incoming.presentationId) return;
    offered.current = incoming.presentationId;
    if (mobile) setBanner({ ...identity(current), ...incoming });
    else navigate(current, incoming);
  }, [enabled, foreground, currentKey, incomingId, mobile, navigate]);
  const open = useCallback(async (ref: ShowSession, target: string, title?: string, hash?: string, search?: string) => {
    const result = await client.showRequest({ type: 'show_open', ...identity(ref), target, title });
    return { item: result.item as ShowItem, hash, search };
  }, [client]);
  useEffect(() => {
    if (!enabled || !current || !linked || linked.session !== currentKey || handledLink.current) return;
    handledLink.current = true;
    const url = new URL(location.href);
    url.searchParams.delete('show');
    history.replaceState(history.state, '', url);
    void open(current, linked.target).then(visit => {
      if (callbacks.current.currentKey === currentKey) navigate(current, visit);
    }).catch((err: Error) => callbacks.current.onError(err.message));
  }, [currentKey, enabled, linked, navigate, open]);
  useEffect(() => {
    if (!enabled) return;
    const handle = (event: Event) => {
      const detail = (event as CustomEvent<ShowSession & {target: string}>).detail;
      void open(detail, detail.target).then(visit => {
        if (callbacks.current.currentKey === keyOf(detail)) navigate(detail, visit);
      }).catch((err: Error) => callbacks.current.onError(err.message));
    };
    window.addEventListener('hare-open-show', handle);
    return () => window.removeEventListener('hare-open-show', handle);
  }, [enabled, open, navigate]);
  return {
    enabled, states, visits, banner, setBanner, pending, acknowledge, ackVersion, open, navigate,
    back(ref: ShowSession) {
      setVisits(prev => ({ ...prev, [keyOf(ref)]: prev[keyOf(ref)].slice(0, -1) }));
    },
    change(ref: ShowSession, target: string, pinned?: boolean) {
      return client.showRequest({ ...identity(ref), target, ...(pinned === undefined ? { type: 'show_remove' } : { type: 'show_pin', pinned }) });
    },
  };
}
export const SessionShow = createContext<ReturnType<typeof useSessionShow> | null>(null);
export const useShow = () => useContext(SessionShow);

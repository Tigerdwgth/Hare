import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { sessionKey } from '../session-key';
import { parseWsMessage } from '../ws-message';
import type { createDocClient } from './doc-client';
import type { DocTabs, Visit } from './doc-tabs';

export interface ShowSession { machineId: string; sessionId: string }
export interface ShowItem {
  target: string; title: string; kind: 'html' | 'md' | 'web' | 'feishu'; at: number; pinned: boolean;
}
interface ShowState extends ShowSession {
  entries: ShowItem[]; presentationId: string | null; presentationTarget: string | null; seen: boolean;
}
function pendingVisit(state: ShowState | undefined) {
  if (!state?.presentationId || state.seen) return null;
  const item = state.entries.find(entry => entry.target === state.presentationTarget)!;
  return { item, presentationId: state.presentationId };
}
interface Options {
  client: ReturnType<typeof createDocClient>; docTabs: DocTabs; enabled: boolean; username: string;
  sessions: ShowSession[]; current: ShowSession | null; viewing?: ShowSession | null; mobile?: boolean;
  onOpen: (ref: ShowSession) => void; onError: (message: string) => void;
}
const keyOf = (ref: ShowSession) => sessionKey(ref.machineId, ref.sessionId);

// Each session row subscribes to its own entry. A show_state for one session, or any
// unrelated page update, must not re-render the badge on every other row.
function createShowStore() {
  let states: Record<string, ShowState> = {};
  const listeners = new Set<() => void>();
  return {
    publish(next: Record<string, ShowState>) {
      states = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    get: (key: string): ShowState | undefined => states[key],
  };
}
type ShowStore = ReturnType<typeof createShowStore>;
const identity = ({ machineId, sessionId }: ShowSession) => ({ machineId, sessionId });
function send(ws: WebSocket | null, payload: object) {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

export function useSessionShow({ client, docTabs, enabled, username, current, viewing = current, sessions, mobile = false, onOpen, onError }: Options) {
  const ws: WebSocket | null = client.ws;
  const [states, setStates] = useState<Record<string, ShowState>>({});
  const [store] = useState(createShowStore);
  useLayoutEffect(() => store.publish(states), [store, states]);
  const [banner, setBanner] = useState<(ShowSession & NonNullable<ReturnType<typeof pendingVisit>>) | null>(null);
  const [foreground, setForeground] = useState(document.visibilityState === 'visible');
  const requested = useRef(new Set<string>());
  const currentKey = current && keyOf(current);
  const [linked] = useState(() => {
    const params = new URLSearchParams(location.search), target = params.get('show'), session = params.get('open');
    return target && session ? { session, target } : null;
  });
  const handledLink = useRef(false);
  const callbacks = useRef({ onOpen, onError, currentKey });
  useLayoutEffect(() => { callbacks.current = { onOpen, onError, currentKey }; });
  const { openShow } = docTabs;
  const navigate = useCallback((ref: ShowSession, { item, presentationId, hash, search }: Visit) => {
    openShow(keyOf(ref), { item, presentationId, hash, search });
    setBanner(null);
    callbacks.current.onOpen(ref);
  }, [openShow]);
  const offered = useRef('');
  useLayoutEffect(() => {
    offered.current = '';
    setBanner(null);
  }, [currentKey, foreground, ws]);
  const offer = useCallback((state: ShowState) => {
    if (keyOf(state) !== callbacks.current.currentKey || document.visibilityState !== 'visible') return;
    const visit = pendingVisit(state);
    if (!visit || offered.current === visit.presentationId) return;
    offered.current = visit.presentationId;
    if (mobile) setBanner({ ...identity(state), ...visit });
    else navigate(state, visit);
  }, [mobile, navigate]);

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
        // Consume the ordered delivery here. React may batch it with the next
        // snapshot acknowledging the same presentation on a faster device.
        offer(state);
        setBanner(previous => previous && keyOf(previous) === keyOf(state)
          && previous.presentationId !== state.presentationId ? null : previous);
      }
    }
    ws.addEventListener('message', receive);
    return () => ws.removeEventListener('message', receive);
  }, [ws, enabled, username, offer]);

  useEffect(() => {
    if (!enabled || !ws) return;
    const visible = new Set(sessions.map(keyOf));
    const removed = [...requested.current].filter(key => !visible.has(key));
    if (removed.length) {
      for (const key of removed) requested.current.delete(key);
      setStates(previous => Object.fromEntries(Object.entries(previous).filter(([key]) => visible.has(key))));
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

  const machineId = viewing?.machineId, sessionId = viewing?.sessionId;
  useEffect(() => {
    if (!enabled || !ws || !foreground || !machineId || !sessionId) return;
    send(ws, { type: 'show_view', machineId, sessionId, active: true });
    return () => send(ws, { type: 'show_view', machineId, sessionId, active: false });
  }, [enabled, ws, machineId, sessionId, foreground]);

  const acknowledge = useCallback((ref: ShowSession, id: string, displayed: boolean) => {
    if (document.visibilityState !== 'visible') return;
    void client.showRequest({ type: 'show_seen', ...identity(ref), presentationId: id, displayed })
      .catch((err: Error) => callbacks.current.onError(err.message));
  }, [client]);
  const pending = useCallback((ref: ShowSession) => pendingVisit(states[keyOf(ref)]), [states]);
  const currentState = currentKey ? states[currentKey] : undefined;
  useEffect(() => {
    if (enabled && foreground && currentState) offer(currentState);
  }, [enabled, foreground, currentState, offer]);
  const open = useCallback(async (ref: ShowSession, target: string, title?: string, hash?: string, search?: string) => {
    const result = await client.showRequest({ type: 'show_open', ...identity(ref), target, title });
    return { item: result.item as ShowItem, presentationId: result.presentationId, hash, search };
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
  const change = useCallback((ref: ShowSession, target: string, pinned?: boolean) =>
    client.showRequest({ ...identity(ref), target, ...(pinned === undefined ? { type: 'show_remove' } : { type: 'show_pin', pinned }) }), [client]);
  return useMemo(() => ({
    enabled, foreground, states, docTabs, banner, setBanner, pending, acknowledge, open, navigate, change, store,
  }), [enabled, foreground, states, docTabs, banner, pending, acknowledge, open, navigate, change, store]);
}
export const SessionShow = createContext<ReturnType<typeof useSessionShow> | null>(null);
export const useShow = () => useContext(SessionShow);
export const ShowStoreContext = createContext<ShowStore | null>(null);
const NO_STORE = { subscribe: () => () => {}, get: () => undefined };
/** The pending presentation of one session, re-rendering only when that session's state changes. */
export function usePendingShow(ref: ShowSession) {
  const store = useContext(ShowStoreContext) ?? NO_STORE;
  const key = keyOf(ref);
  const state = useSyncExternalStore(store.subscribe, () => store.get(key));
  return pendingVisit(state);
}

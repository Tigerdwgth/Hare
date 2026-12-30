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
  sessions: ShowSession[];
  /** 终端在屏幕上的会话：agent 新展示的页面送到它跟前。左右分屏时有两个 */
  current: ShowSession[];
  /** 正看着的会话，看的是终端还是它的文档都算。键盘在哪个，哪个排最后：只记得住一个的旧 relay 留下的就是它 */
  viewing?: ShowSession[];
  /** 打开会盖住这个会话的终端：先给一条提示，人点了再打开 */
  covers: (ref: ShowSession) => boolean;
  onOpen: (ref: ShowSession) => void; onError: (message: string) => void;
}
const keyOf = (ref: ShowSession) => sessionKey(ref.machineId, ref.sessionId);
type Banner = ShowSession & NonNullable<ReturnType<typeof pendingVisit>>;
const without = <T,>(record: Record<string, T>, gone: (key: string, value: T) => boolean) => {
  const kept = Object.entries(record).filter(([key, value]) => !gone(key, value));
  return kept.length === Object.keys(record).length ? record : Object.fromEntries(kept);
};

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

/** 向 relay 报告正看着哪些会话：只说变了的，别的会话正等着的回执不受影响 */
function useAnnouncedViews(ws: WebSocket | null, viewing: ShowSession[]) {
  const announced = useRef<{ ws: WebSocket | null; refs: ShowSession[] }>({ ws: null, refs: [] });
  const refs = viewing.map(identity), list = refs.map(keyOf).join('\n');
  useEffect(() => {
    const before = announced.current.ws === ws ? announced.current.refs : [];
    const tell = (ref: ShowSession, active: boolean) => send(ws, { type: 'show_view', ...ref, active });
    const among = (ref: ShowSession, others: ShowSession[]) => others.some(other => keyOf(other) === keyOf(ref));
    for (const ref of before) if (!among(ref, refs)) tell(ref, false);
    const last = refs.at(-1), added = refs.slice(0, -1).filter(ref => !among(ref, before));
    for (const ref of added) tell(ref, true);
    if (last && (added.length || !before.length || keyOf(before.at(-1)!) !== keyOf(last))) tell(last, true);
    announced.current = { ws, refs };
  }, [ws, list]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { for (const ref of announced.current.refs) send(announced.current.ws, { type: 'show_view', ...ref, active: false }); }, []);
}

export function useSessionShow({ client, docTabs, enabled, username, current, viewing = current, sessions, covers, onOpen, onError }: Options) {
  const ws: WebSocket | null = client.ws;
  const [states, setStates] = useState<Record<string, ShowState>>({});
  const [store] = useState(createShowStore);
  useLayoutEffect(() => store.publish(states), [store, states]);
  const [banners, setBanners] = useState<Record<string, Banner>>({});
  const dismiss = useCallback((ref: ShowSession) => setBanners(previous => without(previous, key => key === keyOf(ref))), []);
  const [foreground, setForeground] = useState(document.visibilityState === 'visible');
  const requested = useRef(new Set<string>());
  const currentKeys = current.map(keyOf);
  const [linked] = useState(() => {
    const params = new URLSearchParams(location.search), target = params.get('show'), session = params.get('open');
    return target && session ? { session, target } : null;
  });
  const handledLink = useRef(false);
  const callbacks = useRef({ onOpen, onError, covers, currentKeys });
  useLayoutEffect(() => { callbacks.current = { onOpen, onError, covers, currentKeys }; });
  const { openShow } = docTabs;
  const navigate = useCallback((ref: ShowSession, { item, presentationId, hash, search }: Visit) => {
    openShow(keyOf(ref), { item, presentationId, hash, search });
    dismiss(ref);
    callbacks.current.onOpen(ref);
  }, [openShow, dismiss]);
  // 每个会话最近一次送到跟前的是哪一份。从屏幕上走开过、页面到过后台、重连过，回来再送一次
  const offered = useRef(new Map<string, string>());
  useLayoutEffect(() => {
    offered.current.clear();
    setBanners(previous => without(previous, () => true));
  }, [foreground, ws]);
  const onScreen = currentKeys.join('\n');
  useLayoutEffect(() => {
    const gone = (key: string) => !callbacks.current.currentKeys.includes(key);
    for (const key of [...offered.current.keys()]) if (gone(key)) offered.current.delete(key);
    setBanners(previous => without(previous, gone));
  }, [onScreen]);
  const offer = useCallback((state: ShowState) => {
    const key = keyOf(state);
    if (!callbacks.current.currentKeys.includes(key) || document.visibilityState !== 'visible') return;
    const visit = pendingVisit(state);
    if (!visit || offered.current.get(key) === visit.presentationId) return;
    offered.current.set(key, visit.presentationId);
    if (callbacks.current.covers(state)) setBanners(previous => ({ ...previous, [key]: { ...identity(state), ...visit } }));
    else navigate(state, visit);
  }, [navigate]);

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
        setBanners(previous => without(previous, (key, banner) => key === keyOf(state) && banner.presentationId !== state.presentationId));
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
      setBanners(previous => without(previous, key => !visible.has(key)));
    }
    for (const session of sessions) {
      const key = keyOf(session);
      if (!requested.current.has(key)) {
        requested.current.add(key);
        void client.request({ type: 'show_history', ...identity(session) }).catch((err: Error) => {
          if (ws.readyState === WebSocket.OPEN) callbacks.current.onError(err.message);
        });
      }
    }
  }, [client, enabled, sessions, ws]);

  useAnnouncedViews(ws, enabled && foreground ? viewing : []);

  const acknowledge = useCallback((ref: ShowSession, id: string, displayed: boolean) => {
    if (document.visibilityState !== 'visible') return;
    void client.request({ type: 'show_seen', ...identity(ref), presentationId: id, displayed })
      .catch((err: Error) => callbacks.current.onError(err.message));
  }, [client]);
  const pending = useCallback((ref: ShowSession) => pendingVisit(states[keyOf(ref)]), [states]);
  useEffect(() => {
    if (!enabled || !foreground) return;
    for (const key of callbacks.current.currentKeys) if (states[key]) offer(states[key]);
  }, [enabled, foreground, onScreen, states, offer]);
  const open = useCallback(async (ref: ShowSession, target: string, title?: string, hash?: string, search?: string) => {
    const result = await client.request({ type: 'show_open', ...identity(ref), target, title });
    return { item: result.item as ShowItem, presentationId: result.presentationId, hash, search };
  }, [client]);
  const target = linked ? current.find(ref => keyOf(ref) === linked.session) : undefined;
  useEffect(() => {
    if (!enabled || !target || handledLink.current) return;
    handledLink.current = true;
    const url = new URL(location.href);
    url.searchParams.delete('show');
    history.replaceState(history.state, '', url);
    void open(target, linked!.target).then(visit => {
      if (callbacks.current.currentKeys.includes(linked!.session)) navigate(target, visit);
    }).catch((err: Error) => callbacks.current.onError(err.message));
  }, [enabled, linked, target, navigate, open]);
  useEffect(() => {
    if (!enabled) return;
    const handle = (event: Event) => {
      const detail = (event as CustomEvent<ShowSession & {target: string}>).detail;
      void open(detail, detail.target).then(visit => {
        if (callbacks.current.currentKeys.includes(keyOf(detail))) navigate(detail, visit);
      }).catch((err: Error) => callbacks.current.onError(err.message));
    };
    window.addEventListener('hare-open-show', handle);
    return () => window.removeEventListener('hare-open-show', handle);
  }, [enabled, open, navigate]);
  const change = useCallback((ref: ShowSession, target: string, pinned?: boolean) =>
    client.request({ ...identity(ref), target, ...(pinned === undefined ? { type: 'show_remove' } : { type: 'show_pin', pinned }) }), [client]);
  return useMemo(() => ({
    enabled, foreground, states, docTabs, banners, dismiss, pending, acknowledge, open, navigate, change, store,
  }), [enabled, foreground, states, docTabs, banners, dismiss, pending, acknowledge, open, navigate, change, store]);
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

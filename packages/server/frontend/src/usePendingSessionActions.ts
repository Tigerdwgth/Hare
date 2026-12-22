// 停止 / 改名发出去之后、开发机回话之前，列表上要看得出「在办了」。桌面版 Dashboard 与手机版 useRelay 共用。
//
// - 停止：行上显示「停止中…」、停止按钮禁用，不会因为再点一下又发一次 stop_terminal。
//   收到 session_stopped、这个会话的停止失败（pty_error action=stop_terminal）、会话从列表里消失、
//   断线、或 STOP_TIMEOUT_MS 内没有回音（提示一句）时撤掉。
// - 改名：行上先显示新名。sessionId 就是开发机上的会话名，改名会换 sessionId，所以绝不在本地改 sessionId，
//   只在会话对象上叠一个 pendingName（getRunningSessionTitle 优先显示它）。
//   成功时（session_renamed）新名的会话随后出现、旧的从列表消失，叠加跟着旧会话一起消失；
//   rename_error、断线、RENAME_TIMEOUT_MS 内没有回音时撤掉 = 显示回原名（失败的原因 reportSessionAction 已经提示过）。
//
// 返回的 decorate(sessions) 只替换有待办的那几个会话对象，其余保持原引用，列表行的 memo 不受影响。

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { t } from './i18n';
import type { Notify } from './session-action-feedback';
import { sanitizeSessionName } from './session-list-utils';
import { sessionKey } from './session-key';

export const STOP_TIMEOUT_MS = 20_000;
export const RENAME_TIMEOUT_MS = 20_000;

type SessionRef = { machineId: string; sessionId: string };
type Reply = { type: string; action?: string; machineId?: string; sessionId?: string; oldSessionId?: string };
interface Pending {
  stopping: ReadonlySet<string>;
  names: ReadonlyMap<string, string>;
}

const EMPTY: Pending = { stopping: new Set(), names: new Map() };

function without(pending: Pending, kind: 'stop' | 'rename', key: string): Pending {
  if (kind === 'stop') {
    if (!pending.stopping.has(key)) return pending;
    const stopping = new Set(pending.stopping);
    stopping.delete(key);
    return { ...pending, stopping };
  }
  if (!pending.names.has(key)) return pending;
  const names = new Map(pending.names);
  names.delete(key);
  return { ...pending, names };
}

/** 列表里已经没有的会话，它的待办一起丢掉（停掉了 / 改名成功 / 开发机下线） */
function prune(pending: Pending, sessions: readonly SessionRef[]): Pending {
  if (!pending.stopping.size && !pending.names.size) return pending;
  const alive = new Set(sessions.map(s => sessionKey(s.machineId, s.sessionId)));
  const stopping = [...pending.stopping].filter(k => alive.has(k));
  const names = [...pending.names].filter(([k]) => alive.has(k));
  if (stopping.length === pending.stopping.size && names.length === pending.names.size) return pending;
  return { stopping: new Set(stopping), names: new Map(names) };
}

export function usePendingSessionActions<S extends SessionRef>(sessions: readonly S[], notify: Notify) {
  const [pending, setPending] = useState<Pending>(EMPTY);
  const [seenSessions, setSeenSessions] = useState(sessions);
  let current = pending;
  if (seenSessions !== sessions) {
    setSeenSessions(sessions);
    current = prune(pending, sessions);
    if (current !== pending) setPending(current);
  }
  const pendingRef = useRef(current);
  useLayoutEffect(() => { pendingRef.current = current; });
  const notifyRef = useRef(notify);
  useLayoutEffect(() => { notifyRef.current = notify; });

  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const clearTimer = useCallback((id: string) => {
    const timer = timers.current.get(id);
    if (timer !== undefined) clearTimeout(timer);
    timers.current.delete(id);
  }, []);
  useEffect(() => {
    const all = timers.current;
    return () => { for (const timer of all.values()) clearTimeout(timer); all.clear(); };
  }, []);

  const settle = useCallback((kind: 'stop' | 'rename', key: string) => {
    clearTimer(`${kind}:${key}`);
    setPending(prev => without(prev, kind, key));
  }, [clearTimer]);

  const arm = useCallback((kind: 'stop' | 'rename', key: string, ms: number, message: string) => {
    const id = `${kind}:${key}`;
    clearTimer(id);
    timers.current.set(id, setTimeout(() => {
      timers.current.delete(id);
      const live = pendingRef.current;
      if (kind === 'stop' ? !live.stopping.has(key) : !live.names.has(key)) return;
      setPending(prev => without(prev, kind, key));
      notifyRef.current(message, 'error');
    }, ms));
  }, [clearTimer]);

  /** stop_terminal 刚发出去 */
  const markStopping = useCallback((machineId: string, sessionId: string) => {
    const key = sessionKey(machineId, sessionId);
    setPending(prev => (prev.stopping.has(key) ? prev : { ...prev, stopping: new Set(prev.stopping).add(key) }));
    arm('stop', key, STOP_TIMEOUT_MS, t('sessions.stopTimeout'));
  }, [arm]);

  /** rename_session 刚发出去。开发机会把名字里的空白、点、冒号换成连字符：先按同样的规则显示 */
  const markRenaming = useCallback((machineId: string, sessionId: string, newName: string) => {
    const name = sanitizeSessionName(newName);
    if (!name || name === sessionId) return;
    const key = sessionKey(machineId, sessionId);
    setPending(prev => ({ ...prev, names: new Map(prev.names).set(key, name) }));
    arm('rename', key, RENAME_TIMEOUT_MS, t('sessions.renameTimeout'));
  }, [arm]);

  const isStopping = useCallback((machineId: string, sessionId: string) => (
    pendingRef.current.stopping.has(sessionKey(machineId, sessionId))
  ), []);

  /** 连接上收到的每条消息都过一遍（与 reportSessionAction 并列，它负责提示，这里只管撤掉待办） */
  const handleMessage = useCallback((msg: Reply) => {
    if (msg.type === 'session_stopped' || (msg.type === 'pty_error' && msg.action === 'stop_terminal')) {
      if (msg.machineId && msg.sessionId) settle('stop', sessionKey(msg.machineId, msg.sessionId));
    } else if (msg.type === 'rename_error' || (msg.type === 'pty_error' && msg.action === 'rename_session')) {
      if (msg.machineId && msg.sessionId) settle('rename', sessionKey(msg.machineId, msg.sessionId));
    } else if (msg.type === 'session_renamed' && msg.machineId && msg.oldSessionId) {
      // 改名成功：新名字的会话随后出现在列表里，旧的那个消失时叠加跟着消失；这里只停掉超时
      clearTimer(`rename:${sessionKey(msg.machineId, msg.oldSessionId)}`);
    }
  }, [settle, clearTimer]);

  /** 断线：回执不会再来了，全部撤掉（改名显示回原名） */
  const reset = useCallback(() => {
    for (const timer of timers.current.values()) clearTimeout(timer);
    timers.current.clear();
    setPending(EMPTY);
  }, []);

  const decorated = useMemo(() => {
    if (!current.stopping.size && !current.names.size) return sessions;
    return sessions.map(s => {
      const key = sessionKey(s.machineId, s.sessionId);
      const stopping = current.stopping.has(key);
      const pendingName = current.names.get(key);
      if (!stopping && pendingName === undefined) return s;
      return { ...s, ...(stopping ? { stopping: true } : {}), ...(pendingName === undefined ? {} : { pendingName }) };
    });
  }, [sessions, current]);

  return { sessions: decorated, markStopping, markRenaming, isStopping, handleMessage, reset };
}

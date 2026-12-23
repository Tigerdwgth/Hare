import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { sessionKey } from './session-key';
import { t } from './i18n';
import { useLocale } from './i18n/react';
import {
  EMPTY_MIGRATION_STATE, applyMigrationMessage, sortMigrations, migrationForSession, sessionMigrationBadges,
  migrationErrorText,
} from './migrations';

// agent 跨机迁移的连接侧：桌面版 Dashboard 与手机版 useRelay 共用（纯逻辑在 migrations.js）。
//
// 用法同 useTasks：连接回调里先把消息交给 handleMessage（认识就吃掉、返回 true）。
// relay 在浏览器连上时主动推一次 migrations，所以首次连上不发请求；重连（之前收到过 migrations）时
// 再发一次 list_migrations，把断线期间漏掉的状态推送补回来。
// available =「收到过 migrations」：旧 relay 从不发它，「迁移到…」、会话行迁移标记就一个都不出现。
//
// 请求一律带 requestId。失败回 migration_error（不是 pty_error，不能关终端标签）：
// 带 requestId 的记到 errors[requestId]，只带 migrationId 的记到 errors['m:<id>']，迁移对话框行内显示；
// 两个都对不上本页发过的请求时，交给 onNotice 弹一条提示。

let requestSeq = 0;
const nextRequestId = () => `mg-${Date.now().toString(36)}-${(++requestSeq).toString(36)}`;
const NOW_TICK_MS = 60_000;   // 「刚完成」的标记按分钟过期，不需要更细

/**
 * @param {(payload: object) => boolean} send 连接开着才发，返回是否发出去了（须是稳定引用）
 * @param {boolean} wsReady
 * @param {{ onNotice?: (text: string, level?: 'error'|'info') => void }} [options]
 */
export default function useMigrations(send, wsReady, { onNotice } = {}) {
  const [state, setState] = useState(EMPTY_MIGRATION_STATE);
  // sessionKey → 最近一次 migrate_candidates：{ requestId, loading, agent, conversationId, machines, error }
  const [candidates, setCandidates] = useState({});
  const [errors, setErrors] = useState({});           // requestId | 'm:<迁移 id>' → { code, message }
  const [now, setNow] = useState(() => Date.now());
  const sentRef = useRef(new Set());                  // 本页发过的 requestId
  const plansRef = useRef(new Set());                 // 其中的 migrate_plan：断线时还没回话的要结案
  const loadedRef = useRef(false);
  const noticeRef = useRef(onNotice);
  useEffect(() => { noticeRef.current = onNotice; });
  useEffect(() => { loadedRef.current = state.loaded; }, [state.loaded]);

  const handleMessage = useCallback((msg) => {
    switch (msg.type) {
      case 'migrations':
      case 'migration':
        setState(prev => applyMigrationMessage(prev, msg));
        return true;
      case 'migration_candidates': {
        const k = sessionKey(msg.machineId, msg.sessionId);
        setCandidates(prev => (prev[k]?.requestId === msg.requestId   // 不是这个会话最近一次请求的回执就丢掉
          ? { ...prev, [k]: { requestId: msg.requestId, loading: false, agent: msg.agent, conversationId: msg.conversationId, machines: msg.machines || [], error: null } }
          : prev));
        return true;
      }
      case 'migration_error': {
        const mine = msg.requestId && sentRef.current.has(msg.requestId);
        const keys = [];
        if (mine) keys.push(msg.requestId);
        if (msg.migrationId) keys.push(`m:${msg.migrationId}`);
        if (keys.length) setErrors(prev => Object.assign({ ...prev }, ...keys.map(k => ({ [k]: msg.error || {} }))));
        if (mine) {
          setCandidates(prev => {
            const k = Object.keys(prev).find(key => prev[key].requestId === msg.requestId);
            return k ? { ...prev, [k]: { ...prev[k], loading: false, error: msg.error || {} } } : prev;
          });
        }
        if (!keys.length) noticeRef.current?.(t('migrate.actionFailed', { reason: migrationErrorText(msg.error) }), 'error');
        return true;
      }
      default:
        return false;
    }
  }, []);

  const refresh = useCallback(() => send({ type: 'list_migrations', requestId: nextRequestId() }), [send]);

  // 重连：之前收到过 migrations 才发（旧 relay 不认识 list_migrations）
  useEffect(() => {
    if (wsReady && loadedRef.current) refresh();
  }, [wsReady, refresh]);

  // 断线：回执只会从发出请求的那条连接回来，还在等的都等不到了
  const { byRequest } = state;
  useEffect(() => {
    if (wsReady) return;
    const error = { code: 'connection_lost' };
    const plans = [...plansRef.current];
    plansRef.current.clear();
    if (plans.length) setErrors(prev => ({ ...Object.fromEntries(plans.filter(id => !byRequest[id]).map(id => [id, error])), ...prev }));
    setCandidates(prev => (Object.values(prev).some(c => c.loading)
      ? Object.fromEntries(Object.entries(prev).map(([k, c]) => [k, c.loading ? { ...c, loading: false, error } : c])) : prev));
  }, [wsReady, byRequest]);

  /** 发一个带 requestId 的请求；没连上时提示并返回 null。 */
  const request = useCallback((payload) => {
    const requestId = nextRequestId();
    if (!send({ ...payload, requestId })) {
      noticeRef.current?.(t('tasks.notConnected'), 'error');
      return null;
    }
    sentRef.current.add(requestId);
    return requestId;
  }, [send]);

  const requestCandidates = useCallback((machineId, sessionId) => {
    const requestId = request({ type: 'migrate_candidates', machineId, sessionId });
    if (requestId) setCandidates(prev => ({ ...prev, [sessionKey(machineId, sessionId)]: { requestId, loading: true, machines: [], error: null } }));
    return requestId;
  }, [request]);
  /** 这个会话最近一次候选请求的结果（loading / machines / error）；没请求过为 null。 */
  const candidatesFor = useCallback((machineId, sessionId) => candidates[sessionKey(machineId, sessionId)] || null, [candidates]);

  const plan = useCallback((machineId, sessionId, to) => {
    const requestId = request({ type: 'migrate_plan', machineId, sessionId, to });
    if (requestId) plansRef.current.add(requestId);
    return requestId;
  }, [request]);
  /** 对同一条迁移的操作：发之前清掉它上一次的行内错误。 */
  const act = useCallback((type, migrationId) => {
    setErrors(prev => {
      if (!prev[`m:${migrationId}`]) return prev;
      const next = { ...prev };
      delete next[`m:${migrationId}`];
      return next;
    });
    return request({ type, migrationId });
  }, [request]);
  const confirm = useCallback((id) => act('migrate_confirm', id), [act]);
  const cancel = useCallback((id) => act('migrate_cancel', id), [act]);
  const retry = useCallback((id) => act('migrate_retry', id), [act]);

  /** 对话框的行内错误：它最近一次请求的，或它那条迁移的。 */
  const errorFor = useCallback((requestId, migrationId) => (
    (requestId && errors[requestId]) || (migrationId && errors[`m:${migrationId}`]) || null
  ), [errors]);
  /** migrate_plan 的回执里带着 requestId：对话框靠它认出自己发起的那条迁移。 */
  const migrationIdFor = useCallback((requestId) => (requestId ? state.byRequest[requestId] || null : null), [state.byRequest]);

  const list = useMemo(() => sortMigrations(Object.values(state.byId)), [state.byId]);
  const get = useCallback((id) => (id ? state.byId[id] || null : null), [state.byId]);
  const forSession = useCallback((machineId, sessionId) => migrationForSession(list, machineId, sessionId), [list]);

  // 「刚完成」的标记要随时间消失：有刚完成的迁移时每分钟重算一次
  const hasDone = list.some(m => m.state === 'done');
  useEffect(() => {
    if (!hasDone) return undefined;
    const timer = setInterval(() => setNow(Date.now()), NOW_TICK_MS);
    return () => clearInterval(timer);
  }, [hasDone]);
  // 标记文字按当前语言生成：宿主组件经 useLocale 订阅语言，切换时重算
  const locale = useLocale();
  // eslint-disable-next-line react-hooks/exhaustive-deps -- locale 不进函数体，但标记文字随它变
  const sessionBadges = useMemo(() => sessionMigrationBadges(list, now), [list, now, locale]);

  return {
    available: state.loaded, wsReady,
    list, get, forSession, sessionBadges, candidatesFor, errorFor, migrationIdFor,
    handleMessage, refresh, requestCandidates, plan, confirm, cancel, retry,
  };
}

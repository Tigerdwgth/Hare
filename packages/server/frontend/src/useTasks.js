import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { sessionKey } from './session-key';
import { distinctSessionTitles, sessionRefLabel } from './session-list-utils';
import { t } from './i18n';
import {
  EMPTY_TASK_STATE, applyTaskMessage, sessionTaskIds, isTaskWorker, taskErrorText, taskStatusLabel, topCandidate,
} from './tasks';

// 任务看板的连接侧：桌面版 Dashboard 与手机版 useRelay 共用（纯逻辑在 tasks.js）。
//
// 用法同 useSessionMessages：连接回调里先把消息交给 handleMessage（认识就吃掉、返回 true）。
// relay 在浏览器连上时主动推一次 tasks，所以这里连上时不发请求；可见范围切换后调 refresh() 重拉。
// available =「收到过 tasks」：旧 relay 从不发它，看板入口、会话行任务号、右键任务项就一个都不出现。
//
// 写操作一律带 requestId；relay 回 task_result / task_error。拖列是乐观的：先把卡片画到新列，
// 回 task_error 时撤掉乐观值，conflict 附带的最新 task 由 applyTaskMessage 归并 —— 卡片弹回并按最新状态重画。

let requestSeq = 0;
const nextRequestId = () => `tr-${Date.now().toString(36)}-${(++requestSeq).toString(36)}`;

/**
 * @param {(payload: object) => boolean} send 连接开着才发，返回是否发出去了（须是稳定引用）
 * @param {boolean} wsReady
 * @param {object[]} activeSessions 当前用户看得见的会话（显示认领者、算可派目标）
 * @param {{ onNotice?: (text: string, level?: 'error'|'info') => void }} [options] 看板操作的结果提示
 */
export default function useTasks(send, wsReady, activeSessions, { onNotice } = {}) {
  const [state, setState] = useState(EMPTY_TASK_STATE);
  const [overrides, setOverrides] = useState({});        // taskId → { status, requestId }：拖列的乐观值
  const [suggestions, setSuggestions] = useState({});    // taskId → { requestId, loading, sessions, machines }
  const [machineSuggestion, setMachineSuggestion] = useState(null);   // { requestId, machines } 最近一次
  const pendingRef = useRef(new Map());                  // requestId → { kind, taskId, onDone, onFail }
  const haveSnapshot = useRef(false);
  const machineReqRef = useRef(null);
  const noticeRef = useRef(onNotice);
  useEffect(() => { noticeRef.current = onNotice; });

  useEffect(() => {
    if (wsReady) return;
    haveSnapshot.current = false;
    if (!pendingRef.current.size) return;
    for (const { onFail } of pendingRef.current.values()) onFail?.({ code: 'unconfirmed' });
    pendingRef.current.clear();
    setOverrides({});
    noticeRef.current?.(t('tasks.unconfirmed'), 'error');
  }, [wsReady]);

  const dropOverride = useCallback((taskId, requestId) => {
    setOverrides(prev => {
      if (!prev[taskId] || (requestId && prev[taskId].requestId !== requestId)) return prev;
      const next = { ...prev };
      delete next[taskId];
      return next;
    });
  }, []);

  const handleMessage = useCallback((msg) => {
    switch (msg.type) {
      case 'tasks':
        haveSnapshot.current = true;
        setState(prev => applyTaskMessage(prev, msg));
        return true;
      case 'task':
      case 'task_workers':
        setState(prev => applyTaskMessage(prev, msg));
        return true;
      case 'task_result':
      case 'task_fanout_result':
      case 'task_error': {
        setState(prev => applyTaskMessage(prev, msg));
        const pending = msg.requestId ? pendingRef.current.get(msg.requestId) : null;
        if (pending) pendingRef.current.delete(msg.requestId);
        const taskId = pending?.taskId || msg.taskId || msg.task?.id;
        if (taskId) dropOverride(taskId, msg.requestId);
        if (msg.type !== 'task_error') { pending?.onDone?.(msg.task ?? msg.parent); return true; }
        pending?.onFail?.(msg.error, msg.task);
        if (msg.error?.code === 'conflict' && msg.task) {
          noticeRef.current?.(t('tasks.conflictRefreshed', { id: msg.task.id, status: taskStatusLabel(msg.task.status) }), 'error');
        } else {
          const reason = taskErrorText(msg.error);
          noticeRef.current?.(pending?.kind ? t('tasks.actionFailed', { action: pending.kind, reason }) : t('tasks.boardActionFailed', { reason }), 'error');
        }
        return true;
      }
      case 'task_suggestions':
        setSuggestions(prev => {
          const cur = prev[msg.taskId];
          if (cur && cur.requestId !== msg.requestId) return prev;   // 不是最近一次请求的回执
          return { ...prev, [msg.taskId]: { requestId: msg.requestId, loading: false, sessions: msg.sessions || [], machines: msg.machines || [] } };
        });
        return true;
      case 'machine_suggestions':
        if (msg.requestId === machineReqRef.current) setMachineSuggestion({ requestId: msg.requestId, machines: msg.machines || [] });
        return true;
      default:
        return false;
    }
  }, [dropOverride]);

  /** 发一个带 requestId 的写请求；没连上时直接提示。kind 是失败提示里的动作名（调用方按当前语言取好的文字）。 */
  const request = useCallback((payload, { kind, taskId, onDone, onFail } = {}) => {
    const requestId = nextRequestId();
    if (!haveSnapshot.current || !send({ ...payload, requestId })) {
      noticeRef.current?.(t('tasks.notConnected'), 'error');
      return null;
    }
    pendingRef.current.set(requestId, { kind, taskId, onDone, onFail });
    return requestId;
  }, [send]);

  const refresh = useCallback(() => send({ type: 'list_tasks', filter: { includeDone: true } }), [send]);
  const getTask = useCallback((taskId) => send({ type: 'get_task', taskId }), [send]);

  const create = useCallback((fields, callbacks) => request({ type: 'create_task', ...fields }, { kind: t('tasks.actionCreate'), ...callbacks }), [request]);
  const fanout = (fields, callbacks) => request({ type: 'fanout_tasks', ...fields }, { kind: t('tasks.fanout'), ...callbacks });
  const spawnWorker = (taskId) => request({ type: 'spawn_worker', taskId }, { kind: t('tasks.spawnWorker'), taskId });

  const update = useCallback((task, patch, { kind = t('tasks.actionEdit'), ...callbacks } = {}) => request(
    { type: 'update_task', taskId: task.id, ifVersion: task.version, ...patch },
    { kind, taskId: task.id, ...callbacks }
  ), [request]);

  /** 拖列：乐观地先画到新列。 */
  const move = useCallback((task, status) => {
    const requestId = update(task, { status }, { kind: t('tasks.actionMove') });
    if (!requestId) return;
    setOverrides(prev => ({ ...prev, [task.id]: { status, requestId } }));
  }, [update]);

  /** 指派：target = {machineId, sessionId}（有认领者时就是交接）或 'auto'。callbacks：成了 onDone(新任务)，没成 onFail(原因)。 */
  const assign = useCallback((task, target, note, callbacks) => {
    const payload = { type: 'assign_task', taskId: task.id, ifVersion: task.version };
    if (target === 'auto') payload.auto = true;
    else { payload.machineId = target.machineId; payload.sessionId = target.sessionId; }
    if (note) payload.note = note;
    return request(payload, { kind: t(target === 'auto' ? 'tasks.actionAutoAssign' : 'tasks.actionAssign'), taskId: task.id, ...callbacks });
  }, [request]);

  const review = useCallback((task, verdict, note, callbacks) => {
    const payload = { type: 'review_task', taskId: task.id, verdict };
    if (note) payload.note = note;
    return request(payload, { kind: t(verdict === 'approve' ? 'tasks.actionApprove' : 'tasks.actionReject'), taskId: task.id, ...callbacks });
  }, [request]);

  const setWorker = useCallback((machineId, sessionId, on) => request(
    { type: 'set_task_worker', machineId, sessionId, on },
    { kind: t(on ? 'tasks.actionMarkWorker' : 'tasks.actionUnmarkWorker') }
  ), [request]);

  const suggest = useCallback((taskId) => {
    const requestId = nextRequestId();
    if (!send({ type: 'suggest_task', requestId, taskId })) return;
    setSuggestions(prev => ({ ...prev, [taskId]: { requestId, loading: true, sessions: [], machines: [] } }));
  }, [send]);

  /** 新建会话的推荐机器（purpose 固定 new_session）。没收到回复就什么也不改。 */
  const suggestMachines = useCallback((requirements) => {
    const requestId = nextRequestId();
    const payload = { type: 'suggest_machines', requestId, purpose: 'new_session' };
    if (requirements) payload.requirements = requirements;
    if (send(payload)) machineReqRef.current = requestId;
  }, [send]);

  const list = useMemo(() => Object.values(state.tasks).map(t => (
    overrides[t.id] ? { ...t, status: overrides[t.id].status, pending: true } : t
  )), [state.tasks, overrides]);

  const sessionsByKey = useMemo(() => {
    const map = new Map();
    for (const s of activeSessions || []) map.set(sessionKey(s.machineId, s.sessionId), s);
    return map;
  }, [activeSessions]);
  const findSession = useCallback((ref) => (ref ? sessionsByKey.get(sessionKey(ref.machineId, ref.sessionId)) || null : null), [sessionsByKey]);
  const labels = useMemo(() => distinctSessionTitles(activeSessions || [], true), [activeSessions]);
  const sessionLabel = useCallback((ref) => labels.get(sessionKey(ref.machineId, ref.sessionId)) ?? sessionRefLabel(null, ref), [labels]);

  const sessionTasks = useMemo(() => sessionTaskIds(list), [list]);
  const isWorker = useCallback((machineId, sessionId) => isTaskWorker(state.workers, machineId, sessionId), [state.workers]);
  const suggestedMachine = useMemo(() => topCandidate(machineSuggestion?.machines), [machineSuggestion]);

  return {
    available: state.loaded,
    list, workers: state.workers, sessionTasks, isWorker,
    suggestions, machineSuggestion, suggestedMachine,
    findSession, sessionLabel,
    handleMessage, refresh, getTask, create, fanout, spawnWorker, update, move, assign, review, setWorker, suggest, suggestMachines,
  };
}

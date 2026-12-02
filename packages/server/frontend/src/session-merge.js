// 多机会话列表的合并规则。桌面版（Dashboard.jsx）与手机版（src/mobile/useRelay.js）共用。
//
// 为什么不能直接 setSessions(msg.sessions)：relay 的 `active_sessions` 是**按机器**下发的，
// 每条消息只带一台机器的全量会话。整表替换会把其它机器的会话一起清空
// —— 2026-02-27 踩过一次，表现为「多台开发机只剩最后一条消息那台」。
// 所以合并必须以 machineId 为分区键：只替换这台机器的分区，别人的原样留着。
//
// `_optimistic` 是前端自己塞进去的占位（恢复历史会话时立刻显示「恢复中…」，
// 10 秒后自行清掉）。它没有对应的服务端记录，按 machineId 过滤会把它误删，
// 所以单独拎出来保留；服务端真的把它扫出来了（同 sessionId）就让位给真数据。
//
// 合并结果按 machineId 排好（同一台机器内保持开发机给的顺序），避免推送顺序改变基础列表。
// 未归类会话的展示层另按最近活动时间排序。

import { compareMachineId } from './machine-name.js';
import { isSameSession } from './session-key.js';
import { phaseFromRunning, phaseFromHook, phaseAfterFocus, applyDaemonPhase } from './pixel-office/sessionPhase';

// Wire snapshots contain JSON values, including nested git metadata. Compare every
// field so a new daemon field, or one removed by the relay, also reaches consumers.
function sameSnapshot(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && sameSnapshot(a[k], b[k]));
}

/**
 * 合并一条 `active_sessions` 到现有列表。
 * @param {object[]} prev      现有列表（含其它机器与本地乐观占位）
 * @param {object[]} incoming  这条消息里的会话（该机器的全量）
 * @param {string}   machineId 这条消息属于哪台机器
 * @returns {object[]} 合并后的新列表
 */
export function mergeSessionSnapshot(prev, incoming, machineId, project = s => s) {
  const list = prev || [];
  const previous = new Map(list.filter(s => s.machineId === machineId).map(s => [s.sessionId, s]));
  const serverSessions = (incoming || []).map(s => {
    const old = previous.get(s.sessionId);
    const next = project({ ...s, machineId }, old);
    return sameSnapshot(old, next) ? old : next;
  });
  const otherMachines = list.filter(s => s.machineId !== machineId && !s._optimistic);
  // 让位只看同一台机器：别的机器上恰好同名的会话不是它的真身，不能把它顶掉
  const optimistic = list.filter(
    s => s._optimistic && !(s.machineId === machineId && serverSessions.some(ss => ss.sessionId === s.sessionId))
  );
  // Array.prototype.sort 是稳定排序：同一台机器内的先后不变，乐观占位仍排在该机器的真数据之后
  const next = [...otherMachines, ...serverSessions, ...optimistic]
    .sort((a, b) => compareMachineId(a.machineId, b.machineId));
  return next.length === list.length && next.every((s, i) => s === list[i]) ? list : next;
}

export function mergeActiveSessions(prev, incoming, machineId) {
  return mergeSessionSnapshot(prev, incoming, machineId, (session, old) => {
    const snapshotRunning = !!session.isRunning;
    const phase = phaseFromRunning(old?.activityPhase, old?.snapshotRunning, snapshotRunning);
    return { ...session, snapshotRunning, activityPhase: applyDaemonPhase(phase, session.phase, snapshotRunning) };
  });
}

export function applySessionHook(list, hook) {
  // Some harnesses report a conversation UUID and the actual terminal name separately.
  const candidates = [hook.sessionId, hook.tmuxSession];
  if (hook.tmuxSession?.startsWith('cc-')) candidates.push(hook.tmuxSession.slice(3));
  for (const id of candidates) {
    if (!id) continue;
    const session = list.find(s => isSameSession(s, hook.machineId, id));
    if (!session) continue;
    const previous = session.activityPhase ?? (session.isRunning ? 'working' : 'idle');
    const running = hook.hookState ? hook.hookState === 'running' : !!session.isRunning;
    let phase = phaseFromHook(previous, hook);
    if (running !== !!session.isRunning) phase = phaseFromRunning(phase, !!session.isRunning, running);
    if (phase === previous && running === !!session.isRunning) return list;
    return list.map(s => s === session ? { ...s, activityPhase: phase, isRunning: running } : s);
  }
  return list;
}

export function focusSession(list, machineId, sessionId) {
  const session = list.find(s => isSameSession(s, machineId, sessionId));
  if (!session) return list;
  const phase = phaseAfterFocus(session.activityPhase);
  if (phase === session.activityPhase) return list;
  return list.map(s => s === session ? { ...s, activityPhase: phase } : s);
}

/**
 * 像素小镇要画的会话：relay 扫出来的活会话（权威）+ 本浏览器开着标签、但机器上已经没有的会话
 * （localStorage 里几天前的死标签，照旧画出来但标成离线，不假装它还活着）。
 * 去重必须带 machineId：两台机器上同名 tmux 是两个会话，按 sessionId 去重会吃掉其中一个。
 */
export function mergeTownSessions(activeSessions, openTerminals) {
  const key = (s) => `${s.machineId || 'local'}::${s.sessionId}`;
  const merged = [...activeSessions];
  const seen = new Set(merged.map(key));
  for (const t of openTerminals) {
    if (seen.has(key(t))) continue;
    merged.push({ ...t, offline: true });
    seen.add(key(t));
  }
  return merged;
}

/**
 * 按 machine_list 剔除已离线机器的会话。
 * 开发机下线时 relay 只重推 machine_list，不会再为它发一条空的 active_sessions ——
 * 只靠 mergeActiveSessions 的话，它的会话会一直挂在列表里，点开就是对离线机器发 open_terminal。
 * @param {object[]} list     现有会话列表
 * @param {object[]} machines machine_list 里的在线机器 [{ machineId }]
 * @returns {object[]} 没有可剔除的就原样返回（不触发重渲染）
 */
export function dropOfflineMachines(list, machines) {
  const online = new Set((machines || []).map(m => m.machineId));
  const kept = (list || []).filter(s => online.has(s.machineId));
  return kept.length === (list || []).length ? list : kept;
}

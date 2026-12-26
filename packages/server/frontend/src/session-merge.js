// 多机会话列表的合并规则。桌面版（Dashboard.jsx）与手机版（src/mobile/useRelay.js）共用。
//
// 为什么不能直接 setSessions(msg.sessions)：relay 的 `active_sessions` 是**按机器**下发的，
// 每条消息只带一台机器的全量会话。整表替换会把其它机器的会话一起清空
// —— 2026-02-27 踩过一次，表现为「多台开发机只剩最后一条消息那台」。
// 所以合并必须以 machineId 为分区键：只替换这台机器的分区，别人的原样留着。
//
// 合并结果按 machineId 排好（同一台机器内保持开发机给的顺序），避免推送顺序改变基础列表。
// 未归类会话的展示层另按最近活动时间排序。

import { compareMachineId } from './machine-name.js';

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
 * @param {object[]} prev      现有列表（含其它机器）
 * @param {object[]} incoming  这条消息里的会话（该机器的全量）
 * @param {string}   machineId 这条消息属于哪台机器
 * @returns {object[]} 合并后的新列表
 */
export function mergeActiveSessions(prev, incoming, machineId) {
  const list = prev || [];
  const previous = new Map(list.filter(s => s.machineId === machineId).map(s => [s.sessionId, s]));
  const serverSessions = (incoming || []).map(s => {
    const old = previous.get(s.sessionId);
    const next = { ...s, machineId };
    return sameSnapshot(old, next) ? old : next;
  });
  const otherMachines = list.filter(s => s.machineId !== machineId);
  const next = [...otherMachines, ...serverSessions]
    .sort((a, b) => compareMachineId(a.machineId, b.machineId));
  return next.length === list.length && next.every((s, i) => s === list[i]) ? list : next;
}

/**
 * 会话改名成功（session_renamed）：列表里那一行当场换成新名，不等随后的 active_sessions。
 * 等的话，中间这一下点它会按旧名打开终端 —— 开发机上已经没有旧名了，会新建一个同名的空会话。
 * 显示着 agent 标题的也一起去掉：人刚起的名字优先，留着的话这一下会闪回原来的标题。
 */
export function renameListedSession(list, machineId, oldSessionId, newSessionId) {
  return list.map(s => {
    if (s.machineId !== machineId || s.sessionId !== oldSessionId) return s;
    const { title: _title, titleSource: _source, ...row } = s;
    return { ...row, sessionId: newSessionId };
  });
}

/**
 * 像素小镇要画的会话：relay 扫出来的活会话（权威）+ 本浏览器开着标签、但机器上已经没有的会话
 * （localStorage 里几天前的死标签，照旧画出来但标成离线，不假装它还活着）。
 * 去重必须带 machineId：两台机器上同名会话 是两个会话，按 sessionId 去重会吃掉其中一个。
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
 * 开发机不在线、或者连上了还没报来会话时，它原来的会话在列表里留这么久。relay 或开发机重启时，页面先连上、开发机晚一两秒才回来：
 * 当场摘掉的话整个列表清空又回来，滚动位置也没了。这段时间里发不了东西（没有报过会话，见 composer-session.ts）。
 */
export const AWAY_AFTER_MS = 5000;

/**
 * 页面看到的会话列表。
 * @typedef {{ machineId: string, sessionId: string }} Row
 * @typedef {{ sessions: any[], reported: ReadonlySet<string>, away: readonly string[] }} SessionList
 *   reported：在这条连接上报过会话、之后也没有离线的开发机。断线时清空，列表留着给人看
 *   away：等不到它的会话列表、会话已经摘掉的开发机，报过来为止
 */

/** @type {SessionList} */
export const EMPTY_LIST = { sessions: [], reported: new Set(), away: [] };

/** 去掉一些；没有要去掉的就还是原来那份 */
const without = (items, gone) => items.some(gone) ? items.filter(item => !gone(item)) : items;

/** 开发机报来了它的全部会话 */
export function withReport(list, machineId, sessions) {
  const merged = mergeActiveSessions(list.sessions, sessions, machineId);
  if (!list.reported.has(machineId)) return { sessions: merged, reported: new Set(list.reported).add(machineId), away: without(list.away, id => id === machineId) };
  return merged === list.sessions ? list : { ...list, sessions: merged };
}

/**
 * 来了新的 machine_list：不在里面的要重新报过才算数，它的会话先留着。
 * removed：管理员从 Hare 里移除了的开发机，不会回来了，会话和「不在线」那一句当场摘掉。旧 relay 不带
 */
export function withOnline(list, machines, removed = []) {
  const online = new Set(machines.map(m => m.machineId));
  const heard = [...list.reported], still = without(heard, id => !online.has(id));
  const sessions = without(list.sessions, s => removed.includes(s.machineId));
  const away = without(list.away, id => removed.includes(id));
  return still === heard && sessions === list.sessions && away === list.away ? list
    : { sessions, reported: still === heard ? list.reported : new Set(still), away };
}

/** 等了 AWAY_AFTER_MS 还没报过来。relay 不会替它发一条空的 active_sessions，会话要在这里摘掉 */
export function withoutMachine(list, machineId) {
  const sessions = without(list.sessions, s => s.machineId === machineId);
  return sessions === list.sessions ? list : { ...list, sessions, away: [...list.away, machineId] };
}

// 同一条 ws 消息会派发给多个监听者（Dashboard / 每个终端面板 / 目录浏览），
// 它们拿到的是同一个 MessageEvent 对象。按事件对象记住解析结果，
// 开着 N 个终端时每条 pty_data 只 JSON.parse 一次，而不是 N+1 次。
import { applySessionDelta } from '../../../../lib/session-delta.mts';

const parsed = new WeakMap();
const machinesBySocket = new WeakMap();

/** 解析 ws 消息；非 JSON 帧返回 null。 */
export function parseWsMessage(e) {
  if (parsed.has(e)) return parsed.get(e);
  let msg = null;
  try { msg = JSON.parse(e.data); } catch { /* 非 JSON 帧 */ }
  // All page listeners, including pending launches, consume the same snapshot.
  // Keep the wire base separate from React's optimistic rows and hook lamp updates.
  const socket = e.target;
  if (socket && msg?.type === 'active_sessions') {
    if (!machinesBySocket.has(socket)) machinesBySocket.set(socket, new Map());
    machinesBySocket.get(socket).set(msg.machineId, msg.sessions);
  } else if (msg?.type === 'active_sessions_delta') {
    const machines = machinesBySocket.get(socket);
    const previous = machines?.get(msg.machineId);
    const sessions = previous && applySessionDelta(previous, msg);
    if (sessions) {
      machines.set(msg.machineId, sessions);
      msg = { type: 'active_sessions', machineId: msg.machineId, sessions };
    } else msg = null;
  } else if (msg?.type === 'session_list_current') {
    const machines = machinesBySocket.get(socket);
    if (Array.isArray(msg.machines) && msg.machines.every(id => machines?.has(id))) {
      const sessions = msg.machines.flatMap(machineId => machines.get(machineId).map(s => ({ ...s, machineId })));
      msg = { type: 'session_list', sessions };
    } else msg = null;
  } else if (msg?.type === 'machine_list' && machinesBySocket.has(socket)) {
    const machines = machinesBySocket.get(socket);
    const online = new Set(msg.machines.map(m => m.machineId));
    for (const id of machines.keys()) if (!online.has(id)) machines.delete(id);
  }
  parsed.set(e, msg);
  return msg;
}

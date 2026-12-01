import { test, expect } from 'vitest';
import { parseWsMessage } from '../src/ws-message.js';

test('同一个事件对象只解析一次，各监听者拿到同一个结果对象', () => {
  const e = new MessageEvent('message', { data: JSON.stringify({ type: 'pty_data', sessionId: 's' }) });
  const a = parseWsMessage(e);
  const b = parseWsMessage(e);
  expect(a).toEqual({ type: 'pty_data', sessionId: 's' });
  expect(b).toBe(a);
});

test('非 JSON 帧返回 null，也只尝试一次', () => {
  const e = new MessageEvent('message', { data: 'not json' });
  expect(parseWsMessage(e)).toBeNull();
  expect(parseWsMessage(e)).toBeNull();
});

test('不同事件各自解析', () => {
  const e1 = new MessageEvent('message', { data: '{"n":1}' });
  const e2 = new MessageEvent('message', { data: '{"n":2}' });
  expect(parseWsMessage(e1).n).toBe(1);
  expect(parseWsMessage(e2).n).toBe(2);
});

test('negotiated session updates preserve row order, isolate sockets and expand once for all listeners', () => {
  const socket = new EventTarget();
  const read = (target, data) => {
    const event = new MessageEvent('message', { data: JSON.stringify(data) });
    target.dispatchEvent(event);
    return parseWsMessage(event);
  };
  const snapshot = { type: 'active_sessions', machineId: 'workbox', sessions: [{ sessionId: 'one' }, { sessionId: 'two' }] };
  const delta = { type: 'active_sessions_delta', machineId: 'workbox', length: 2, changes: [[1, { sessionId: 'two', isRunning: true }]] };
  read(socket, snapshot);
  expect(read(socket, delta)).toEqual({ ...snapshot, sessions: [snapshot.sessions[0], delta.changes[0][1]] });
  read(socket, { ...snapshot, machineId: 'laptop-a', sessions: [snapshot.sessions[0]] });
  expect(read(socket, { type: 'session_list_current', machines: ['laptop-a', 'workbox'] })).toEqual({
    type: 'session_list', sessions: [
      { sessionId: 'one', machineId: 'laptop-a' }, { sessionId: 'one', machineId: 'workbox' },
      { sessionId: 'two', isRunning: true, machineId: 'workbox' },
    ],
  });
  expect(read(new EventTarget(), delta)).toBeNull();
  read(socket, { type: 'machine_list', machines: [] });
  expect(read(socket, delta)).toBeNull();
});

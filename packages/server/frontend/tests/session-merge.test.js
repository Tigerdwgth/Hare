// 多机会话列表合并。桌面版与手机版共用这一份规则，所以它一旦错，两个端一起错。
//
// 2026-02-27 的事故：收到一条 active_sessions 就整表替换，结果多台开发机只剩最后
// 一条消息那台的会话。这里用「回归见证」把那个错法也写进来，证明用例真的抓得住。

import { describe, test, expect } from 'vitest';
import { mergeActiveSessions, dropOfflineMachines, applySessionHook, focusSession, mergeTownSessions } from '../src/session-merge.js';
import { renameOpenTerminals } from '../src/session-key.js';

const sess = (sessionId, machineId, extra = {}) => ({ sessionId, machineId, ...extra });

describe('mergeActiveSessions', () => {
  test('快照复用内容相同的行；嵌套字段变动、字段消失和重新排序都生效', () => {
    const git = { branch: 'main', root: '/work' };
    const snapshot = [sess('a', 'workbox', { git }), sess('b', 'workbox', { tool: 'bash' })];
    const prev = mergeActiveSessions([], snapshot, 'workbox');
    expect(mergeActiveSessions(prev, JSON.parse(JSON.stringify(snapshot)), 'workbox')).toBe(prev);
    const next = mergeActiveSessions(prev, [
      { sessionId: 'b' }, { sessionId: 'a', git: { root: '/work', branch: 'main' } },
    ], 'workbox');
    expect(next[0]).toEqual(sess('b', 'workbox', { activityPhase: 'idle', snapshotRunning: false }));
    expect(next[1]).toBe(prev[0]);
    const changed = mergeActiveSessions(next, [{ sessionId: 'a', git: { ...git, branch: 'topic' } }], 'workbox');
    expect(changed[0].git.branch).toBe('topic');
  });
  test('只替换这条消息那台机器的分区，别的机器原样留着', () => {
    const prev = [sess('a', 'workbox'), sess('b', 'gpubox1')];
    const next = mergeActiveSessions(prev, [{ sessionId: 'c' }], 'workbox');
    expect(next.map(s => s.sessionId).sort()).toEqual(['b', 'c']);
    expect(next.find(s => s.sessionId === 'b').machineId).toBe('gpubox1');
  });

  test('回归见证：整表替换会丢掉其它机器的会话', () => {
    // 这是 2026-02-27 的错法，留在这里证明上面那条不是碰巧过的
    const prev = [sess('a', 'workbox'), sess('b', 'gpubox1')];
    const wrong = (incoming, mid) => (incoming || []).map(s => ({ ...s, machineId: mid }));
    expect(wrong([{ sessionId: 'c' }], 'workbox').map(s => s.sessionId)).toEqual(['c']);
    expect(mergeActiveSessions(prev, [{ sessionId: 'c' }], 'workbox')).toHaveLength(2);
  });

  test('结果按 machineId 排：刚推送的机器不会被挪到末尾，同机器内保持开发机给的顺序', () => {
    const prev = [sess('a1', 'edgebox'), sess('g1', 'gpu-b'), sess('m1', 'workbox')];
    const next = mergeActiveSessions(prev, [{ sessionId: 'g2' }, { sessionId: 'g1' }], 'gpu-b');
    expect(next.map(s => `${s.machineId}/${s.sessionId}`)).toEqual(['edgebox/a1', 'gpu-b/g2', 'gpu-b/g1', 'workbox/m1']);
  });

  test('这台机器上一轮的会话被这一轮全量覆盖（关掉的会话要消失）', () => {
    const prev = [sess('a', 'workbox'), sess('b', 'workbox')];
    const next = mergeActiveSessions(prev, [{ sessionId: 'a' }], 'workbox');
    expect(next.map(s => s.sessionId)).toEqual(['a']);
  });

  test('每条会话都被盖上 machineId（消息里的会话不带这个字段）', () => {
    const next = mergeActiveSessions([], [{ sessionId: 'a' }, { sessionId: 'b' }], 'edgebox');
    expect(next.every(s => s.machineId === 'edgebox')).toBe(true);
  });

  test('本地乐观占位保留 —— 它没有对应的服务端记录，按机器过滤会误删', () => {
    const prev = [sess('restoring', 'workbox', { _optimistic: true })];
    const next = mergeActiveSessions(prev, [], 'workbox');
    expect(next.map(s => s.sessionId)).toEqual(['restoring']);
  });

  test('服务端真的扫出来了，占位就让位给真数据（不留重复行）', () => {
    const prev = [sess('restoring', 'workbox', { _optimistic: true })];
    const next = mergeActiveSessions(prev, [{ sessionId: 'restoring', cwd: '/work' }], 'workbox');
    expect(next).toHaveLength(1);
    expect(next[0]._optimistic).toBeUndefined();
    expect(next[0].cwd).toBe('/work');
  });

  test('占位属于哪台机器都保留 —— 按 machineId 过滤那一步不能把它捎走', () => {
    const prev = [sess('restoring', 'gpubox1', { _optimistic: true })];
    const next = mergeActiveSessions(prev, [{ sessionId: 'x' }], 'workbox');
    expect(next.map(s => s.sessionId).sort()).toEqual(['restoring', 'x']);
  });

  test('别的机器上恰好同名的会话扫出来了，这台机器的占位不让位', () => {
    // 让位只看同一台机器：mA 上真有个 restoring，不代表 mB 上那个恢复中的会话已经起来了
    const prev = [sess('restoring', 'mB', { _optimistic: true })];
    const next = mergeActiveSessions(prev, [{ sessionId: 'restoring' }], 'mA');
    expect(next.map(s => `${s.machineId}:${s.sessionId}:${!!s._optimistic}`).sort())
      .toEqual(['mA:restoring:false', 'mB:restoring:true']);
  });

  test('空消息 / 空历史都不炸', () => {
    expect(mergeActiveSessions(undefined, undefined, 'workbox')).toEqual([]);
    expect(mergeActiveSessions([], null, 'workbox')).toEqual([]);
  });

  test('不就地改传进来的数组与对象', () => {
    const incoming = [{ sessionId: 'a' }];
    const prev = [sess('b', 'gpubox1')];
    mergeActiveSessions(prev, incoming, 'workbox');
    expect(incoming[0].machineId).toBeUndefined();
    expect(prev).toHaveLength(1);
  });
});

describe('dropOfflineMachines', () => {
  test('machine_list 里没有的机器整片摘掉，别的原样留着', () => {
    const list = [sess('a1', 'mA'), sess('b1', 'mB'), sess('a2', 'mA')];
    expect(dropOfflineMachines(list, [{ machineId: 'mA' }])).toEqual([sess('a1', 'mA'), sess('a2', 'mA')]);
  });

  test('没有可摘的就返回原数组（setState 不触发重渲染）', () => {
    const list = [sess('a1', 'mA')];
    expect(dropOfflineMachines(list, [{ machineId: 'mA' }, { machineId: 'mB' }])).toBe(list);
  });
});

describe('renameOpenTerminals', () => {
  const tab = (machineId, sessionId, command) => ({ machineId, sessionId, cwd: '/w', command });

  test('只换这台机器上的那个标签，命令里的旧名一起换', () => {
    const list = [tab('mA', 'old', ['claude', '--resume', 'old']), tab('mB', 'old', ['bash'])];
    expect(renameOpenTerminals(list, 'mA', 'old', 'new')).toEqual([
      tab('mA', 'new', ['claude', '--resume', 'new']),
      tab('mB', 'old', ['bash']),
    ]);
  });

  test('没开着这个会话、或新旧同名时原样返回', () => {
    const list = [tab('mA', 'x', ['bash'])];
    expect(renameOpenTerminals(list, 'mA', 'old', 'new')).toBe(list);
    expect(renameOpenTerminals(list, 'mA', 'x', 'x')).toBe(list);
  });
});

describe('applySessionHook（hook 事件乐观点灯）', () => {
  const runningHook = (list, machineId, sessionId, running) =>
    applySessionHook(list, { machineId, sessionId, hookState: running ? 'running' : 'done' });
  test('只改这台机器上的那个会话', () => {
    const list = [sess('main', 'mA'), sess('main', 'mB')];
    const next = runningHook(list, 'mB', 'main', true);
    expect(next.map(s => `${s.machineId}:${!!s.isRunning}`)).toEqual(['mA:false', 'mB:true']);
    expect(next[0]).toBe(list[0]);
  });

  test('灯已经是这个颜色、或列表里没有这个会话：原样返回，不触发重渲染', () => {
    // hook 事件每次工具调用都发一条，绝大多数是「已经在跑又报一次在跑」或 UUID 对不上列表
    const list = [sess('main', 'mA', { isRunning: true }), sess('idle', 'mA')];
    expect(runningHook(list, 'mA', 'main', true)).toBe(list);
    expect(runningHook(list, 'mA', 'idle', false)).toBe(list);
    expect(runningHook(list, 'mA', '0a1b2c3d-uuid', true)).toBe(list);
  });

  test('folder status follows snapshot, hook and per-session focus transitions', () => {
    const snapshot = (list, machineId, phase) => mergeActiveSessions(list,
      [{ sessionId: 'main', isRunning: phase === 'running', phase }], machineId);
    let list = snapshot([], 'workbox', 'idle');
    list = snapshot(list, 'laptop-a', 'waiting');
    const phase = (mid) => list.find(s => s.machineId === mid).activityPhase;
    expect(phase('laptop-a')).toBe('permission');
    list = applySessionHook(list, { machineId: 'workbox', tmuxSession: 'cc-main', sessionId: 'conversation',
      hookEvent: 'UserPromptSubmit', hookState: 'running' });
    expect(phase('workbox')).toBe('working');
    list = snapshot(list, 'workbox', 'idle'); // First poll still predates the prompt.
    expect(phase('workbox')).toBe('working');
    list = snapshot(list, 'workbox', 'running');
    list = snapshot(list, 'workbox', 'idle');
    list = snapshot(list, 'laptop-a', 'idle');
    expect(phase('workbox')).toBe('done');
    expect(phase('laptop-a')).toBe('done');
    list = focusSession(list, 'workbox', 'main');
    list = snapshot(list, 'workbox', 'idle');
    expect(phase('workbox')).toBe('idle');
    expect(phase('laptop-a')).toBe('done');
    list = applySessionHook(list, { machineId: 'workbox', sessionId: 'main', hookEvent: 'PermissionRequest' });
    expect(phase('workbox')).toBe('permission');
    expect(focusSession(list, 'workbox', 'main')).toBe(list);
  });
});

describe('mergeTownSessions（像素小镇的会话）', () => {
  test('开着标签但机器上已经没有的会话补进来并标离线；同名不同机不去重', () => {
    const active = [sess('main', 'mA')];
    const open = [{ machineId: 'mA', sessionId: 'main', cwd: '/a' }, { machineId: 'mB', sessionId: 'main', cwd: '/b' }];
    expect(mergeTownSessions(active, open)).toEqual([
      sess('main', 'mA'),
      { machineId: 'mB', sessionId: 'main', cwd: '/b', offline: true },
    ]);
  });
});

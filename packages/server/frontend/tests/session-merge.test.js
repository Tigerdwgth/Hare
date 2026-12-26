// 多机会话列表合并。桌面版与手机版共用这一份规则，所以它一旦错，两个端一起错。
//
// 2026-02-27 的事故：收到一条 active_sessions 就整表替换，结果多台开发机只剩最后
// 一条消息那台的会话。这里用「回归见证」把那个错法也写进来，证明用例真的抓得住。

import { describe, test, expect } from 'vitest';
import { EMPTY_LIST, renameListedSession, mergeActiveSessions, mergeTownSessions, withOnline, withReport, withoutMachine } from '../src/session-merge.js';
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
    expect(next[0]).toEqual(sess('b', 'workbox'));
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

  test('空消息与空列表', () => {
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

describe('开发机离线（withReport / withOnline / withoutMachine）', () => {
  const both = withReport(withReport(EMPTY_LIST, 'mA', [{ sessionId: 'a1' }, { sessionId: 'a2' }]), 'mB', [{ sessionId: 'b1' }]);

  test('不在 machine_list 里了：它要重新报过才算数，会话先留着；等够了还没回来才摘掉，别的机器原样留着', () => {
    const waiting = withOnline(both, [{ machineId: 'mA' }]);
    expect([...waiting.reported]).toEqual(['mA']);
    expect(waiting.sessions).toBe(both.sessions);
    const gone = withoutMachine(waiting, 'mB');
    expect(gone.sessions).toEqual([sess('a1', 'mA'), sess('a2', 'mA')]);
    expect([waiting.away, gone.away]).toEqual([[], ['mB']]);
    const connected = withOnline(gone, [{ machineId: 'mA' }, { machineId: 'mB' }]);
    expect(connected.away).toEqual(['mB']);   // 连上了，会话还没报来
    const back = withReport(connected, 'mB', [{ sessionId: 'b2' }]);
    expect([back.sessions.map(s => s.sessionId), back.away]).toEqual([['a1', 'a2', 'b2'], []]);
    expect(withReport(connected, 'mB', []).away).toEqual([]);
  });

  test('从 Hare 里移除了的开发机：会话和「不在线」都不留；重新装机后照常', () => {
    const removed = withOnline(both, [{ machineId: 'mA' }], ['mB']);
    expect([removed.sessions, removed.away]).toEqual([[sess('a1', 'mA'), sess('a2', 'mA')], []]);
    expect(withOnline(withoutMachine(both, 'mB'), [{ machineId: 'mA' }], ['mB']).away).toEqual([]);
    expect(withReport(removed, 'mB', [{ sessionId: 'b1' }]).sessions).toEqual(both.sessions);
  });

  test('没有变化就返回原来那份（setState 不触发重渲染）', () => {
    expect(withOnline(both, [{ machineId: 'mA' }, { machineId: 'mB' }])).toBe(both);
    expect(withoutMachine(both, 'mC')).toBe(both);   // 没列过它的会话，也就没有什么看不到
    expect(withReport(both, 'mB', [{ sessionId: 'b1' }])).toBe(both);
    expect(withReport(both, 'mB', [{ sessionId: 'b2' }]).reported).toBe(both.reported);
    expect(withOnline(both, [{ machineId: 'mA' }]).sessions).toBe(both.sessions);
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

test('跨端已读快照保留已完成阶段和其他开发机的同名会话', () => {
  const completion = { sessionId: 'review', statusPhase: 'done', completionId: 'turn-2', completionUnread: true };
  let list = mergeActiveSessions([], [completion], 'workbox');
  list = mergeActiveSessions(list, [completion], 'laptop-a');
  list = mergeActiveSessions(list, [{ ...completion, completionUnread: false }], 'workbox');
  expect(list.map(s => [s.machineId, s.statusPhase, s.completionUnread])).toEqual([
    ['laptop-a', 'done', true], ['workbox', 'done', false],
  ]);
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

test('改名只换那台机器上的那一行，其余原样', () => {
  const list = [{ machineId: 'workbox', sessionId: 'old', cwd: '/a' }, { machineId: 'laptop-a', sessionId: 'old' }, { machineId: 'workbox', sessionId: 'x' }];
  const next = renameListedSession(list, 'workbox', 'old', 'new');
  expect(next).toEqual([{ machineId: 'workbox', sessionId: 'new', cwd: '/a' }, { machineId: 'laptop-a', sessionId: 'old' }, { machineId: 'workbox', sessionId: 'x' }]);
  expect(next[1]).toBe(list[1]);
});

test('改名后那一行不再带着原来的标题：人刚起的名字优先，不等开发机的下一份列表', () => {
  const row = { machineId: 'workbox', sessionId: 'new-claude-1', cwd: '/a', title: 'Fix login', titleSource: 'auto', agentTitle: 'Fix login' };
  expect(renameListedSession([row], 'workbox', 'new-claude-1', 'api')).toEqual([{ machineId: 'workbox', sessionId: 'api', cwd: '/a', agentTitle: 'Fix login' }]);
});

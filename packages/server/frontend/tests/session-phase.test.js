import { describe, test, expect } from 'vitest';
import { rosterRank, sortRoster } from '../src/pixel-office/sessionPhase';

describe('会话列表排序', () => {
  const e = (key, phase, offline = false, label = key, machine = 'm') => ({ key, label, machine, phase, offline });

  test('等你确认 → 干完了 → 工作中 → 空闲 → 离线', () => {
    const sorted = sortRoster([
      e('a', 'idle'), e('b', 'working'), e('c', 'done', true), e('d', 'done'), e('e', 'permission'), e('f', 'question'),
    ]);
    expect(sorted.map((x) => x.key)).toEqual(['e', 'f', 'd', 'b', 'a', 'c']);
    expect(rosterRank('done', true)).toBe(5);
  });

  test('同档按名字、再按机器排，与输入顺序无关（列表不会随刷新抖动）', () => {
    const items = [e('1', 'idle', false, 'zeta', 'm1'), e('2', 'idle', false, 'alpha', 'm2'), e('3', 'idle', false, 'alpha', 'm1')];
    const a = sortRoster(items).map((x) => x.key);
    const b = sortRoster([...items].reverse()).map((x) => x.key);
    expect(a).toEqual(['3', '2', '1']);
    expect(b).toEqual(a);
  });
});

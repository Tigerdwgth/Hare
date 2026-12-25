// 终端上方那条标签的排列规则（src/session-tab-order.ts）：拖到哪儿算第几个、挪位、重名的靠什么分清。
import { describe, expect, test } from 'vitest';
import { clampDrag, dropIndex, moveTab, tabHints, type Slot } from '../src/session-tab-order';

const ref = (sessionId: string, machineId = 'workbox') => ({ machineId, sessionId });
const ids = (tabs: { sessionId: string }[]) => tabs.map(tab => tab.sessionId).join('');
const row = [...'abcd'].map(id => ref(id));

describe('moveTab', () => {
  test('往后、往前挪，数的是挪完之后的位置；越界按两头算', () => {
    expect(ids(moveTab(row, 'workbox::a', 2))).toBe('bcad');
    expect(ids(moveTab(row, 'workbox::d', 0))).toBe('dabc');
    expect(ids(moveTab(row, 'workbox::b', 99))).toBe('acdb');
    expect(ids(row)).toBe('abcd');
  });

  test('位置没变、标签不在了：原样返回；另一台机器上的同名会话不算', () => {
    expect(moveTab(row, 'workbox::b', 1)).toBe(row);
    expect(moveTab(row, 'laptop-a::b', 3)).toBe(row);
    const twins = [ref('main'), ref('main', 'laptop-a'), ref('x')];
    expect(moveTab(twins, 'laptop-a::main', 0).map(tab => tab.machineId)).toEqual(['laptop-a', 'workbox', 'workbox']);
  });
});

describe('拖动', () => {
  const slots: Slot[] = [0, 100, 200, 300].map(left => ({ left, width: 100 }));

  test('前沿过了邻居的中线才换位', () => {
    expect([0, 49, 51, 149, 151, 900].map(dx => dropIndex(slots, 1, dx))).toEqual([1, 1, 2, 2, 3, 3]);
    expect([-49, -51, -900].map(dx => dropIndex(slots, 1, dx))).toEqual([1, 0, 0]);
    expect(dropIndex(slots, 3, -251)).toBe(0);
    expect(dropIndex([slots[0]], 0, 500)).toBe(0);
  });

  test('拖不出两头', () => {
    expect(clampDrag(slots, 1, -500)).toBe(-100);
    expect(clampDrag(slots, 1, 60)).toBe(60);
    expect(clampDrag(slots, 1, 5000)).toBe(200);
  });
});

test('重名的标签标出机器短名，同一台机器上的再加会话名末尾；不重名的什么也不加', () => {
  const tab = (title: string, sessionId: string, machineId = 'workbox.example.com') => ({ title, sessionId, machineId });
  expect(tabHints([tab('api', 'api'), tab('web', 'web')])).toEqual(['', '']);
  expect(tabHints([tab('main', 'main'), tab('main', 'main', 'laptop-a'), tab('web', 'web')])).toEqual(['workbox', 'laptop-a', '']);
  expect(tabHints([tab('demo', 'new-claude-1766490001234'), tab('demo', 'new-codex-1766490005678'), tab('demo', 'demo', 'laptop-a')]))
    .toEqual(['workbox 1234', 'workbox 5678', 'laptop-a']);
  // 显示着 agent 标题、名字是人起的：末尾可能一样，写整个
  expect(tabHints([tab('Plan', 'api-server'), tab('Plan', 'web-server')])).toEqual(['workbox api-server', 'workbox web-server']);
});

import { shortMachineId } from './machine-name';
import { sessionKey } from './session-key';
import { stripSessionPrefix } from './session-list-utils';

// 终端上方那条标签的排列规则（SessionTabStrip.tsx）。纯函数，测试在 tests/session-tab-order.test.ts。

interface Ref { machineId: string; sessionId: string }
/** 一个标签在标签条内容里的位置，拖动开始时量一次 */
export interface Slot { left: number; width: number }

/** 把 key 那个标签挪到第 to 个（数的是挪完之后的位置）。没有它、或位置没变时原样返回。 */
export function moveTab<T extends Ref>(tabs: T[], key: string, to: number): T[] {
  const from = tabs.findIndex(tab => sessionKey(tab.machineId, tab.sessionId) === key);
  const at = Math.max(0, Math.min(to, tabs.length - 1));
  if (from < 0 || from === at) return tabs;
  const next = tabs.filter((_, i) => i !== from);
  next.splice(at, 0, tabs[from]);
  return next;
}

/** 拖动的标签最远拖到两头，不会把标签条越撑越长。 */
export function clampDrag(slots: Slot[], from: number, dx: number): number {
  const first = slots[0], last = slots[slots.length - 1], own = slots[from];
  return Math.max(first.left - own.left, Math.min(dx, last.left + last.width - own.left - own.width));
}

/** 第 from 个标签拖了 dx 之后该落在第几个：前沿过了邻居的中线就换位（和浏览器一样）。 */
export function dropIndex(slots: Slot[], from: number, dx: number): number {
  const middle = (i: number) => slots[i].left + slots[i].width / 2;
  const left = slots[from].left + dx, right = left + slots[from].width;
  let to = from;
  while (to < slots.length - 1 && right > middle(to + 1)) to++;
  if (to > from) return to;
  while (to > 0 && left < middle(to - 1)) to--;
  return to;
}

/**
 * 名字一样的标签靠什么分清：标出机器短名；同一台机器上的（比如同一个目录里开了两个 agent）再加会话名的末尾四位。
 * 名字独一份的是空串。
 */
export function tabHints(tabs: readonly (Ref & { title: string })[]): string[] {
  const count = (of: (tab: Ref & { title: string }) => string) => {
    const seen = new Map<string, number>();
    for (const tab of tabs) seen.set(of(tab), (seen.get(of(tab)) ?? 0) + 1);
    return (tab: Ref & { title: string }) => seen.get(of(tab))!;
  };
  const onMachine = (tab: Ref & { title: string }) => JSON.stringify([tab.title, shortMachineId(tab.machineId)]);
  const sameTitle = count(tab => tab.title), sameMachine = count(onMachine);
  return tabs.map(tab => {
    if (sameTitle(tab) < 2) return '';
    const machine = shortMachineId(tab.machineId);
    return sameMachine(tab) < 2 ? machine : `${machine} ${stripSessionPrefix(tab.sessionId).slice(-4)}`;
  });
}

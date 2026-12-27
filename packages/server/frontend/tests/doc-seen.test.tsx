// 上次看过之后改了哪几段（docs/project-docs.md）：指纹怎么比、本机留多少，和真的正文各段各有指纹。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, expect, test } from 'vitest';
import MarkdownDoc from '../src/docs/MarkdownDoc';
import { hasNews, newUnits, readSeen, writeSeen } from '../src/docs/doc-seen';
import { SEEN_PREFIX, clearSignedInState } from '../src/machine-prefs';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(() => localStorage.clear());

test('只有新出现的算改过：挪动不算，两段一样的只多出来的那段算', () => {
  expect(newUnits(['a', 'b', 'c'], ['a', 'x', 'b', 'c'])).toEqual([1]);
  expect(newUnits(['a', 'b', 'c'], ['c', 'a', 'b'])).toEqual([]);
  expect(newUnits(['a', 'b'], ['a', 'a', 'b'])).toEqual([1]);
  expect(newUnits(['a', 'b', 'c'], ['a', 'c'])).toEqual([]);
  expect(newUnits([], ['a', 'b'])).toEqual([0, 1]);
});

test('留最近 100 篇，机器和路径分开记，退出登录清掉', () => {
  const now = Date.now;
  let at = 1000;
  Date.now = () => ++at;
  try { for (let i = 0; i < 103; i++) writeSeen('workbox', `/w/${i}.md`, 50, ['a', 'b']); } finally { Date.now = now; }
  expect(Object.keys(localStorage).filter(key => key.startsWith(SEEN_PREFIX))).toHaveLength(100);
  expect([readSeen('workbox', '/w/2.md'), readSeen('laptop-a', '/w/5.md')]).toEqual([null, null]);
  expect(readSeen('workbox', '/w/3.md')).toEqual({ mtime: 50, units: ['a', 'b'] });
  expect([hasNews('workbox', '/w/3.md', 50), hasNews('workbox', '/w/3.md', 51), hasNews('workbox', '/w/没看过.md', 51)]).toEqual([false, true, false]);
  writeSeen('workbox', '/w/长.md', 60, Array.from({ length: 2001 }, String));
  expect([readSeen('workbox', '/w/长.md')!.units, hasNews('workbox', '/w/长.md', 61)]).toEqual([[], true]);
  clearSignedInState();
  expect(localStorage.length).toBe(0);
});

function unitsOf(content: string) {
  const host = document.createElement('div'), root = createRoot(host);
  act(() => root.render(<MarkdownDoc content={content} docPath="/w/a.md" onNavigate={() => {}} loadAsset={async () => ''} />));
  const units = [...host.querySelectorAll<HTMLElement>('[data-p]')].map(el => [el.tagName, el.dataset.p!]);
  act(() => root.unmount());
  return units;
}

test('段落、标题、每个列表项、每行表格、代码块各有指纹；改里层的列表项不牵连外层', () => {
  const text = '# 标题\n\n一段 **话**。\n\n- 外\n  - 里\n- 二\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```js\nlet x\n```\n\n```mermaid\ngraph TD\n```\n';
  const before = unitsOf(text);
  expect(before.map(([tag]) => tag)).toEqual(['H1', 'P', 'LI', 'LI', 'LI', 'TR', 'TR', 'PRE', 'DIV']);
  const changed = (next: string) => newUnits(before.map(([, unit]) => unit), unitsOf(next).map(([, unit]) => unit));
  expect(changed(text.replace('  - 里', '  - 里面'))).toEqual([3]);
  expect(changed(text.replace('| 2 |', '| 3 |'))).toEqual([6]);
  expect(changed(text.replace('let x', 'let y'))).toEqual([7]);
  expect(changed(text.replace('一段 **话**。', '一段 [话](b.md)。'))).toEqual([1]);
  expect(changed(text)).toEqual([]);
});

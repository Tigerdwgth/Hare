// 长文分段画（src/docs/markdown-blocks.ts、MarkdownDoc.jsx）：文档刷新时没改的段还是原来的节点；第一次打开长文分批画；标题编号按整篇算。
import { afterEach, beforeEach, expect, test } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import MarkdownDoc from '../src/docs/MarkdownDoc.jsx';
import type { TocEntry } from '../src/docs/markdown-blocks';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root, tocs: TocEntry[][];
beforeEach(() => { tocs = []; host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const onToc = (toc: TocEntry[]) => { tocs.push(toc); };
const loadAsset = () => Promise.reject(new Error('没有图片'));
const onNavigate = () => {};
const show = (content: string) => act(() => root.render(<MarkdownDoc content={content} docPath="/w/a.md" onNavigate={onNavigate} loadAsset={loadAsset} onToc={onToc} />));
const wait = (ms: number) => act(() => new Promise<void>(resolve => { setTimeout(resolve, ms); }));
const section = (i: number, extra = '') => `## 第 ${i} 节\n\n正文 ${i}。${extra}\n\n- 条目\n- 条目\n\n\`\`\`js\nconst n = ${i};\n\`\`\`\n\n`;
const nodes = () => [...host.querySelectorAll('.md-body h2, .md-body p, .md-body ul, .md-body pre, .md-body code')];
const heading = (text: string) => [...host.querySelectorAll('.md-body h2')].find(h => h.textContent === text)!;

test('上面插了一节、中间改了一句：其它节的节点原样还在，选中的字没丢', () => {
  const sections = Array.from({ length: 8 }, (_, i) => section(i + 1));
  show(sections.join(''));
  const kept = heading('第 6 节'), before = new Set(nodes());
  const text = kept.nextElementSibling!.firstChild!;
  getSelection()!.setBaseAndExtent(text, 0, text, 4);

  show(['## 新的一节\n\n新内容。\n\n', ...sections.slice(0, 3), section(4, '改了。'), ...sections.slice(4)].join(''));
  expect([...host.querySelectorAll('.md-body h2')].map(h => h.textContent)).toEqual(['新的一节', ...sections.map((_, i) => `第 ${i + 1} 节`)]);
  expect(heading('第 4 节').nextElementSibling!.textContent).toBe('正文 4。改了。');
  expect(heading('第 6 节')).toBe(kept);
  expect(getSelection()!.toString()).toBe('正文 6');
  // 新节点只有插进来的那一节（标题 + 段落）；第 4 节是原位改的
  expect(nodes().filter(node => !before.has(node)).map(node => node.textContent)).toEqual(['新的一节', '新内容。']);
});

test('重名标题按整篇编号；前面多出一个同名的，后面的序号和目录跟着变，节点不变', () => {
  show('# A\n\n## 用法\n\n一\n\n# B\n\n## 用法\n\n二\n');
  const second = host.querySelectorAll('h2')[1];
  expect([...host.querySelectorAll('h2')].map(h => h.id)).toEqual(['doc-用法', 'doc-用法-1']);
  show('# A\n\n## 用法\n\n零\n\n## 用法\n\n一\n\n# B\n\n## 用法\n\n二\n');
  expect([...host.querySelectorAll('h2')].map(h => h.id)).toEqual(['doc-用法', 'doc-用法-1', 'doc-用法-2']);
  expect(host.querySelectorAll('h2')[2]).toBe(second);
  expect(tocs.at(-1)).toEqual([
    { id: 'doc-a', text: 'A', level: 1 }, { id: 'doc-用法', text: '用法', level: 2 }, { id: 'doc-用法-1', text: '用法', level: 2 },
    { id: 'doc-b', text: 'B', level: 1 }, { id: 'doc-用法-2', text: '用法', level: 2 },
  ]);
});

test('别的节里定义的链接地址照样认得，改了地址用到它的节跟着变', () => {
  show('# A\n\n[文档][d]\n\n# B\n\n[d]: https://example.com/1\n');
  expect(host.querySelector('a')!.getAttribute('href')).toBe('https://example.com/1');
  show('# A\n\n[文档][d]\n\n# B\n\n[d]: https://example.com/2\n');
  expect(host.querySelector('a')!.getAttribute('href')).toBe('https://example.com/2');
});

test('第一次打开长文：先画出开头，其余分批补上，目录等齐了再给；之后更新不会变短再变长', async () => {
  const long = (mark: string) => Array.from({ length: 600 }, (_, i) => section(i + 1, `${mark}${'这一节写得比较长。'.repeat(12)}`)).join('');
  show(long('甲'));
  const first = host.querySelectorAll('h2').length;
  expect(first).toBeGreaterThan(5);
  expect(first).toBeLessThan(600);
  expect(tocs).toEqual([]);
  const seen = [first];
  while (seen.at(-1)! < 600 && seen.length < 2000) { await wait(1); seen.push(host.querySelectorAll('h2').length); }
  expect(seen).toEqual([...seen].sort((a, b) => a - b));
  expect(tocs.at(-1)!.length).toBe(600);

  // 每一节都改了：没全部解析完之前还是旧的一整篇
  show(long('乙'));
  const counts = new Set<number>(), marks = new Set<string>();
  while (!host.textContent!.includes('乙')) {
    counts.add(host.querySelectorAll('h2').length);
    await wait(1);
  }
  counts.add(host.querySelectorAll('h2').length);
  for (const p of host.querySelectorAll('.md-body p')) marks.add(/。(.)/.exec(p.textContent!)![1]);
  expect([...counts]).toEqual([600]);
  expect([...marks]).toEqual(['乙']);
}, 60_000);

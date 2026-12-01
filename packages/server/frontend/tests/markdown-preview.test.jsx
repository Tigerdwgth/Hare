// Markdown 预览的样式只能作用在预览正文里。
//
// 2026-11-19 审查发现：「.md-body h1,h2,h3」这种写法里只有第一段带了 .md-body，
// 后面的 h2/h3/ol/td 都是全局选择器 —— 预览一打开，页面上别处的标题、列表、表格
// （共享窗口弹窗的 h2 标题就是一个）全被改了样式。这里直接读浏览器解析出来的规则断言。
//
// 2026-11-29：渲染搬进了 src/docs/MarkdownDoc.jsx（文档面板、「目录」Tab 的预览、手机版共用），
// 样式多了代码高亮、frontmatter、mermaid 等几十条，这条规矩对它们同样成立。渲染的其余行为见 docs-markdown.test.jsx。

import { test, expect, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import MarkdownDoc from '../src/docs/MarkdownDoc.jsx';
import useDocNavigation from '../src/docs/useDocNavigation.js';
import { ThemeContext, DARK } from '../src/theme.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

test('Back restores a different query on the same document and skips anchor-only moves', () => {
  let nav;
  function Preview() {
    nav = useDocNavigation();
    return null;
  }
  host = document.createElement('div');
  root = createRoot(host);
  act(() => root.render(<Preview />));
  act(() => nav.open('/report.html', '', '?tab=release'));
  act(() => nav.open('/report.html', '', '?tab=build'));
  act(() => nav.open('/report.html', 'details', '?tab=build'));
  expect(nav.canGoBack).toBe(true);
  act(() => nav.back());
  expect(nav.current.search).toBe('?tab=release');
  expect(nav.canGoBack).toBe(false);
});

test('预览注入的每一条样式规则、逗号分开的每一段选择器，都限定在 .md-body 里', () => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root.render(
      <ThemeContext.Provider value={DARK}>
        <MarkdownDoc
          content={'# 标题\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n```js\nconst a = 1;\n```'}
          docPath="/w/README.md"
          onNavigate={() => {}}
          loadAsset={() => Promise.reject(new Error('这篇文档里没有图片'))}
        />
      </ThemeContext.Provider>,
    );
  });

  const sheet = Array.from(document.styleSheets).find(s => host.contains(s.ownerNode) && s.ownerNode.textContent.includes('.md-body'));
  const selectors = Array.from(sheet.cssRules).flatMap(r => r.selectorText.split(',').map(x => x.trim()));
  expect(selectors.length).toBeGreaterThan(40);
  expect(selectors.filter(sel => !sel.startsWith('.md-body '))).toEqual([]);
  // 正文确实挂在 .md-body 下面（选择器限定了它，内容就必须在它里面）
  expect(host.querySelector('.md-body h1')?.textContent).toBe('标题');
  expect(host.querySelector('.md-body td')).toBeTruthy();
  expect(host.querySelector('.md-body pre code .hljs-keyword')).toBeTruthy();
});

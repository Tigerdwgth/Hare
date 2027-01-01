// markdown 文档的渲染（src/docs/MarkdownDoc.jsx）：代码高亮、标题锚点与目录、文档间链接、图片、frontmatter、mermaid、
// 宽表格、原始 HTML 不执行。组件是真的，图片是从真实临时目录里经开发机那份读文件代码读出来的。
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import MarkdownDoc from '../src/docs/MarkdownDoc.jsx';
import { HEADING_ID_PREFIX } from '../src/docs/markdown-blocks';
import { ThemeContext, DARK, LIGHT } from '../src/theme.js';
import { createProject, PNG_BYTES } from './support/project-files.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let host;
let root;
let project;
let navigated;
let tocs;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  navigated = [];
  tocs = [];
  project = createProject({
    'docs/img/arch.png': PNG_BYTES,
    'docs/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>',
    'assets/root-logo.png': PNG_BYTES,
  });
  project.write('../outside/secret.png', PNG_BYTES);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  project.cleanup();
});

const onNavigate = (target) => navigated.push(target);
const onToc = (toc) => tocs.push(toc);

async function render(content, { theme = DARK, docPath = project.abs('docs/design.md'), loadAsset = project.loadAsset } = {}) {
  await act(async () => {
    root.render(
      <ThemeContext.Provider value={theme}>
        <MarkdownDoc content={content} docPath={docPath} root={project.root} onNavigate={onNavigate} loadAsset={loadAsset} onToc={onToc} />
      </ThemeContext.Provider>,
    );
  });
}

/** 等到条件成立（图片读取、mermaid 加载都是异步的）。 */
async function waitFor(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  for (;;) {
    let hit;
    await act(async () => { hit = fn(); });
    if (hit) return hit;
    if (Date.now() > end) throw new Error(`超时：${what}`);
    await act(async () => { await sleep(20); });
  }
}

const click = async (el) => {
  let ev;
  await act(async () => {
    ev = new window.MouseEvent('click', { bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
  });
  return ev;
};

describe('样式', () => {
  // 「每条样式规则都限定在 .md-body 里」这条规矩在 markdown-preview.test.jsx（2026-11-19 的事故留下的用例）
  test('明暗两套主题的代码配色不同', async () => {
    const cssOf = () => host.querySelector('style').textContent;
    await render('```js\nconst a = 1;\n```');
    const dark = cssOf();
    await render('```js\nconst a = 1;\n```', { theme: LIGHT });
    expect(cssOf()).not.toBe(dark);
    expect(dark).toContain('#ff7b72');
    expect(cssOf()).toContain('#cf222e');
  });
});

describe('代码块', () => {
  test('写了语言的代码块带高亮：关键字、字符串、注释各有各的类', async () => {
    await render('```js\n// 说明\nconst name = "World";\nfunction hi() { return 1; }\n```\n\n```python\ndef f(x):\n    return x\n```');
    const [js, py] = host.querySelectorAll('pre > code');
    expect(js.classList.contains('hljs')).toBe(true);
    expect(js.classList.contains('language-js')).toBe(true);
    expect(js.querySelector('.hljs-keyword').textContent).toBe('const');
    expect(js.querySelector('.hljs-string').textContent).toBe('"World"');
    expect(js.querySelector('.hljs-comment').textContent).toBe('// 说明');
    expect(py.querySelector('.hljs-keyword').textContent).toBe('def');
    // 高亮只是加了 span，代码一个字不少
    expect(js.textContent).toBe('// 说明\nconst name = "World";\nfunction hi() { return 1; }\n');
  });

  test('没写语言、写了不认识的语言、明说 text 的：原样显示，不乱猜也不报错', async () => {
    await render('```\nplain <b>\n```\n\n```nosuchlang\nabc def\n```\n\n```text\nconst x = 1\n```');
    const blocks = Array.from(host.querySelectorAll('pre > code'));
    expect(blocks.map(c => c.textContent)).toEqual(['plain <b>\n', 'abc def\n', 'const x = 1\n']);
    expect(blocks.every(c => c.querySelector('span') === null)).toBe(true);
  });

  test('行内代码不进高亮', async () => {
    await render('用 `const x = 1` 这样写');
    const code = host.querySelector('p > code');
    expect(code.textContent).toBe('const x = 1');
    expect(code.querySelector('span')).toBeNull();
  });
});

describe('标题锚点与目录', () => {
  test('标题带前缀 id（不和页面自己的 #root 撞），重名的加序号；目录按层级报出来', async () => {
    await render('# 总览\n\n## 安装\n\n### root\n\n## 安装\n\n#### 细节 `code`\n\n##### 五级不进目录\n');
    const ids = Array.from(host.querySelectorAll('h1,h2,h3,h4,h5')).map(h => h.id);
    expect(ids).toEqual(['doc-总览', 'doc-安装', 'doc-root', 'doc-安装-1', 'doc-细节-code', 'doc-五级不进目录']);
    expect(HEADING_ID_PREFIX).toBe('doc-');
    expect(tocs.at(-1)).toEqual([
      { id: 'doc-总览', text: '总览', level: 1 },
      { id: 'doc-安装', text: '安装', level: 2 },
      { id: 'doc-root', text: 'root', level: 3 },
      { id: 'doc-安装-1', text: '安装', level: 2 },
      { id: 'doc-细节-code', text: '细节 code', level: 4 },
    ]);
  });

  test('正文换了，目录跟着换', async () => {
    await render('# 甲\n');
    await render('# 乙\n\n## 丙\n');
    expect(tocs.at(-1).map(t => t.text)).toEqual(['乙', '丙']);
  });
});

describe('链接', () => {
  test('指向别的文档的相对链接：不让浏览器跳，交给面板在面板里打开（带锚点）', async () => {
    await render('[接口](api/v1.md#鉴权) [上级](../README.md) [报告](report.html) [根相对](/docs/plan.md)');
    const links = Array.from(host.querySelectorAll('a'));
    for (const a of links) expect((await click(a)).defaultPrevented).toBe(true);
    expect(navigated).toEqual([
      { type: 'file', path: project.abs('docs/api/v1.md'), hash: '鉴权', kind: 'md' },
      { type: 'file', path: project.abs('README.md'), hash: '', kind: 'md' },
      { type: 'file', path: project.abs('docs/report.html'), hash: '', kind: 'html' },
      { type: 'file', path: project.abs('docs/plan.md'), hash: '', kind: 'md' },
    ]);
    expect(links.every(a => !a.hasAttribute('target'))).toBe(true);
  });

  test('文档内锚点、指向非文档文件的链接，同样交给面板', async () => {
    await render('[跳到安装](#安装) [源码](../src/main.js)');
    for (const a of host.querySelectorAll('a')) expect((await click(a)).defaultPrevented).toBe(true);
    expect(navigated).toEqual([
      { type: 'anchor', hash: '安装' },
      { type: 'file', path: project.abs('src/main.js'), hash: '', kind: null },
    ]);
  });

  test('站外链接开新标签页，带 noopener noreferrer；自动识别的网址也一样', async () => {
    await render('[官网](https://example.com/docs) 以及 https://example.org/x');
    const links = Array.from(host.querySelectorAll('a'));
    expect(links.map(a => [a.getAttribute('href'), a.target, a.rel])).toEqual([
      ['https://example.com/docs', '_blank', 'noopener noreferrer'],
      ['https://example.org/x', '_blank', 'noopener noreferrer'],
    ]);
    await click(links[0]);
    expect(navigated).toEqual([]);
  });

  test('javascript: 链接被清空，点了什么都不执行', async () => {
    await render('[坏链接](javascript:window.__pwned=1)');
    const a = host.querySelector('a');
    expect(a.getAttribute('href')).toBe('');
    expect((await click(a)).defaultPrevented).toBe(true);
    expect(window.__pwned).toBeUndefined();
  });
});

describe('图片', () => {
  test('相对路径的图片经开发机读回来，src 是带真实内容的 data: URL；同一篇里不同写法都按文档位置解', async () => {
    await render('![架构](img/arch.png)\n\n![标志](./logo.svg "标题")\n\n![根相对](/assets/root-logo.png)');
    await waitFor(() => host.querySelectorAll('img').length === 3, '三张图都加载出来');
    const [png, svg, rootPng] = host.querySelectorAll('img');
    expect(png.getAttribute('src')).toBe(`data:image/png;base64,${PNG_BYTES.toString('base64')}`);
    expect(png.getAttribute('alt')).toBe('架构');
    expect(png.dataset.docSrc).toBe(project.abs('docs/img/arch.png'));
    expect(svg.getAttribute('src').startsWith('data:image/svg+xml;base64,')).toBe(true);
    expect(svg.getAttribute('title')).toBe('标题');
    expect(rootPng.dataset.docSrc).toBe(project.abs('assets/root-logo.png'));
    expect(project.requested.sort()).toEqual([project.abs('assets/root-logo.png'), project.abs('docs/img/arch.png'), project.abs('docs/logo.svg')].sort());
  });

  test('前面加进一段，图不缩成一行字再撑开：新读的到手之前，画着的还是原来那张', async () => {
    await render('# 图\n\n![架构](img/arch.png)\n');
    const { src } = await waitFor(() => host.querySelector('img'), '图加载出来');
    await render('# 图\n\n先看这一段。\n\n![架构](img/arch.png)\n\n![标志](logo.svg)\n', { loadAsset: () => new Promise(() => {}) });
    expect([...host.querySelectorAll('.md-block p')].map(p => p.querySelector('img')?.src ?? p.textContent)).toEqual(['先看这一段。', src, '图片加载中…']);
  });

  test('读不到的图片（不存在、在项目根外、类型不支持）在原位置写明原因，不留一个裂图', async () => {
    await render('![缺](img/missing.png)\n\n![外](../../outside/secret.png)\n\n![怪](img/data.bin)');
    await waitFor(() => host.querySelectorAll('.md-img-missing').length === 3, '三处都给出原因');
    const notes = Array.from(host.querySelectorAll('.md-img-missing')).map(n => n.textContent);
    expect(notes).toEqual([
      '图片未加载：img/missing.png（文件不存在）',
      '图片未加载：../../outside/secret.png（不在项目目录内）',
      '图片未加载：img/data.bin（不支持的资源类型：.bin）',
    ]);
    expect(host.querySelector('img')).toBeNull();
  });

  test('站外图片直接用原地址，不经开发机', async () => {
    await render('![远程](https://example.com/a.png)');
    const img = host.querySelector('img');
    expect(img.getAttribute('src')).toBe('https://example.com/a.png');
    expect(img.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(project.requested).toEqual([]);
  });
});

describe('frontmatter 与表格', () => {
  test('frontmatter 显示成一小块键值，不再渲染成横线加一坨大字', async () => {
    await render('---\ntitle: 登录设计\nstatus: draft\ntags:\n  - auth\n---\n# 正文标题\n\n内容');
    const block = host.querySelector('.md-body .md-frontmatter');
    expect(Array.from(block.querySelectorAll('dt')).map(n => n.textContent)).toEqual(['title', 'status', 'tags']);
    expect(Array.from(block.querySelectorAll('dd')).map(n => n.textContent)).toEqual(['登录设计', 'draft', '  - auth']);
    expect(host.querySelector('hr')).toBeNull();
    expect(host.querySelectorAll('h1,h2').length).toBe(1);
    expect(host.querySelector('h1').textContent).toBe('正文标题');
  });

  test('没有 frontmatter 的文档没有这一块', async () => {
    await render('# 标题\n\n---\n\n正文');
    expect(host.querySelector('.md-frontmatter')).toBeNull();
    expect(host.querySelector('hr')).toBeTruthy();
  });

  test('表格包在横向滚动的容器里；任务列表、删除线照常', async () => {
    await render('| 列一 | 列二 |\n|---|---|\n| a | b |\n\n- [x] 做完\n- [ ] 没做\n\n~~删掉~~');
    const wrap = host.querySelector('.md-table-wrap');
    expect(wrap.querySelector('table th').textContent).toBe('列一');
    const css = host.querySelector('style').textContent;
    expect(css).toMatch(/\.md-body \.md-table-wrap \{[^}]*overflow-x: auto/);
    expect(css).toMatch(/\.md-body pre \{[^}]*overflow-x: auto/);
    expect(host.querySelectorAll('input[type="checkbox"]').length).toBe(2);
    expect(host.querySelector('del').textContent).toBe('删掉');
  });
});

describe('文档里写的 HTML', () => {
  test('居中的图标按主题挑，折叠块、按键照画，标题进目录；注释不显示', async () => {
    await render('<!-- note -->\n<h1 align="center">\n  <picture><source media="(prefers-color-scheme: dark)" srcset="img/arch.png 1x"><img src="logo.svg" width="90" alt="logo"></picture>\n  My tool\n</h1>\n\n<details>\n<summary>More</summary>\n\n## Inside **it**\n\nPress <kbd>Esc</kbd>.\n\n</details>\n\n## After');
    await waitFor(() => host.querySelector('img'), 'picture');
    expect(host.querySelector('img').dataset.docSrc).toBe(project.abs('docs/img/arch.png'));
    expect(host.querySelector('img').getAttribute('width')).toBe('90');
    expect(host.querySelector('details h2').textContent).toBe('Inside it');
    expect(host.querySelector('details').textContent).not.toContain('After');
    expect(host.querySelector('kbd').textContent).toBe('Esc');
    expect(host.querySelector('.md-body').textContent).not.toContain('note');
    expect(tocs.at(-1).map(entry => [entry.text.trim(), entry.level, entry.id])).toEqual([['My tool', 1, 'doc-my-tool'], ['Inside it', 2, 'doc-inside-it'], ['After', 2, 'doc-after']]);
  });
  test('句子里的 Promise<Row> 不丢字，也不进锚点；代码高亮、任务列表、脚注在有 HTML 的段里照旧', async () => {
    await render('## Map<Row> of <b>x</b>\n\nReturns Promise<Row> here<br>next[^1].\n\n- [x] done\n\n```js\nconst a = 1;\n```\n\n[^1]: Note');
    expect(host.querySelector('h2').textContent).toBe('Map<Row> of x');
    expect(host.querySelector('h2').id).toBe('doc-map-of-x');
    expect(host.querySelector('p').textContent).toContain('Returns Promise<Row> here');
    expect(host.querySelector('input[type=checkbox]').checked).toBe(true);
    expect(host.querySelector('.hljs-keyword').textContent).toBe('const');
    const reference = host.querySelector('[data-footnote-ref]');
    expect(host.querySelector(`[id="${reference.getAttribute('href').slice(1)}"]`).textContent).toContain('Note');
  });
});

describe('安全', () => {
  test('文档里的 HTML 只画允许的：脚本、框架、事件、样式都不进页面', async () => {
    await render('<script>window.__pwned = 1</script>\n\n<img src=x onerror="window.__pwned=2">\n\n<iframe src="https://evil.example"></iframe>\n\n正文 <b onclick="window.__pwned=3">粗</b>');
    expect(host.querySelector('script, iframe, [onclick], [onerror]')).toBeNull();
    expect(host.querySelector('b').textContent).toBe('粗');
    expect(window.__pwned).toBeUndefined();
    expect(host.textContent).toContain('window.__pwned = 1');
    await render('<div style="position:fixed" class="x" id="root" onclick="x()"><a href="javascript:alert(1)">a</a><form action="/x"><input name="p"></form></div>\n\n<a name="top"></a>\n\n<svg onload=x()><b>y</b></svg>');
    const div = host.querySelector('.md-body div[id]');
    expect([div.id, div.getAttributeNames().sort()]).toEqual(['doc-root', ['data-p', 'id']]);   // never an id of the page around it
    expect(host.querySelector('.md-body form, .md-body input, .md-body svg')).toBeNull();
    expect([...host.querySelectorAll('.md-body a')].map(a => [a.id, a.getAttribute('href')])).toEqual([['', null], ['doc-top', null]]);
  });
});

describe('mermaid', () => {
  // jsdom 排不了版，真的 mermaid 画不出图：这里放的是它画出来的样子。真画出来的在 tests/docs-enlarge-browser.test.mts 里点
  describe('流程图里点到的东西', () => {
    let opened;
    const { open } = window;
    beforeEach(() => { opened = []; window.open = (...args) => { opened.push(args); return null; }; });
    afterEach(() => { window.open = open; });
    async function drawn(inside) {
      await render('一段字');
      const diagram = document.createElement('div');
      diagram.className = 'md-mermaid';
      diagram.innerHTML = `<svg><g>${inside}</g></svg>`;
      host.querySelector('.md-body').append(diagram);
      return selector => diagram.querySelector(selector);
    }

    test('链接和正文里的一样开：站外的开新标签页，不给它摸回来的机会；项目里的在这里打开', async () => {
      const find = await drawn('<a xlink:href="https://example.com/shop"><rect></rect></a><a href="notes.md"><circle></circle></a>');
      expect((await click(find('rect'))).defaultPrevented).toBe(true);
      expect(opened).toEqual([['https://example.com/shop', '_blank', 'noopener,noreferrer']]);
      expect((await click(find('circle'))).defaultPrevented).toBe(true);
      expect(navigated).toMatchObject([{ type: 'file', path: project.abs('docs/notes.md') }]);
    });
    test('飞书文档在面板里打开；按着 Ctrl / ⌘ 是新标签页，和正文里的一样', async () => {
      const documents = [], link = 'https://example.feishu.cn/docx/AbCdEf';
      const find = await drawn(`<a xlink:href="${link}"><rect></rect></a>`);
      await act(async () => root.render(<ThemeContext.Provider value={DARK}><MarkdownDoc content="一段字" docPath={project.abs('docs/design.md')} root={project.root} onNavigate={onNavigate} loadAsset={project.loadAsset} onDocumentLink={url => documents.push(url)} /></ThemeContext.Provider>));
      await click(find('rect'));
      expect([documents, opened]).toEqual([[link], []]);
      await act(async () => { find('rect').dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, metaKey: true })); });
      expect([documents.length, opened.length]).toEqual([1, 1]);
    });
    const label = html => `<foreignObject><div>${html}</div></foreignObject>`;   // 节点的字里能写 HTML
    test.each([
      ['空的链接套在真的链接里：开的是外面那个，在新标签页', `<a xlink:href="https://example.com/">${label('<a><b>文档</b></a>')}</a>`, 'b', 1],
      ['地址是空的', label('<a href=""><b>文档</b></a>'), 'b', 0],
      ['图片热区', label('<map><area href="https://example.com/"></map>'), 'area', 0],
      ['提交按钮', label('<form action="https://example.com/"><button>Open</button></form>'), 'button', 0],
    ])('别的什么都不能把整页换走：%s', async (_, inside, selector, tabs) => {
      const find = await drawn(inside);
      expect((await click(find(selector))).defaultPrevented).toBe(true);
      expect(opened).toHaveLength(tabs);
      expect(navigated).toEqual([]);
    });
    test('表单里按回车提交也不行', async () => {
      const find = await drawn(label('<form action="https://example.com/"><input name="q"></form>'));
      const submit = new window.Event('submit', { bubbles: true, cancelable: true });
      await act(async () => { find('form').dispatchEvent(submit); });
      expect(submit.defaultPrevented).toBe(true);
    });
  });

  test('mermaid 代码块不当普通代码高亮，交给图表组件；图表库按需加载，加载完之前先给出源码', async () => {
    await render('```mermaid\ngraph TD\n  A[开始] --> B[结束]\n```\n\n```js\nconst a = 1;\n```');
    const block = host.querySelector('.md-mermaid');
    expect(block).toBeTruthy();
    expect(block.querySelector('code').textContent).toBe('graph TD\n  A[开始] --> B[结束]');
    expect(block.querySelector('.hljs')).toBeNull();
    // 另一个代码块照常高亮
    expect(host.querySelector('pre > code.language-js .hljs-keyword').textContent).toBe('const');
    // 等真的 mermaid 加载并出结果：jsdom 没有 SVG 布局（getBBox），画不出图时要落到「渲染失败 + 源码」而不是空白
    await waitFor(() => host.querySelector('.md-mermaid').dataset.mermaid !== 'loading', 'mermaid 出结果', 30000);
    const done = host.querySelector('.md-mermaid');
    if (done.dataset.mermaid === 'ok') {
      expect(done.querySelector('svg')).toBeTruthy();
    } else {
      expect(done.dataset.mermaid).toBe('error');
      expect(done.querySelector('.md-mermaid-error').textContent).toMatch(/^图表渲染失败：/);
      expect(done.querySelector('code').textContent).toBe('graph TD\n  A[开始] --> B[结束]');
    }
  }, 40000);

  test('图的语法写错：说明原因并保留源码', async () => {
    await render('```mermaid\n这不是一张图 -->\n```');
    await waitFor(() => host.querySelector('.md-mermaid').dataset.mermaid === 'error', 'mermaid 报错', 30000);
    const block = host.querySelector('.md-mermaid');
    expect(block.querySelector('.md-mermaid-error').textContent).toMatch(/^图表渲染失败：/);
    expect(block.querySelector('code').textContent).toBe('这不是一张图 -->');
    // mermaid 不往页面里留它自己的报错图
    expect(document.querySelector('[id^="dva-mermaid"], #dva-mermaid-1')).toBeNull();
  }, 40000);
});

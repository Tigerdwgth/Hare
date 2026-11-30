// HTML 文档的显示（src/docs/html-inline.js + HtmlDoc.jsx）：
//   项目里的相对资源换成 data: URL、根外 / 超限 / 不支持的资源不加载并报出来、沙箱属性、页面里的链接交给面板。
// 文件是真实临时目录里的 HTML + css / js / 图片，经开发机那份读文件代码读出来；
// 处理后的页面再放进一个允许执行脚本的 jsdom 里真跑一遍（脚本、样式、注入的链接拦截都要真的生效）。
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Buffer } from 'node:buffer';
import { JSDOM } from 'jsdom';
import { inlineHtmlResources, DOC_FRAME_SOURCE } from '../src/docs/html-inline.js';
import HtmlDoc from '../src/docs/HtmlDoc.jsx';
import { ThemeContext, DARK } from '../src/theme.js';
import { createProject, PNG_BYTES } from './support/project-files.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const CSS_TEXT = 'h1 { color: rgb(0, 128, 128); }\n/* 中文注释 */\n';
const JS_TEXT = 'window.chartReady = "图表已画好";\ndocument.title = "脚本改过的标题";\n';
const REPORT_HTML = `<!DOCTYPE html>
<html lang="zh">
<head>
  <meta charset="utf-8">
  <title>周报</title>
  <link rel="stylesheet" href="report.css" media="screen">
  <link rel="icon" href="favicon.ico">
  <script src="https://cdn.example.com/lib.js" async></script>
  <script src="js/chart.js" defer></script>
</head>
<body>
  <h1 id="top">周报</h1>
  <img id="local" src="img/arch.png" srcset="img/arch@2x.png 2x" alt="架构">
  <img id="again" src="./img/arch.png" alt="同一张图">
  <img id="remote" src="https://example.com/remote.png" alt="站外">
  <img id="embedded" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="内嵌">
  <img id="outside" src="../../outside/secret.png" alt="根外">
  <script id="gone" src="js/missing.js"></script>
  <iframe id="frame" src="other.html"></iframe>
  <p><a id="to-md" href="../README.md#安装">说明</a> <a id="to-ext" href="https://example.com/x">站外</a> <a id="to-anchor" href="#end">到底</a></p>
  <p id="end">结尾</p>
</body>
</html>`;

let project;
let ctx;

beforeEach(() => {
  project = createProject({
    'docs/report.html': REPORT_HTML,
    'docs/report.css': CSS_TEXT,
    'docs/js/chart.js': JS_TEXT,
    'docs/img/arch.png': PNG_BYTES,
    'docs/favicon.ico': 'ico',
    'README.md': '# 说明\n',
  });
  project.write('../outside/secret.png', PNG_BYTES);
  ctx = { docPath: project.abs('docs/report.html'), root: project.root, loadAsset: project.loadAsset };
});

afterEach(() => project.cleanup());

const parse = (html) => new DOMParser().parseFromString(html, 'text/html');
const decodeDataUrl = (url) => Buffer.from(url.slice(url.indexOf(',') + 1), 'base64');

describe('资源内联', () => {
  test('项目里的样式表、脚本、图片换成带真实内容的 data: URL，原有属性（media / defer）保留', async () => {
    const { html } = await inlineHtmlResources(REPORT_HTML, ctx);
    const doc = parse(html);

    const css = doc.querySelector('link[rel="stylesheet"]');
    expect(css.getAttribute('href').startsWith('data:text/css;charset=utf-8;base64,')).toBe(true);
    expect(decodeDataUrl(css.getAttribute('href')).toString('utf8')).toBe(CSS_TEXT);
    expect(css.getAttribute('media')).toBe('screen');

    const script = doc.querySelector('script[defer]');
    expect(script.getAttribute('src').startsWith('data:text/javascript;charset=utf-8;base64,')).toBe(true);
    expect(decodeDataUrl(script.getAttribute('src')).toString('utf8')).toBe(JS_TEXT);

    const img = doc.querySelector('#local');
    expect(decodeDataUrl(img.getAttribute('src')).equals(PNG_BYTES)).toBe(true);
    expect(img.getAttribute('src').startsWith('data:image/png;base64,')).toBe(true);
    expect(img.hasAttribute('srcset')).toBe(false);          // 留着的话浏览器会按相对地址去取
    expect(doc.querySelector('#again').getAttribute('src')).toBe(img.getAttribute('src'));
    // 同一个文件被引用两次，只读一次
    expect(project.requested.filter(p => p === project.abs('docs/img/arch.png'))).toHaveLength(1);
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
  });

  test('站外地址、已经内嵌的 data: 图片、页面里的链接原样不动', async () => {
    const { html } = await inlineHtmlResources(REPORT_HTML, ctx);
    const doc = parse(html);
    expect(doc.querySelector('script[async]').getAttribute('src')).toBe('https://cdn.example.com/lib.js');
    expect(doc.querySelector('#remote').getAttribute('src')).toBe('https://example.com/remote.png');
    expect(doc.querySelector('#embedded').getAttribute('src')).toBe('data:image/gif;base64,R0lGODlhAQABAAAAACw=');
    expect(doc.querySelector('#to-md').getAttribute('href')).toBe('../README.md#安装');
    expect(project.requested.some(p => p.includes('example.com'))).toBe(false);
  });

  test('根外的、不存在的、不支持内联的资源不加载：按文档里的顺序逐个报出原因，引用被摘掉不再去取', async () => {
    const { html, skipped } = await inlineHtmlResources(REPORT_HTML, ctx);
    expect(skipped).toEqual([
      { url: 'favicon.ico', reason: '这类引用不会内联（只内联图片、样式表、脚本）' },
      { url: '../../outside/secret.png', reason: '不在项目目录内' },
      { url: 'js/missing.js', reason: '文件不存在' },
      { url: 'other.html', reason: '这类引用不会内联（只内联图片、样式表、脚本）' },
    ]);
    const doc = parse(html);
    for (const [selector, attr, url] of [
      ['link[rel="icon"]', 'href', 'favicon.ico'], ['#outside', 'src', '../../outside/secret.png'],
      ['#gone', 'src', 'js/missing.js'], ['#frame', 'src', 'other.html'],
    ]) {
      const el = doc.querySelector(selector);
      expect(el.hasAttribute(attr)).toBe(false);
      expect(el.getAttribute('data-hare-not-loaded')).toBe(url);
    }
    // 根外那张图的内容没有出现在页面里
    expect(html.split(PNG_BYTES.toString('base64')).length - 1).toBe(2);
  });

  test('超过大小上限的资源同样不加载并说明', async () => {
    project.write('docs/img/huge.png', Buffer.alloc(5121 * 1024));
    const { skipped } = await inlineHtmlResources('<img src="img/huge.png"><img src="img/arch.png">', ctx);
    expect(skipped).toEqual([{ url: 'img/huge.png', reason: '文件太大（5121KB，上限 5120KB）' }]);
  });

  test('没有 head、没有 doctype 的片段也能处理', async () => {
    const { html, skipped } = await inlineHtmlResources('<h1>片段</h1><img src="img/arch.png">', ctx);
    expect(skipped).toEqual([]);
    expect(html.startsWith('<html>')).toBe(true);
    expect(parse(html).querySelector('img').getAttribute('src').startsWith('data:image/png')).toBe(true);
  });
});

describe('处理后的页面真跑一遍', () => {
  /** 把处理结果放进允许执行脚本的 jsdom（顶层窗口的 parent 就是它自己，注入脚本报给父页面的消息在这里能收到）。 */
  async function run(scrollY = 0) {
    const { html } = await inlineHtmlResources(REPORT_HTML, { ...ctx, scrollY });
    const dom = new JSDOM(html, { runScripts: 'dangerously', resources: 'usable', pretendToBeVisual: true, url: 'https://dashboard.example/' });
    const messages = [];
    dom.window.addEventListener('message', e => messages.push(e.data));
    await new Promise(resolve => dom.window.addEventListener('load', resolve));
    return { dom, messages, doc: dom.window.document };
  }
  const clickIn = (dom, el) => {
    const ev = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 });
    el.dispatchEvent(ev);
    return ev;
  };

  test('内联进来的脚本真的执行了，样式表真的生效了', async () => {
    const { dom, doc } = await run();
    expect(dom.window.chartReady).toBe('图表已画好');
    expect(doc.title).toBe('脚本改过的标题');
    expect(dom.window.getComputedStyle(doc.querySelector('h1')).color).toBe('rgb(0, 128, 128)');
    dom.window.close();
  });

  test('点指向别的文档 / 站外的链接：页面不跳走，href 原样报给父页面', async () => {
    const { dom, doc, messages } = await run();
    expect(clickIn(dom, doc.querySelector('#to-md')).defaultPrevented).toBe(true);
    expect(clickIn(dom, doc.querySelector('#to-ext')).defaultPrevented).toBe(true);
    await sleep(50);
    expect(messages).toEqual([
      { type: 'link', href: '../README.md#安装', source: DOC_FRAME_SOURCE },
      { type: 'link', href: 'https://example.com/x', source: DOC_FRAME_SOURCE },
    ]);
    expect(dom.window.location.href).toBe('https://dashboard.example/');
    dom.window.close();
  });

  test('点页内锚点：在页面里滚过去，不报给父页面，也不按父页面的地址去跳', async () => {
    const { dom, doc, messages } = await run();
    const scrolled = [];
    dom.window.Element.prototype.scrollIntoView = function scrollIntoView() { scrolled.push(this.id); };
    expect(clickIn(dom, doc.querySelector('#to-anchor')).defaultPrevented).toBe(true);
    await sleep(50);
    expect(scrolled).toEqual(['end']);
    expect(messages).toEqual([]);
    expect(dom.window.location.href).toBe('https://dashboard.example/');
    dom.window.close();
  });

  test('页面自己处理过的点击（preventDefault）不再插手', async () => {
    const { dom, doc, messages } = await run();
    doc.querySelector('#to-md').addEventListener('click', e => e.preventDefault());
    clickIn(dom, doc.querySelector('#to-md'));
    await sleep(50);
    expect(messages).toEqual([]);
    dom.window.close();
  });
});

describe('HtmlDoc', () => {
  let host;
  let root;
  let navigated;
  let skippedReports;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    navigated = [];
    skippedReports = [];
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  const onNavigate = (t) => navigated.push(t);
  const onSkipped = (s) => skippedReports.push(s);

  async function mount(content = REPORT_HTML) {
    await act(async () => {
      root.render(
        <ThemeContext.Provider value={DARK}>
          <HtmlDoc content={content} docPath={ctx.docPath} root={ctx.root} onNavigate={onNavigate} loadAsset={ctx.loadAsset} onSkipped={onSkipped} />
        </ThemeContext.Provider>,
      );
    });
    for (let i = 0; i < 200 && !host.querySelector('iframe'); i++) await act(async () => { await sleep(10); });
    return host.querySelector('iframe');
  }

  test('放在沙箱 iframe 里：只开 allow-scripts，没有 allow-same-origin / 顶层跳转 / 弹窗', async () => {
    const frame = await mount();
    const tokens = frame.getAttribute('sandbox').split(/\s+/);
    expect(tokens).toEqual(['allow-scripts']);
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-top-navigation');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-popups');
    expect(frame.hasAttribute('src')).toBe(false);            // 内容走 srcdoc，不给它任何同源地址
    const srcdoc = frame.getAttribute('srcdoc');
    expect(srcdoc).toContain(`data:image/png;base64,${PNG_BYTES.toString('base64')}`);
    expect(srcdoc).toContain('data:text/css;charset=utf-8;base64,');
    expect(srcdoc).toContain(DOC_FRAME_SOURCE);
  });

  test('没加载的资源报给外层（面板上要显示）', async () => {
    await mount();
    expect(skippedReports.at(-1).map(s => s.url)).toEqual(['favicon.ico', '../../outside/secret.png', 'js/missing.js', 'other.html']);
    await mount('<h1>干净的页面</h1>');
    expect(skippedReports.at(-1)).toEqual([]);
  });

  test('只认这个 iframe 报来的链接：解成项目里的路径交给面板；别的窗口发来的同形消息不理', async () => {
    const frame = await mount();
    const post = async (data, source) => {
      await act(async () => { window.dispatchEvent(new window.MessageEvent('message', { data, source })); });
    };
    await post({ source: DOC_FRAME_SOURCE, type: 'link', href: '../README.md#安装' }, window);
    expect(navigated).toEqual([]);
    await post({ source: 'someone-else', type: 'link', href: '../README.md' }, frame.contentWindow);
    await post({ source: DOC_FRAME_SOURCE, type: 'link', href: { toString: () => 'x' } }, frame.contentWindow);
    expect(navigated).toEqual([]);

    await post({ source: DOC_FRAME_SOURCE, type: 'link', href: '../README.md#安装' }, frame.contentWindow);
    await post({ source: DOC_FRAME_SOURCE, type: 'link', href: 'https://example.com/x' }, frame.contentWindow);
    expect(navigated).toEqual([
      { type: 'file', path: project.abs('README.md'), hash: '安装', kind: 'md' },
      { type: 'external', url: 'https://example.com/x' },
    ]);
  });

  test('同一篇刷新后带着原来的滚动位置重载；换一篇从头开始', async () => {
    const frame = await mount();
    await act(async () => {
      window.dispatchEvent(new window.MessageEvent('message', { data: { source: DOC_FRAME_SOURCE, type: 'scroll', y: 640 }, source: frame.contentWindow }));
    });
    const refreshed = await mount(REPORT_HTML.replace('结尾', '结尾（agent 改过）'));
    for (let i = 0; i < 200 && !refreshed.getAttribute('srcdoc').includes('agent 改过'); i++) await act(async () => { await sleep(10); });
    expect(host.querySelector('iframe').getAttribute('srcdoc')).toContain('"scrollY":640');

    project.write('docs/other.html', '<h1>另一篇</h1>');
    await act(async () => {
      root.render(
        <ThemeContext.Provider value={DARK}>
          <HtmlDoc content="<h1>另一篇</h1>" docPath={project.abs('docs/other.html')} root={ctx.root} onNavigate={onNavigate} loadAsset={ctx.loadAsset} onSkipped={onSkipped} />
        </ThemeContext.Provider>,
      );
    });
    for (let i = 0; i < 200 && !host.querySelector('iframe').getAttribute('srcdoc').includes('另一篇'); i++) await act(async () => { await sleep(10); });
    expect(host.querySelector('iframe').getAttribute('srcdoc')).toContain('"scrollY":0');
  });
});

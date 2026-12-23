// 直接浏览 HTML 看板在前端的部分（src/docs/site-preview.ts、SiteFrame.tsx、DocViewer 的分流）：
//   纯函数（能不能走新方式、地址怎么拼、iframe 的消息认不认），以及面板里的整条链路 ——
//   真组件 + 真 WebSocket + 真 relay + 真 daemon + 真实临时仓库（support/real-docs-backend.js，没有任何一端是扮演的）。
// jsdom 不加载 iframe 的内容：页面本来会发的请求（取数据文件、在 iframe 里跳到第二页）由测试对 relay 发真 HTTP 请求代替，
// 用的是 iframe 上那个地址里的凭据；iframe 里的页面真在浏览器里跑的部分见仓库根的 tests/site-preview-browser.test.mts。
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import type { ComponentProps, ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { Terminal } from '@xterm/xterm';
import { documentCandidates, resolveCandidates } from '../src/terminal-show-links';
import ProjectDocsPanelJs from '../src/docs/ProjectDocsPanel.jsx';
import MarkdownPreviewJs from '../src/MarkdownPreview.jsx';
import { createDocClient } from '../src/docs/doc-client.js';
import { ThemeContext, DARK } from '../src/theme.js';
import { siteSupport, pageUrl, encodeRelPath, docRequestFrom, SITE_SANDBOX } from '../src/docs/site-preview';
import { startDocsBackend, backendPrerequisite, waitFor, sleep } from './support/real-docs-backend.js';
import { must } from './support/dom';

// 状态更新来自真网络上的回执，不在 act 里：关掉 act 检查，靠轮询等界面到位
globalThis.IS_REACT_ACT_ENVIRONMENT = false;

// 旧 JS 组件从解构参数推断 props，没写默认值的都成了必填：测试只给关心的几个（docs/typescript.md 4.3）
const ProjectDocsPanel = ProjectDocsPanelJs as ComponentType<Partial<ComponentProps<typeof ProjectDocsPanelJs>>>;
const MarkdownPreview = MarkdownPreviewJs as ComponentType<Partial<ComponentProps<typeof MarkdownPreviewJs>>>;

describe('siteSupport：relay 与这台开发机的 daemon 都支持才直接浏览，否则说明为什么退回单文件方式', () => {
  test('都支持', () => {
    expect(siteSupport(['site/1'], { capabilities: ['stats/1', 'site/1'] })).toEqual({ mode: 'site' });
  });
  test('旧 relay（whoami 不带 features）', () => {
    const r = siteSupport(null, { capabilities: ['site/1'] });
    expect(r.mode).toBe('legacy');
    expect(r.mode === 'legacy' && r.reason).toMatch(/Dashboard 服务器（relay）是旧版本/);
  });
  test('旧 daemon（不声明 site/1）', () => {
    const r = siteSupport(['site/1'], { capabilities: ['stats/1'] });
    expect(r.mode === 'legacy' && r.reason).toMatch(/daemon 是旧版本（或 Node 低于 22\.18）/);
    expect(siteSupport(['site/1'], {}).mode).toBe('legacy');
  });
  test('机器不在线：不另说原因（读的时候自然报错）', () => {
    expect(siteSupport(['site/1'], undefined)).toEqual({ mode: 'legacy', reason: null, waiting: true });
  });
  test('刚连上、还没报能力：可能只是在重启，与真的旧 daemon 分得开', () => {
    expect(siteSupport(['site/1'], { capabilities: [] })).toMatchObject({ mode: 'legacy', waiting: true });
    expect(siteSupport(['site/1'], { capabilities: ['stats/1'] })).toMatchObject({ mode: 'legacy', waiting: false });
  });
});

describe('地址与消息', () => {
  test('逐段编码，查询串原样', () => {
    expect(encodeRelPath('看板/日 报.html')).toBe('%E7%9C%8B%E6%9D%BF/%E6%97%A5%20%E6%8A%A5.html');
    expect(pageUrl('/preview/T/', 'board/page 2.html?tab=a&b=1')).toBe('/preview/T/board/page%202.html?tab=a&b=1');
  });
  test('iframe 发来的「打开这篇 markdown」：只认带标记的、项目根里的 markdown', () => {
    const root = '/home/kai/shop';
    expect(docRequestFrom({ source: 'hare-site-preview', type: 'open-doc', path: 'docs/a.md', hash: 'x' }, root))
      .toEqual({ path: '/home/kai/shop/docs/a.md', hash: 'x' });
    expect(docRequestFrom({ source: 'hare-site-preview', type: 'open-doc', path: '../../etc/a.md' }, root)).toBeNull();
    expect(docRequestFrom({ source: 'hare-site-preview', type: 'open-doc', path: 'board/x.html' }, root)).toBeNull();
    expect(docRequestFrom({ source: 'other', type: 'open-doc', path: 'docs/a.md' }, root)).toBeNull();
    expect(docRequestFrom('docs/a.md', root)).toBeNull();
  });
});

const MACHINE = 'site-fe';
const skip = backendPrerequisite();
const SITE = { mode: 'site' } as const;
const INDEX_HTML = '<!doctype html><h1>看板</h1><script type="module" src="app.mjs"></script><a href="../docs/design.md">设计</a>';

type Backend = Awaited<ReturnType<typeof startDocsBackend>>;
let backend: Backend;
let ws: WebSocket;
let client: ReturnType<typeof createDocClient>;
let host: HTMLDivElement;
let root: Root;

/** 对 relay 发一次真 HTTP 请求（相当于 iframe 里的页面去取一个文件）。 */
const fetchPreview = (urlPath: string, headers?: Record<string, string>) => backend.httpGet(urlPath, headers);

beforeAll(async () => {
  if (skip) return;
  backend = await startDocsBackend({ machineId: MACHINE });
  const { write, git } = backend;
  write('README.md', '# 商店\n');
  write('board/index.html', INDEX_HTML);
  write('board/app.mjs', "fetch('data.json');\n");
  write('board/data.json', '{"rows":[1,2]}');
  write('board/page2.html', '<!doctype html><h1>第二页</h1>');
  write('docs/design.md', '# 设计\n\n## 数据流\n');
  write('experiment_viz/index.html', '<h1>实验</h1>');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
}, 60000);

afterAll(async () => {
  await backend?.close();
});

beforeEach(async () => {
  if (skip) return;
  localStorage.clear();
  ws = await backend.openBrowser();
  client = createDocClient(ws);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  if (skip) return;
  root.unmount();
  host.remove();
  ws.close();
});

const row = (rel: string) => host.querySelector<HTMLElement>(`[data-doc-list] [data-doc-path="${rel}"]`);
const frame = () => host.querySelector<HTMLIFrameElement>('iframe[data-site-frame]');
const button = (text: string) => Array.from(host.querySelectorAll('button')).find(b => b.textContent?.trim() === text);
/** 文档标题栏的「回到上一篇」（图标按钮，按 aria-label 找） */
const backButton = () => host.querySelector('button[aria-label="回到上一篇"]');
const click = (el: Element) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
const abs = (rel: string) => `${backend.repo}/${rel}`;
const baseOf = (src: string) => must(/^\/preview\/[^/]+\//.exec(src), `预览地址 ${src}`)[0];

function mountPanel(extra: Partial<ComponentProps<typeof ProjectDocsPanelJs>> = {}) {
  root.render(
    <ThemeContext.Provider value={DARK}>
      <ProjectDocsPanel
        client={client} machineId={MACHINE} cwd={backend.repo} visible wide={false}
        sitePreview={SITE} sessionId={undefined} {...extra}
      />
    </ThemeContext.Provider>,
  );
}

/** 挂上面板、点开清单里的某个 html，等 iframe 指向预览地址。 */
async function openHtml(rel: string, extra = {}) {
  mountPanel(extra);
  await waitFor(() => row(rel), `清单里有 ${rel}`);
  // 面板拿到清单后先自动打开第一篇（README）：等它画出来再点，免得两次「打开」挤在同一轮渲染里
  await waitFor(() => host.querySelector('.md-body h1'), '第一篇文档渲染出来');
  click(must(row(rel), rel));
  return waitFor(() => frame()?.getAttribute('src'), `iframe 指向预览地址（界面上是：${host.textContent?.slice(0, 300)}）`);
}

describe.skipIf(skip)('面板里直接浏览', () => {
  test('code-only show errors reject the matching requests with translated details', async () => {
    const missingMachine = client.request({ type: 'show_open', machineId: 'laptop-a', sessionId: 'notes', target: 'notes.md' });
    const missingEntry = client.request({ type: 'show_remove', machineId: MACHINE, sessionId: 'notes', target: 'notes.md' });
    await Promise.all([
      expect(missingMachine).rejects.toMatchObject({ code: 'machine_offline', message: expect.stringMatching(/laptop-a/) }),
      expect(missingEntry).rejects.toMatchObject({ code: 'folder_item_not_found', message: expect.stringMatching(/已|清单/) }),
    ]);
  });

  test('terminal hover is a negative lookup when the machine or browser connection is offline', async () => {
    const session = { machineId: 'laptop-a', sessionId: 'notes' };
    expect(await client.probeShow(session, 'notes.md')).toBeNull();
    ws.close();
    await new Promise<void>(done => ws.addEventListener('close', () => done(), { once: true }));
    expect(await client.probeShow(session, 'notes.md')).toBeNull();
    await expect(client.request({ type: 'show_open', ...session, target: 'notes.md' })).rejects.toThrow();
  });

  test('both hard-wrap fragments resolve on the daemon until a readable single-line target takes precedence', async () => {
    const session = { machineId: MACHINE, sessionId: 'workbox' };
    backend.iso.start(session.sessionId, ['cat'], { cwd: backend.repo });
    backend.relay.refreshSessionLists();
    await waitFor(() => backend.relay.machines.get(MACHINE).sessions.some((s: { sessionId: string }) => s.sessionId === session.sessionId), 'terminal session');
    const term = new Terminal({ cols: 60, rows: 5 });
    const leaf = 'validation.md';
    const prefix = 'reports/training/';
    await new Promise<void>(done => term.write('\x1b[32m⏺\x1b[0m ' + prefix + '\r\n  ' + leaf, done));
    const paths = async (row: number) => (await resolveCandidates(documentCandidates(term, row),
      target => client.probeShow(session, target))).map(c => c.path);
    try {
      expect(await paths(1)).toEqual([]);
      expect(await paths(2)).toEqual([]);
      const joined = backend.write(prefix + leaf, 'report');
      expect(await paths(1)).toEqual([joined]);
      expect(await paths(2)).toEqual([joined]);
      const single = backend.write(leaf, 'summary');
      expect(await paths(1)).toEqual([]);
      expect(await paths(2)).toEqual([single]);
    } finally { term.dispose(); }
  });

  test('看板目录进了清单（board/ 的 html、其它目录下的 index.html）；iframe 指向 relay 上的真实地址，沙箱与 relay 的头一致', async () => {
    mountPanel();
    await waitFor(() => row('board/index.html'), '清单');
    expect(row('board/page2.html')).toBeTruthy();
    expect(row('experiment_viz/index.html')).toBeTruthy();
    click(must(row('board/index.html'), 'board/index.html'));
    const src = await waitFor(() => frame()?.getAttribute('src'), 'iframe');
    expect(src).toMatch(/^\/preview\/p1\.[^/]+\/board\/index\.html$/);
    expect(must(frame(), 'iframe').getAttribute('sandbox')).toBe(SITE_SANDBOX);
    expect(must(frame(), 'iframe').hasAttribute('srcdoc')).toBe(false);
    const page = await fetchPreview(src);
    expect(page.status).toBe(200);
    expect(page.body).toBe(INDEX_HTML);
    expect(page.headers['content-security-policy']).toBe(`sandbox ${SITE_SANDBOX}`);
    // 不再走单文件方式：没有「没有加载」的提示，也没有旧版本说明
    expect(host.querySelector('[data-site-legacy]')).toBeNull();
    expect(button('复制路径')).toBeTruthy();
  });

  test('「新标签页」整页打开同一个预览地址（noopener）', async () => {
    const src = await openHtml('board/index.html');
    const opened: unknown[][] = [];
    const saved = window.open;
    window.open = ((...args: unknown[]) => { opened.push(args); return null; }) as typeof window.open;
    try {
      click(must(await waitFor(() => button('新标签页'), '新标签页按钮'), '新标签页'));
      expect(opened).toEqual([[new URL(src, window.location.href).href, '_blank', 'noopener,noreferrer']]);
    } finally {
      window.open = saved;
    }
  });

  test('自动刷新：页面取过的数据文件变了，重新载入 iframe 里当前那一页并提示「已更新」', async () => {
    const src = await openHtml('board/index.html');
    const base = baseOf(src);
    // 页面在 iframe 里跑：取数据，再点链接跳到第二页（Sec-Fetch-Dest: iframe 是浏览器给 iframe 导航带的头）
    await fetchPreview(src, { 'Sec-Fetch-Dest': 'iframe' });
    expect((await fetchPreview(`${base}board/data.json`, { 'Sec-Fetch-Dest': 'empty' })).status).toBe(200);
    await fetchPreview(`${base}board/page2.html`, { 'Sec-Fetch-Dest': 'iframe' });
    await sleep(3500);   // 一轮检查：什么都没变，iframe 不动
    const before = must(frame(), 'iframe');
    expect(before.getAttribute('src')).toBe(src);
    backend.write('board/data.json', '{"rows":[3,4,5]}');
    backend.touchLater('board/data.json', 7000);
    await waitFor(() => frame() !== before, 'iframe 重新载入', 10000);
    expect(must(frame(), 'iframe').getAttribute('src')).toBe(`${base}board/page2.html`);
    await waitFor(() => Array.from(host.querySelectorAll('[role="status"]')).some(n => n.textContent === '已更新'), '已更新');
  });

  test('页面里点了指向 markdown 的链接：中转页发来的消息让面板用 markdown 渲染器打开那一篇；别的窗口发的同形消息不理', async () => {
    await openHtml('board/index.html');
    const data = { source: 'hare-site-preview', type: 'open-doc', path: 'docs/design.md', hash: '数据流' };
    window.dispatchEvent(new window.MessageEvent('message', { data, source: window }));
    await sleep(200);
    expect(frame()).toBeTruthy();
    window.dispatchEvent(new window.MessageEvent('message', { data, source: must(frame(), 'iframe').contentWindow }));
    await waitFor(() => host.querySelector('[data-doc-viewer]')?.getAttribute('data-doc-viewer') === abs('docs/design.md')
      && host.querySelector('.md-body h1'), '面板里打开了 design.md');
    expect(frame()).toBeNull();
    click(must(backButton(), '回到上一篇'));
    await waitFor(() => frame(), '退回看板');
  });

  test('自动刷新时旧的一页留着，新的加载好才换上；连着变两次只等最后那次', async () => {
    const src = await openHtml('board/index.html');
    await fetchPreview(src, { 'Sec-Fetch-Dest': 'iframe' });
    const before = must(frame(), 'iframe');
    const all = () => Array.from(host.querySelectorAll<HTMLIFrameElement>('[data-doc-viewer] iframe'));
    backend.write('board/index.html', INDEX_HTML + '<p>1</p>');
    backend.touchLater('board/index.html', 9000);
    await waitFor(() => all().length === 2, '新的在后面加载', 10000);
    expect(all()[0]).toBe(before);
    const second = all()[1];
    click(must(button('刷新'), '刷新'));
    await waitFor(() => all()[1] !== second, '又变了：换成更新的那个');
    expect(all()[0]).toBe(before);
    const newest = all()[1];
    newest.dispatchEvent(new window.Event('load'));
    await waitFor(() => all().length === 1, '换上新的');
    expect(all()[0]).toBe(newest);          // 没有重新挂，不会再加载一遍
    backend.write('board/index.html', INDEX_HTML);
  }, 30000);

  test('连接断了又连上：看板还是同一个 iframe、同一张凭据；之后的变化照样发现', async () => {
    const src = await openHtml('board/index.html');
    await fetchPreview(src, { 'Sec-Fetch-Dest': 'iframe' });
    const before = must(frame(), 'iframe');
    const grants = backend.relay.site.tracked.size;
    ws.close();
    mountPanel({ client: createDocClient(null, { owner: client.owner }) });
    await sleep(100);
    expect(frame()).toBe(before);
    ws = await backend.openBrowser();
    client = createDocClient(ws, { owner: client.owner });
    mountPanel();
    await sleep(3500);
    expect(frame()).toBe(before);
    expect(before.getAttribute('src')).toBe(src);
    expect(backend.relay.site.tracked.size).toBe(grants);
    // relay 也重启过：它不记得这张凭据取过什么，重新载入一次才接得上
    backend.relay.site.tracked.clear();
    ws.close();
    ws = await backend.openBrowser();
    client = createDocClient(ws, { owner: client.owner });
    mountPanel();
    await waitFor(() => frame() !== before, '重新载入', 10000);
    expect(must(frame(), 'iframe').getAttribute('src')).toBe(src);
  }, 30000);

  /** 机器现在在不在，和 Dashboard 一样按 relay 的机器名单算。 */
  const support = () => siteSupport(['site/1'], backend.relay.machines.get(MACHINE));
  const reconnect = async () => {
    ws.close();
    ws = await backend.openBrowser();
    client = createDocClient(ws, { owner: client.owner });
  };

  test('relay 重启后浏览器先连上、开发机还没回来：看板留着原来那一页，等它回来才重新载入', async () => {
    const src = await openHtml('board/index.html');
    await fetchPreview(src, { 'Sec-Fetch-Dest': 'iframe' });
    const before = must(frame(), 'iframe');
    try {
      await backend.stopDaemon();
      backend.relay.site.tracked.clear();
      await reconnect();
      mountPanel({ sitePreview: support() });
      await waitFor(() => host.textContent?.includes('开发机离线'), '写明离线');
      await sleep(3500);
      expect((await fetchPreview(src)).status).not.toBe(200);   // 这时载入只会得到一页报错
      expect(host.querySelectorAll('iframe')).toHaveLength(1);
      expect(frame()).toBe(before);
      click(must(button('刷新'), '刷新'));
      await sleep(200);
      expect(frame()).toBe(before);
    } finally {
      await backend.startDaemon();
    }
    mountPanel({ sitePreview: support() });
    await waitFor(() => frame() !== before, '回来后重新载入', 10000);
    expect(host.textContent).not.toContain('开发机离线');
    expect((await fetchPreview(must(frame()?.getAttribute('src'), 'src'))).status).toBe(200);
  }, 30000);

  test('正要打开时开发机掉线：回来后自己接着打开，不用点重试', async () => {
    mountPanel();
    await waitFor(() => row('board/index.html') && host.querySelector('.md-body h1'), '清单和第一篇');
    try {
      await backend.stopDaemon();
      click(must(row('board/index.html'), 'board/index.html'));
      await waitFor(() => button('重试'), '申请不到凭据');
      mountPanel({ sitePreview: support() });
      await sleep(100);
      expect(frame()).toBeNull();
    } finally {
      await backend.startDaemon();
    }
    mountPanel({ sitePreview: support() });
    const src = await waitFor(() => frame()?.getAttribute('src'), 'iframe');
    expect((await fetchPreview(src)).status).toBe(200);
  }, 30000);

  test('凭据快到期时自动换一张新的并重新载入', async () => {
    const site = backend.relay.site;
    const saved = site.opts.tokenTtlMinutes;
    site.opts.tokenTtlMinutes = 0.5;   // 30 秒：一开始就落进「还剩不到 60 秒」的续期窗口
    try {
      const first = await openHtml('board/index.html');
      await waitFor(() => frame()?.getAttribute('src') !== first, '换了新凭据', 10000);
      expect(baseOf(must(frame()?.getAttribute('src'), 'src'))).not.toBe(baseOf(first));
      expect((await fetchPreview(must(frame()?.getAttribute('src'), 'src'))).status).toBe(200);
    } finally {
      site.opts.tokenTtlMinutes = saved;
    }
  });

  test('「目录」Tab 的预览（没有会话）同样直接浏览：项目根按文件所在的仓库定', async () => {
    root.render(
      <ThemeContext.Provider value={DARK}>
        <MarkdownPreview client={client} machineId={MACHINE} path={abs('board/page2.html')} visible sitePreview={SITE} />
      </ThemeContext.Provider>,
    );
    const src = await waitFor(() => frame()?.getAttribute('src'), 'iframe');
    expect(src).toMatch(/\/board\/page2\.html$/);
    expect((await fetchPreview(`${baseOf(src)}board/data.json`)).status).toBe(200);
  });

  test('有一端是旧版本：退回单文件方式（srcdoc），上方写明原因', async () => {
    mountPanel({ sitePreview: siteSupport(['site/1'], { capabilities: [] }) });
    await waitFor(() => row('board/index.html'), '清单');
    click(must(row('board/index.html'), 'board/index.html'));
    const legacy = await waitFor(() => host.querySelector('iframe[srcdoc]'), 'srcdoc 的 iframe');
    expect(legacy.getAttribute('sandbox')).toBe('allow-scripts');
    expect(frame()).toBeNull();
    expect(must(host.querySelector('[data-site-legacy]'), '旧版本说明').textContent).toMatch(/daemon 是旧版本/);
    expect(button('新标签页')).toBeUndefined();
  });

  test('申请不到预览凭据（文件不存在、点文件）：原位置写明原因，不出 iframe', async () => {
    backend.write('board/.secret.html', '<h1>x</h1>');
    for (const [rel, reason] of [['board/gone.html', '文件不存在'], ['board/.secret.html', '点文件']]) {
      root.render(
        <ThemeContext.Provider value={DARK}>
          <MarkdownPreview key={rel} client={client} machineId={MACHINE} path={abs(rel)} visible sitePreview={SITE} />
        </ThemeContext.Provider>,
      );
      const alert = await waitFor(() => Array.from(host.querySelectorAll('[role="alert"]'))
        .find(n => n.textContent?.startsWith('预览准备失败') && n.textContent.includes(reason)), rel);
      expect(alert.textContent).toContain(reason);
      expect(frame()).toBeNull();
    }
    root.render(
      <ThemeContext.Provider value={DARK}>
        <MarkdownPreview key="later" client={client} machineId={MACHINE} path={abs('board/later.html')} visible sitePreview={SITE} />
      </ThemeContext.Provider>,
    );
    const retry = await waitFor(() => button('重试'), '重试');
    backend.write('board/later.html', '<h1>来了</h1>');
    click(retry);
    await waitFor(() => frame(), '重试后打开');
  });
});

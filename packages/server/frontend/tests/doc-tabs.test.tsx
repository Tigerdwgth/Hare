// 右侧面板的标签（src/docs/doc-tabs.ts、SessionDocuments.tsx）在整页里的行为：什么开新标签、什么在标签内跳转、
// 切会话 / 收起 / 刷新之后还在不在。App 及以下全是真组件；替身只有宿主 API（support/dashboard-harness.js），由用例替 relay 回话。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import App from '../src/App.jsx';
import { inFront, NO_SESSION, useDocTabs, type DocTabs } from '../src/docs/doc-tabs';
import { signIn } from '../src/session-ticket';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';
import { $, $$, must } from './support/dom';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// 项目面板每画一次调一次 useFeishu：照常用真的，只数次数
const projectPaints = vi.hoisted(() => ({ count: 0 }));
vi.mock('../src/feishu-client', async (original) => {
  const real = await original<typeof import('../src/feishu-client')>();
  return { ...real, useFeishu: (...args: Parameters<typeof real.useFeishu>) => { projectPaints.count++; return real.useFeishu(...args); } };
});

interface Message { type: string; requestId: string; [field: string]: unknown }
let host: HTMLDivElement, root: Root, restoreHost: () => void;
let answered: number;
let machineUp: boolean;

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('token', 'tok');
  restoreHost = installDashboardHost();
});
afterEach(() => { act(() => root.unmount()); host.remove(); restoreHost(); });

const ws = () => must(FakeWebSocket.instances.at(-1), 'App 建的 WebSocket');
const emit = (msg: object) => act(async () => { ws().emit(msg); });
const click = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const key = (el: EventTarget, name: string) => act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })); });
const row = (cwd: string) => must($$(host, '.sess-item').find(e => e.textContent!.includes(cwd)), cwd);
const button = (text: string) => must($$(host, 'button').find(e => e.textContent!.trim() === text), text);

const FILES: Record<string, string> = {
  '/proj/a/README.md': '# 说明\n\n[设计](docs/design.md)',
  '/proj/a/docs/design.md': '# 设计',
  '/proj/a/plan.md': '# 计划',
  '/proj/a/docs/guide.md': '# 指南\n\n[安装说明](guide.md#安装) [开头](guide.md)\n\n## 安装',
};
/** 替 relay 和开发机回答页面发来的请求。 */
async function answer() {
  for (; answered < ws().sent.length; answered++) {
    const m = ws().sent[answered] as Message;
    if (m.type === 'list_project_docs') await emit({ ...m, type: 'project_docs', root: '/proj/a', git: true, capsHit: [], limits: {},
      docs: ['README.md', 'docs/design.md', 'docs/guide.md'].map(path => ({ path, kind: 'md', group: 'core', pinned: false, size: 9, mtime: 1, git: 'clean' })) });
    if (m.type === 'read_file') await emit({ ...m, type: 'file_content',
      ...(machineUp ? { content: FILES[m.path as string], mtime: 1, size: 9 } : { code: 'machine_unavailable', error: 'Machine unavailable' }) });
    if (m.type === 'show_open') await emit({ type: 'show_result', requestId: m.requestId, presentationId: null,
      item: { target: m.target, title: String(m.target).split('/').at(-1), kind: String(m.target).endsWith('.html') ? 'html' : 'md', at: 1, pinned: false } });
    if (m.type === 'site_grant') await emit({ type: 'site_granted', requestId: m.requestId, token: 't1', base: '/preview/t1/', url: '/preview/t1/board.html',
      root: '/proj/a', rel: 'board.html', expiresAt: Date.now() + 3_600_000 });
    if (m.type === 'doc_annotation') await emit({ type: 'doc_annotation_result', requestId: m.requestId,
      ...(machineUp ? { threads: [], username: 'kai' } : { code: 'annotation_offline', error: 'offline' }) });
  }
}
async function until<T>(fn: () => T, what: string): Promise<NonNullable<T>> {
  for (const end = Date.now() + 5000; Date.now() < end;) {
    await answer();
    const hit = fn();
    if (hit) return hit;
    await act(() => new Promise(resolve => setTimeout(resolve, 20)));
  }
  throw new Error(`超时：${what}`);
}

const panel = () => host.querySelector<HTMLElement>('.docs-panel[data-active="true"]');
const tabs = () => $$(must(panel(), '右侧面板'), '[role="tab"]').map(e => e.textContent);
const selected = () => panel()?.querySelector('[role="tab"][aria-selected="true"]')?.textContent;
const tab = (title: string) => must($$(panel()!, '[role="tab"]').find(e => e.textContent === title), title);
const body = () => panel()?.querySelector('.doc-tab-panel[data-active="true"] .md-body');
const heading = (text: string) => until(() => body()?.querySelector('h1')?.textContent === text, `正在看「${text}」`);
const openFromList = async (path: string) => {
  await click(tab('清单'));
  await click(await until(() => panel()!.querySelector(`[data-doc-path="${path}"]`), path));
};

const workbox = (capabilities?: string[]) => ({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/proj', capabilities }] });
const SESSIONS = { type: 'active_sessions', machineId: 'workbox', sessions: [
  { sessionId: 'alpha', cwd: '/proj/a', tool: 'claude' }, { sessionId: 'beta', cwd: '/proj/b', tool: 'claude' },
] };
interface Boot { features?: string[]; capabilities?: string[]; panel?: object }
async function connected({ features = ['show/1'], panel }: Boot = {}) {
  answered = 0;
  await act(async () => { ws().open(); });
  await emit({ type: 'whoami', role: 'user', username: 'kai', features });
  await emit({ type: 'project_folders', folders: [{ id: 'arm', name: '机械臂', parentId: null, panel }] });
}
async function boot(options: Boot = {}) {
  machineUp = true;
  await act(async () => { root.render(<App />); });
  await connected(options);
  await emit(workbox(options.capabilities));
  await emit(SESSIONS);
}
async function openPanel(options?: Boot) {
  await boot(options);
  await click(row('/proj/a'));
  await click(button('文档'));
  await until(() => panel()?.querySelector('[data-doc-path]'), '清单');
}

describe('标签', () => {
  test('清单里点开的各占一个标签，再点一次切过去；文内链接在本标签内跳转并能退回', async () => {
    await openPanel();
    expect(tabs()).toEqual(['清单']);
    await openFromList('README.md');
    await heading('说明');
    await openFromList('docs/design.md');
    await heading('设计');
    expect(tabs()).toEqual(['清单', 'README.md', 'design.md']);
    await openFromList('README.md');
    await heading('说明');
    expect(tabs()).toEqual(['清单', 'README.md', 'design.md']);
    expect(panel()!.querySelector('.doc-tab-panel[data-active="true"] [aria-label="回到上一篇"]')).toBeNull();

    await click(body()!.querySelector('a')!);
    await heading('设计');
    expect(tabs()).toEqual(['清单', 'design.md', 'design.md']);
    await click($(panel()!, '.doc-tab-panel[data-active="true"] [aria-label="回到上一篇"]'));
    await heading('说明');
    expect(tabs()).toEqual(['清单', 'README.md', 'design.md']);
  });

  test('agent 展示新内容：开新标签，正在看的那份还在', async () => {
    await openPanel();
    await openFromList('README.md');
    await heading('说明');
    await emit({ type: 'show_state', machineId: 'workbox', sessionId: 'alpha', presentationId: 'p1', presentationTarget: '/proj/a/plan.md', seen: false,
      entries: [{ target: '/proj/a/plan.md', title: '计划', kind: 'md', at: 2, pinned: false }] });
    await heading('计划');
    expect(tabs()).toEqual(['清单', 'README.md', '计划']);
    await until(() => (ws().sent as Message[]).some(m => m.type === 'show_seen' && m.presentationId === 'p1'), '回报看到了');
    await click(tab('README.md'));
    expect(body()!.querySelector('h1')!.textContent).toBe('说明');
  });

  test('会话文档：挂上的项常驻清单顶部，不弹出；点开进新标签，取下后退回最近展示', async () => {
    await openPanel();
    await emit({ type: 'show_state', machineId: 'workbox', sessionId: 'alpha', presentationId: null, presentationTarget: null, seen: false,
      entries: [{ target: '/proj/a/plan.md', title: '计划', kind: 'md', at: 2, pinned: true },
        { target: '/proj/a/README.md', title: '说明', kind: 'md', at: 1, pinned: false }] });
    const attached = await until(() => panel()!.querySelector('.show-attached'), '会话文档');
    expect(attached.querySelector('h3')!.textContent).toBe('会话文档');
    expect($$(attached, '.show-history-title strong').map(e => e.textContent)).toEqual(['计划']);
    expect(tabs()).toEqual(['清单']);
    await click(button('最近展示'));
    expect($$(panel()!, '.show-history:not(.show-attached) .show-history-title strong').map(e => e.textContent)).toEqual(['说明']);
    await click($(attached, '[aria-label="从会话取下"]'));
    expect((ws().sent as Message[]).find(m => m.type === 'show_pin')).toMatchObject({ target: '/proj/a/plan.md', pinned: false });
    await click($(attached, '.show-history-title'));
    await heading('计划');
    expect(tabs()).toEqual(['清单', 'plan.md']);
  });

  test('切走、换会话、收起面板再回来：内容是同一个节点，没有重新读', async () => {
    await openPanel();
    await openFromList('README.md');
    await heading('说明');
    const node = body();
    await click(tab('清单'));
    await click(tab('README.md'));
    expect(body()).toBe(node);
    await click(row('/proj/b'));
    expect(panel()).toBeNull();          // 每个会话各记各的开关
    await click(row('/proj/a'));
    expect(body()).toBe(node);
    await click($(panel()!, '[aria-label="收起右侧面板"]'));
    expect(panel()).toBeNull();
    await click(button('文档'));
    expect(body()).toBe(node);
  });

  test('关闭：当前标签关掉后看右边那个，没有就看左边，最后回到清单；中键和 Delete 同样能关', async () => {
    await openPanel();
    await openFromList('README.md');
    await openFromList('docs/design.md');
    await until(() => tabs().length === 3, '两个标签');
    await click(tab('README.md'));
    await click($(panel()!, '[aria-label="关闭标签「README.md」"]'));
    expect([tabs(), selected()]).toEqual([['清单', 'design.md'], 'design.md']);
    await openFromList('README.md');
    await until(() => tabs().length === 3, '重新打开');
    await act(async () => { tab('README.md').dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 })); });
    expect([tabs(), selected()]).toEqual([['清单', 'design.md'], 'design.md']);
    await key(tab('design.md'), 'Delete');
    expect([tabs(), selected()]).toEqual([['清单'], '清单']);
    await key(tab('清单'), 'Delete');
    expect(tabs()).toEqual(['清单']);
  });

  test('打开的文档头部自带关闭按钮，关掉的就是这个标签', async () => {
    await openPanel();
    await openFromList('README.md');
    await openFromList('docs/design.md');
    await until(() => tabs().length === 3, '两个标签');
    await click(tab('README.md'));
    const header = must(panel()!.querySelector('.doc-tab-panel[data-active="true"] .show-header'), '文档头部');
    await click(must($$(header, 'button').find(b => b.getAttribute('aria-label') === '关闭标签'), '头部的关闭按钮'));
    expect([tabs(), selected()]).toEqual([['清单', 'design.md'], 'design.md']);
  });

  test('项目文件夹标签：面板头部的关闭按钮关掉这个标签', async () => {
    await openPanel();
    await emit({ type: 'project_folders', folders: [{ id: 'arm', name: '机械臂', parentId: null, panel: { todos: [], documents: [] } }] });
    await click(must($$(host, 'button').find(b => b.getAttribute('aria-label') === '项目面板'), '侧栏的项目按钮'));
    await until(() => tabs().includes('机械臂'), '项目标签');
    const close = await until(() => panel()!.querySelector('[data-folder-project-panel] header button[aria-label="关闭项目面板"]'), '项目面板的关闭按钮');
    await click(close);
    expect(tabs()).toEqual(['清单']);
  });

  test('别的会话、开发机负载有变化时，开着的项目面板不重画；关闭按钮照样关掉自己', async () => {
    await openPanel({ panel: { todos: [], documents: [] } });
    await click(must($$(host, 'button').find(b => b.getAttribute('aria-label') === '项目面板'), '侧栏的项目按钮'));
    await until(() => panel()!.querySelector('[data-folder-project-panel]'), '项目面板');
    const noise = async () => {
      const before = projectPaints.count;
      for (let i = 1; i <= 3; i++) {
        await emit({ type: 'machine_stats', machineId: 'workbox', stats: { cpu: i * 10, mem: 40, load1: i, cores: 8, at: Date.now() } });
        await emit({ ...SESSIONS, sessions: SESSIONS.sessions.map(s => s.sessionId === 'beta' ? { ...s, title: `beta ${i}`, mtime: i } : s) });
      }
      return projectPaints.count - before;
    };
    expect(projectPaints.count).toBeGreaterThan(0);
    expect(await noise()).toBe(0);
    await click(tab('清单'));
    expect(await noise()).toBe(0);
    await click(tab('机械臂'));
    await click($(panel()!, '[data-folder-project-panel] header button[aria-label="关闭项目面板"]'));
    expect(tabs()).toEqual(['清单']);
  });

  test('方向键在标签间走；展开时 Esc 回到并排', async () => {
    await openPanel();
    await openFromList('README.md');
    await heading('说明');
    await until(() => document.activeElement?.matches('.xterm-helper-textarea'), '终端就绪并拿到焦点');
    await key(tab('README.md'), 'ArrowRight');
    expect(selected()).toBe('清单');
    expect(document.activeElement).toBe(tab('清单'));
    await key(tab('清单'), 'ArrowLeft');
    expect(selected()).toBe('README.md');
    await click(button('展开'));
    expect($(host, '[data-docs-shell]').dataset.docsShell).toBe('expanded');
    await key(window, 'Escape');
    expect($(host, '[data-docs-shell]').dataset.docsShell).toBe('side');
    await key(window, 'Escape');         // 并排时 Esc 不归面板管
    expect(selected()).toBe('README.md');
  });

  test('刷新页面：标签都在，只加载正在看的那个，其余点到才读', async () => {
    await openPanel();
    await openFromList('README.md');
    await openFromList('docs/design.md');
    await heading('设计');
    act(() => root.unmount());
    root = createRoot(host);
    await boot();
    await click(row('/proj/a'));
    await heading('设计');
    expect(tabs()).toEqual(['清单', 'README.md', 'design.md']);
    const reads = () => (ws().sent as Message[]).filter(m => m.type === 'read_file').map(m => m.path);
    expect(reads()).toEqual(['/proj/a/docs/design.md']);
    await click(tab('README.md'));
    await heading('说明');
    expect(new Set(reads())).toEqual(new Set(['/proj/a/docs/design.md', '/proj/a/README.md']));
  });

  test('在另一个浏览器标签页里换了人登录：上一个人的标签不留给他；刷新页面还是同一次登录，标签都在', async () => {
    await openPanel();
    await openFromList('README.md');
    await heading('说明');
    act(() => root.unmount());
    root = createRoot(host);
    // 退出和登录都发生在别的标签页：这一页的 sessionStorage 没人动过
    signIn('tok-bob');
    await boot();
    await click(row('/proj/a'));
    if (!panel()) await click(button('文档'));
    await until(() => panel()?.querySelector('[data-doc-path]'), '清单');
    expect(tabs()).toEqual(['清单']);
    await openFromList('docs/design.md');
    await heading('设计');
    act(() => root.unmount());
    root = createRoot(host);
    await boot();
    await click(row('/proj/a'));
    await heading('设计');
    expect(tabs()).toEqual(['清单', 'design.md']);
  });

  test('会话改名：标签跟着走', async () => {
    await openPanel();
    await openFromList('README.md');
    await heading('说明');
    await emit({ type: 'session_renamed', machineId: 'workbox', oldSessionId: 'alpha', newSessionId: 'gamma' });
    await until(() => panel() || host.querySelector('button.view-pill[aria-pressed="false"]'), '改名后的页面');
    if (!panel()) await click(button('文档'));
    await heading('说明');
    expect(tabs()).toEqual(['清单', 'README.md']);
  });
});

const type = (field: HTMLInputElement | HTMLTextAreaElement, text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, text);
  field.dispatchEvent(new Event('input', { bubbles: true }));
});

describe('再打开一次同一个锚点', () => {
  /** jsdom 没有布局：「安装」这个标题摆在正文第 300 像素处，正文滚了多少它就上移多少。 */
  function layOut() {
    const box = $(panel()!, '.doc-tab-panel[data-active="true"] [data-doc-scroll]');
    const install = must(box.querySelector('h2'), '「安装」标题');
    install.getBoundingClientRect = () => new DOMRect(0, 300 - box.scrollTop, 100, 20);
    return box;
  }
  /** 用户自己滚开：滚轮一动，刚才那次跳转就不再守着位置。 */
  function scrollAway(box: HTMLElement) {
    box.dispatchEvent(new Event('wheel'));
    box.scrollTop = 900;
  }
  const install = () => must(body()!.querySelector('a'), '「安装说明」链接');

  test('标签里：同一个链接再点一次又滚过去；从清单再点开没带锚点的，留在正在看的地方', async () => {
    await openPanel();
    await openFromList('docs/guide.md');
    await heading('指南');
    const box = layOut();
    for (const time of ['第一次', '第二次']) {
      scrollAway(box);
      await click(install());
      await until(() => box.scrollTop === 300, `${time}滚到「安装」`);
    }
    // 正文里点不带锚点的链接：回到开头
    await click(must(body()!.querySelectorAll('a')[1], '「开头」链接'));
    await until(() => box.scrollTop === 0, '回到开头');
    await click(install());
    await until(() => box.scrollTop === 300, '又滚到「安装」');
    // 上次是带着锚点来的，从清单再点开也一样留着
    scrollAway(box);
    await click(tab('清单'));
    await openFromList('docs/guide.md');
    await until(() => selected() === 'guide.md', '切回来');
    expect(panel()!.contains(box)).toBe(true);
    expect(box.scrollTop).toBe(900);
    await openFromList('docs/design.md');
    await heading('设计');
    const other = $(panel()!, '.doc-tab-panel[data-active="true"] [data-doc-scroll]');
    other.scrollTop = 500;
    await openFromList('docs/design.md');
    await until(() => selected() === 'design.md', '切回来');
    expect(panel()!.contains(other)).toBe(true);
    expect(other.scrollTop).toBe(500);
  });

  test('项目面板里：同一个链接再点一次又滚过去，查看器不重新挂', async () => {
    await openPanel({ features: ['show/1'], capabilities: ['local-docs/1'],
      panel: { todos: [], documents: [{ kind: 'local', id: 'guide', machineId: 'workbox', path: '/proj/a/docs/guide.md', name: '指南' }] } });
    await click(must($$(host, 'button').find(b => b.getAttribute('aria-label') === '项目面板'), '侧栏的项目按钮'));
    await click(await until(() => panel()!.querySelector('button[title="/proj/a/docs/guide.md"]'), '项目里的文档'));
    await heading('指南');
    await click(install());
    await heading('指南');
    const box = layOut();
    scrollAway(box);
    await click(install());
    await until(() => box.scrollTop === 300, '又滚到「安装」');
    expect(panel()!.contains(box)).toBe(true);
  });
});

// 顺序照 relay.js：机器断开时先发一份没有它的名单；连回来时先报机器、能力还是空的，收到 register 才补上。
describe('daemon 或 relay 重启的那几秒', () => {
  const capabilities = ['local-docs/1', 'site/1'];
  const options: Boot = { features: ['show/1', 'site/1'], capabilities,
    panel: { todos: [], documents: [{ kind: 'local', id: 'readme', machineId: 'workbox', path: '/proj/a/README.md', name: '说明' }] } };
  const subscribes = () => (ws().sent as Message[]).filter(m => m.type === 'doc_annotation' && m.action === 'subscribe').length;
  async function daemonLeaves() {
    machineUp = false;
    await emit({ type: 'machine_list', machines: [] });
  }
  async function relayRestarts() {
    machineUp = false;
    const before = ws();
    await act(async () => { before.close(); });
    await until(() => ws() !== before, '重新建连');
    await connected(options);
    await emit({ type: 'machine_list', machines: [] });
  }
  async function daemonReturns() {
    await emit(workbox([]));
    await answer();
    machineUp = true;
    await emit(workbox(capabilities));
    await emit(SESSIONS);
  }
  const restarts = [['daemon 重启', daemonLeaves], ['relay 重启', relayRestarts]] as const;

  test.each(restarts)('%s：正在写的批注、选中的原文和正文都还在，机器回来后重新订阅', async (_, leaves) => {
    await openPanel(options);
    await click(must($$(host, 'button').find(b => b.getAttribute('aria-label') === '项目面板'), '侧栏的项目按钮'));
    await click(await until(() => panel()!.querySelector('button[title="/proj/a/README.md"]'), '项目里的文档'));
    await heading('说明');
    // 刚画出来的正文可能马上重画一次，选中的那段就没了：选到「批注」出来为止
    await until(() => {
      const text = body()!.querySelector('h1')!.firstChild!;
      act(() => {
        getSelection()!.setBaseAndExtent(text, 0, text, 2);
        document.dispatchEvent(new Event('selectionchange'));
      });
      return $$(host, 'button').some(b => b.textContent === '批注');
    }, '「批注」按钮');
    await click(button('批注'));
    const field = $(panel()!, '.annotation-list textarea', HTMLTextAreaElement);
    await type(field, '这里写错了');
    const shown = body();
    const offline = () => panel()?.querySelector('.folder-doc-viewer > [role="status"]')?.textContent;
    await leaves();
    await until(() => offline() === '开发机离线', '离线提示');
    expect(panel()!.contains(field)).toBe(true);
    const before = subscribes();
    await daemonReturns();
    await until(() => subscribes() > before, '重新订阅');
    await until(() => !panel()!.querySelector('.annotation-list [role="alert"]'), '订阅上了');
    expect(offline()).toBeUndefined();
    expect(panel()!.contains(field)).toBe(true);
    expect(field.value).toBe('这里写错了');
    expect($(panel()!, '.annotation-list blockquote').textContent).toBe('说明');
    expect(body()).toBe(shown);
  });

  test.each(restarts)('%s：会话里打开的 HTML 看板还是同一个 iframe，不闪旧版本说明', async (_, leaves) => {
    await openPanel(options);
    const path = $(panel()!, '.show-open input', HTMLInputElement);
    await type(path, '/proj/a/board.html');
    await act(async () => { path.form!.requestSubmit(); });
    const frame = await until(() => panel()!.querySelector('iframe[data-site-frame]'), '看板');
    const intact = () => {
      expect(panel()!.querySelector('iframe[data-site-frame]')).toBe(frame);
      expect(panel()!.querySelector('[data-site-legacy]')).toBeNull();
    };
    await leaves();
    intact();
    await emit(workbox([]));
    intact();
    await daemonReturns();
    intact();
    // 真的换成了旧 daemon：退回单文件方式
    await emit(workbox(['stats/1']));
    expect(panel()!.querySelector('iframe[data-site-frame]')).toBeNull();
    expect(panel()!.querySelector('[data-site-legacy]')).not.toBeNull();
  });
});

describe('标签归哪一组（useDocTabs）', () => {
  let tabs: DocTabs;
  function Holder({ onTabs }: { onTabs: (tabs: DocTabs) => void }) { onTabs(useDocTabs()); return null; }
  const start = () => act(async () => root.render(<Holder onTabs={now => { tabs = now; }} />));
  const run = (change: () => void) => act(async () => change());
  /** 一组里的标签，眼前那个加星号；项目标签后面是它开着哪份文档 */
  const group = (scope: string) => {
    const { tabs: open, active } = tabs.groups[scope] ?? { tabs: [], active: null };
    return open.map(tab => (tab.kind === 'project' ? [tab.folderId, tab.navigation?.visits[tab.navigation.index]?.documentId].filter(Boolean).join(':') : tab.kind === 'file' ? tab.path : tab.visits.at(-1)!.item.target)
      + (tab.id === active ? '*' : ''));
  };

  test('一页并给会话：在它那里翻到眼前；收着的（show 为 false）只留下标签，眼前还是原来那一个', async () => {
    await start();
    await run(() => { tabs.openFile('alpha', 'workbox', '/proj/a/README.md'); tabs.openProject(NO_SESSION, 'arm'); });
    await run(() => tabs.move(NO_SESSION, 'alpha', false));
    expect([group('alpha'), group(NO_SESSION)]).toEqual([['/proj/a/README.md*', 'arm'], []]);
    await run(() => tabs.openFile(NO_SESSION, 'workbox', '/proj/a/plan.md'));
    await run(() => tabs.move(NO_SESSION, 'alpha'));
    expect(group('alpha')).toEqual(['/proj/a/README.md', 'arm', '/proj/a/plan.md*']);
    // 那边看的是清单：还是清单
    await run(() => tabs.openProject(NO_SESSION, 'arm'));
    await run(() => tabs.move(NO_SESSION, 'beta', false));
    expect(group('beta')).toEqual(['arm']);
  });

  test('项目页里开着哪份文档记在它的标签上：两个会话各看各的，换标签、刷新之后还在', async () => {
    await start();
    await run(() => { tabs.openProject('alpha', 'arm'); tabs.openProject('beta', 'arm', { visits: [{ documentId: 'plan' }], index: 0 }); });
    const { id } = tabs.groups.alpha.tabs[0];
    await run(() => tabs.navigate('alpha', id, before => ({ visits: [...before.visits, { documentId: 'spec' }], index: before.visits.length })));
    expect([group('alpha'), group('beta')]).toEqual([['arm:spec*'], ['arm:plan*']]);
    act(() => root.unmount());
    root = createRoot(host);
    await start();
    expect([group('alpha'), group('beta')]).toEqual([['arm:spec*'], ['arm:plan*']]);
    await run(() => tabs.select('alpha', null));
    await run(() => tabs.select('alpha', id));
    expect(group('alpha')).toEqual(['arm:spec*']);
  });

  test('链接点名的那份是不是就在眼前：认眼前的标签和它翻到的那一份；只点名项目的，是这个项目就算', async () => {
    await start();
    const plan = { documentId: 'plan' }, spec = { documentId: 'spec', url: 'https://example.com/spec' };
    await run(() => { tabs.openProject('alpha', 'arm', { visits: [plan, spec], index: 1 }); tabs.openProject('beta', 'arm'); });
    const { alpha, beta, gamma } = tabs.groups;
    expect([inFront(alpha, 'arm', spec), inFront(alpha, 'arm'), inFront(beta, 'arm')]).toEqual([true, true, true]);
    expect([inFront(alpha, 'arm', plan), inFront(alpha, 'arm', { ...spec, url: 'https://example.com/other' }), inFront(alpha, 'leg'),
      inFront(beta, 'arm', plan), inFront(gamma, 'arm')]).toEqual([false, false, false, false, false]);
    await run(() => tabs.select('alpha', null));
    expect(inFront(tabs.groups.alpha, 'arm', spec)).toBe(false);
  });
});

describe('没有打开会话时从「目录」打开文件', () => {
  test('右侧只有这个文件的标签；接着打开会话，标签跟进那个会话，终端露在左边', async () => {
    await boot();
    await click(must($$(host, 'button.tab-btn').find(b => b.textContent === '目录'), '目录'));
    await until(() => (ws().sent as Message[]).some(m => m.type === 'list_dir'), '列目录');
    const request = (ws().sent as Message[]).find(m => m.type === 'list_dir')!;
    await emit({ ...request, type: 'dir_entries', entries: [{ name: 'plan.md', path: '/proj/a/plan.md', type: 'file' }] });
    await click(button('plan.md'));
    await heading('计划');
    expect(tabs()).toEqual(['plan.md']);
    await click(must($$(host, 'button.tab-btn').find(b => b.textContent!.startsWith('会话')), '会话'));
    await click(row('/proj/a'));
    await until(() => panel() && tabs().length === 2, '标签跟进会话');
    expect([tabs(), selected()]).toEqual([['清单', 'plan.md'], 'plan.md']);
    expect($(host, '[data-docs-shell]').dataset.docsShell).toBe('side');
  });
});

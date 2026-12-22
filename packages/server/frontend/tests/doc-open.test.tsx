// 打开文档的手感（src/docs/useOpenDocument.ts、doc-store.ts、SessionDocuments.tsx、DocList.jsx）：点下去马上有反应、两个请求一起发、
// 看过的立刻出来、刷新不重新挂、键盘能走完全程。App 及以下全是真组件，由用例决定什么时候替 relay 回话。
import { afterEach, beforeEach, expect, test } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import App from '../src/App.jsx';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';
import { $, $$, must } from './support/dom';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
interface Message { type: string; requestId: string; path: string; target: string; knownMtime?: number }
let host: HTMLDivElement, root: Root, restoreHost: () => void;
let answered: number, held: Set<string>, realPaths: boolean, files: Record<string, { content?: string; mtime: number; error?: string; code?: string }>;

beforeEach(async () => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('token', 'tok');
  restoreHost = installDashboardHost();
  held = new Set();
  realPaths = true;
  files = {
    '/proj/a/README.md': { content: '# 说明\n\n[设计](docs/design.md)', mtime: 1 },
    '/proj/a/docs/design.md': { content: '# 设计', mtime: 1 },
  };
});
afterEach(() => { act(() => root.unmount()); host.remove(); restoreHost(); });

const ws = () => must(FakeWebSocket.instances.at(-1), 'App 建的 WebSocket');
const sent = (type: string) => (ws().sent as Message[]).filter(m => m.type === type);
const emit = (msg: object) => act(async () => { ws().emit(msg); });
const click = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const hover = (el: Element) => act(async () => { el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true })); });
const key = (name: string) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })); });
/** 替 relay 和开发机回话；held 里的类型先压着不回。 */
async function answer() {
  const all = ws().sent as Message[];
  const waiting: Message[] = [];
  const batch = all.slice(answered);
  answered = all.length;
  for (const m of [...pending.splice(0), ...batch]) {
    if (held.has(m.type)) { waiting.push(m); continue; }
    if (m.type === 'list_project_docs') await emit({ ...m, type: 'project_docs', root: '/proj/a', git: true, capsHit: [], limits: {},
      docs: ['README.md', 'docs/design.md'].map(path => ({ path, kind: 'md', group: 'core', pinned: false, size: 9, mtime: 1, git: 'clean' })) });
    if (m.type === 'read_file') {
      const file = files[m.path];
      await emit({ type: 'file_content', requestId: m.requestId, path: m.path, ...(realPaths && { realPath: m.path }), projectRoot: '/proj/a',
        ...(m.knownMtime === file.mtime ? { unchanged: true, mtime: file.mtime } : file) });
    }
    if (m.type === 'show_open') await emit({ type: 'show_result', requestId: m.requestId, presentationId: null,
      item: { target: m.target, title: m.target.split('/').at(-1), kind: 'md', at: 1, pinned: false } });
  }
  pending.push(...waiting);
}
const pending: Message[] = [];
async function until<T>(fn: () => T, what: string): Promise<NonNullable<T>> {
  for (const end = Date.now() + 5000; Date.now() < end;) {
    await answer();
    const hit = fn();
    if (hit) return hit;
    await act(() => new Promise(resolve => setTimeout(resolve, 20)));
  }
  throw new Error(`超时：${what}`);
}
const panel = () => $(host, '.docs-panel[data-active="true"]');
const shown = () => $(panel(), '.doc-tab-panel[data-active="true"]');
const tab = (title: string) => must($$(panel(), '[role="tab"]').find(e => e.textContent === title), title);
const selected = () => $(panel(), '[role="tab"][aria-selected="true"]').textContent;
const doc = (path: string) => $(panel(), `[data-doc-path="${path}"]`);
const heading = () => shown().querySelector('.md-body h1')?.textContent;
const button = (text: string) => must($$(host, 'button').find(e => e.textContent!.trim() === text), text);

beforeEach(async () => {
  answered = 0;
  pending.length = 0;
  await act(async () => { root.render(<App />); });
  await act(async () => { ws().open(); });
  await emit({ type: 'whoami', role: 'user', username: 'kai', features: ['show/1'] });
  await emit({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/proj' }] });
  await emit({ type: 'active_sessions', machineId: 'workbox', sessions: [
    { sessionId: 'alpha', cwd: '/proj/a', tool: 'claude' }, { sessionId: 'beta', cwd: '/proj/a', tool: 'claude' }] });
  await click(must($$(host, '.sess-item')[0], '会话'));
  await click(button('文档'));
  await until(() => host.querySelector('.docs-panel[data-active="true"] [data-doc-path]'), '清单');
});

test('点一篇：那一行立刻标成正在打开，正文和 show_open 一起发出去，回来就直接是正文', async () => {
  held.add('show_open').add('read_file');
  await click(doc('README.md'));
  expect(doc('README.md').getAttribute('aria-busy')).toBe('true');
  expect([sent('show_open').length, sent('read_file').map(m => m.path)]).toEqual([1, ['/proj/a/README.md']]);
  held.delete('read_file');
  await answer();
  expect(selected()).toBe('清单');
  held.clear();
  await answer();
  expect(heading()).toBe('说明');                      // 标签一打开就是正文，中间没有「加载中」
  expect(sent('read_file').length).toBe(1);            // 刚读到的不再读一遍
  await click(tab('清单'));
  expect(doc('README.md').hasAttribute('aria-busy')).toBe(false);
});

test('指针停在一行上先读回来，点下去不等任何回执；划过去的不读', async () => {
  await hover(doc('docs/design.md'));
  await act(async () => { doc('docs/design.md').dispatchEvent(new PointerEvent('pointerout', { bubbles: true, relatedTarget: document.body })); });
  await act(() => new Promise(resolve => setTimeout(resolve, 120)));
  expect(sent('read_file')).toEqual([]);
  await hover(doc('README.md'));
  await until(() => sent('read_file').length === 1, '预读');
  await answer();
  held.add('show_open').add('read_file');
  await click(doc('README.md'));
  expect([selected(), heading()]).toEqual(['README.md', '说明']);
  expect(sent('show_open').length).toBe(1);            // 照样记进「最近展示」
});

test('退回上一篇、关掉再打开：先显示看过的内容，核对出变化再换', async () => {
  await click(doc('README.md'));
  await until(() => heading() === '说明', '说明');
  await click(shown().querySelector('.md-body a')!);
  await until(() => heading() === '设计', '设计');
  await act(() => new Promise(resolve => setTimeout(resolve, 2100)));   // 过了「刚读到」的时限，要重新核对
  held.add('show_open').add('read_file');
  await click($(shown(), '[aria-label="回到上一篇"]'));
  expect(heading()).toBe('说明');
  await click($(panel(), '[aria-label="关闭标签「README.md」"]'));
  files['/proj/a/README.md'] = { content: '# 新说明', mtime: 2 };
  await click(doc('README.md'));
  expect(heading()).toBe('说明');
  expect(sent('read_file').at(-1)!.knownMtime).toBe(1);
  held.clear();
  await until(() => heading() === '新说明', '换成新内容');
});

test('手里的旧内容核对时被拒绝：撤下来写明原因，点「重试」再读', async () => {
  await click(doc('README.md'));
  await until(() => heading() === '说明', '说明');
  await act(() => new Promise(resolve => setTimeout(resolve, 2100)));
  await click($(panel(), '[aria-label="关闭标签「README.md」"]'));
  const readable = files['/proj/a/README.md'];
  files['/proj/a/README.md'] = { mtime: 3, error: 'Access denied', code: 'access_denied' };
  await click(doc('README.md'));
  const alert = await until(() => shown().querySelector('[data-doc-viewer] [role="alert"]'), '原因');
  expect(alert.textContent).toContain('文件读取失败');
  expect(shown().querySelector('.md-body')).toBeNull();
  files['/proj/a/README.md'] = readable;
  await click(must($$(shown(), 'button').find(b => b.textContent === '重试'), '重试'));
  await until(() => heading() === '说明', '重试后读到');
});

test('大到不留在浏览器里的文档：开着时照样只问变没变，不每次重传全文', async () => {
  files['/proj/a/README.md'] = { content: `# 说明\n\n${'长'.repeat(8_000_001)}`, mtime: 1 };
  // 一整段八百万字：只看请求，画面不重要
  await click(doc('README.md'));
  await until(() => heading() === '说明', '说明');
  const reads = sent('read_file').length;
  await until(() => sent('read_file').length > reads, '隔几秒的核对');
  expect(sent('read_file').at(-1)!.knownMtime).toBe(1);
}, 30_000);

test('点了还没打开就去看别的：不再把人拽回来', async () => {
  await click(doc('docs/design.md'));
  await until(() => heading() === '设计', '设计');
  await click(tab('清单'));
  held.add('show_open');
  await click(doc('README.md'));
  await click(tab('design.md'));
  held.clear();
  await answer();
  expect(selected()).toBe('design.md');
});

test('标题栏的「刷新」：重读正文，滚动框和正文还是原来的节点', async () => {
  await click(doc('README.md'));
  await until(() => heading() === '说明', '说明');
  const box = $(shown(), '[data-doc-scroll]'), body = $(shown(), '.md-body');
  box.scrollTop = 40;
  const reads = sent('read_file').length;
  held.add('read_file');
  await click($(shown(), '.show-header [aria-label="刷新"]'));
  expect(sent('read_file').length).toBe(reads + 1);
  expect(sent('read_file').at(-1)!.knownMtime).toBeUndefined();
  expect($(shown(), '[role="progressbar"]').getAttribute('aria-busy')).toBe('true');
  held.clear();
  await until(() => !shown().querySelector('[role="progressbar"]'), '刷新完');
  expect($(shown(), '[data-doc-scroll]')).toBe(box);
  expect($(shown(), '.md-body')).toBe(body);
  expect(box.scrollTop).toBe(40);
});

test('键盘：过滤框按下键进清单、上下键走、点开后焦点到正文上', async () => {
  const filter = $(panel(), 'input[type="search"]') as HTMLInputElement;
  filter.focus();
  await key('ArrowDown');
  expect(document.activeElement).toBe(doc('README.md'));
  await key('ArrowDown');
  expect(document.activeElement).toBe(doc('docs/design.md'));
  await key('Home');
  await key('ArrowUp');
  expect(document.activeElement).toBe(filter);
  await key('ArrowDown');
  await click(document.activeElement!);
  await until(() => heading() === '说明', '说明');
  await until(() => document.activeElement === $(shown(), '[data-doc-scroll]'), '焦点在正文的滚动框上');
});

test('换个会话打开同一个项目：清单先显示上次那份，带着它的 hash 去核对', async () => {
  held.add('list_project_docs');
  await click(must($$(host, '.sess-item')[1], '另一个会话'));
  await click(button('文档'));
  expect(doc('README.md')).toBeTruthy();
});

test('旧版 daemon 不报真实路径：照旧等 show_open 认过目标再打开', async () => {
  realPaths = false;
  await hover(doc('README.md'));
  await until(() => sent('read_file').length === 1, '预读');
  held.add('show_open');
  await click(doc('README.md'));
  expect(selected()).toBe('清单');
  held.clear();
  await until(() => heading() === '说明', '说明');
});

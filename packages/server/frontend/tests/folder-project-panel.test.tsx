import { beforeAll, afterAll, test, expect } from 'vitest';
import { act, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { requireServer } from './support/server-source';
import FolderProjectPanel, { TodoBadge } from '../src/FolderProjectPanel';
import type { FolderPanelData } from '../src/FolderProjectPanel';
const { startTaskRelay } = requireServer('tests/helpers/task-relay.js');
const store = requireServer('session-folders.mts');
let h: Awaited<ReturnType<typeof startTaskRelay>>;
const originalFetch = globalThis.fetch;
beforeAll(async () => {
  h = await startTaskRelay({ users: [['alice', 'password']], machines: [] }); store.init(h.dataDir);
  // jsdom has no origin for Node fetch; requests still use real HTTP and authentication.
  globalThis.fetch = (url, init) => originalFetch(new URL(String(url), `http://127.0.0.1:${h.port}`).href, init);
});
afterAll(async () => { globalThis.fetch = originalFetch; await h.stop(); store._resetForTest(); });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
interface Folder { id: string; name: string; panel: FolderPanelData }
async function until(fn: () => boolean) {
  const end = Date.now() + 5000;
  while (!fn()) { if (Date.now() > end) throw new Error('UI did not update'); await act(async () => { await new Promise(r => setTimeout(r, 10)); }); }
}
const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); };
async function fill(el: HTMLInputElement, value: string) {
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
}
test('real panel + relay: add, completion, editing, sorting, deletion, preferences and disconnected links', async () => {
  const folder: Folder = store.createFolder('alice', 'Project');
  const socket = await h.browser('alice');
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  let launched = '';
  const setLaunched = (id: string) => { launched = id; };
  function Screen() {
    const [current, setCurrent] = useState(folder);
    useEffect(() => { const receive = (raw: Uint8Array) => { const m = JSON.parse(String(raw)); if (m.type === 'project_folders') setCurrent(m.folders.find((f: Folder) => f.id === folder.id)); }; socket.on('message', receive); return () => { socket.off('message', receive); }; }, []);
    return <><TodoBadge panel={current.panel} /><FolderProjectPanel folder={current} token={h.jwts.alice} mobile onLaunch={() => setLaunched(current.id)} onClose={() => {}} /></>;
  }
  const field = (label: string) => host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!;
  const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label || b.getAttribute('aria-label') === label)!;
  const submit = async (index: number) => act(async () => { host.querySelectorAll('form')[index].dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  const todos = () => store.listFolders('alice')[0].panel.todos;
  // Store writes and WebSocket broadcasts can precede the HTTP response that
  // clears busy. Observe both the rendered result and enabled controls before
  // the next interaction; clicking a disabled button is intentionally a no-op.
  const settled = (fn: () => boolean) => until(() => fn() && !field('添加待办，回车确认').disabled);
  try {
    await act(async () => root.render(<Screen />));
    await click(button('新建会话'));
    expect(launched).toBe(folder.id);
    expect(host.textContent).toContain('尚未连接飞书');
    expect(button('新建飞书文档')).toBeUndefined();
    expect(host.querySelector('[data-todo-badge]')).toBeNull();
    await fill(field('添加待办，回车确认'), 'First'); await submit(0);
    await settled(() => host.querySelector('[data-todo-badge]')?.textContent === '1');
    await fill(field('添加待办，回车确认'), 'Second'); await submit(0);
    await settled(() => host.querySelector('[data-todo-badge]')?.textContent === '2');
    await click(button('下移')); await settled(() => field('编辑待办').value === 'Second');
    await click(host.querySelector('input[type=checkbox]')!);
    await settled(() => host.querySelector('[data-todo-badge]')?.textContent === '1');
    expect(todos()[0].completedAt).toBeGreaterThanOrEqual(todos()[0].createdAt);
    await click(button('隐藏已完成')); expect(localStorage.getItem('hare-project-hide-completed')).toBe('1');
    expect(host.querySelectorAll('input[type=checkbox]').length).toBe(1);
    await click(button('显示已完成'));
    await click(host.querySelector('input[type=checkbox]')!); await settled(() => host.querySelector('[data-todo-badge]')?.textContent === '2');
    expect(todos()[0].completedAt).toBeNull();
    const edit = field('编辑待办'); await fill(edit, 'Renamed');
    await act(async () => { edit.dispatchEvent(new FocusEvent('focusout', { bubbles: true })); });
    await settled(() => field('编辑待办').value === 'Renamed' && field('编辑待办') !== edit);
    expect(todos()[0].text).toBe('Renamed');
    await click(button('删除条目')); await settled(() => host.querySelectorAll('input[type=checkbox]').length === 1);
    await fill(field('飞书 docx / wiki 链接'), 'https://workbox.feishu.cn/wiki/ABC');
    await fill(field('显示名（可选）'), 'Project notes'); await submit(1);
    await settled(() => host.querySelector('a')?.textContent === 'Project notes');
    expect(host.querySelector('a')!.target).toBe('_blank');
    expect(host.querySelector('article')!.draggable).toBe(false);
  } finally { await act(async () => root.unmount()); socket.terminate(); host.remove(); }
});

import { beforeAll, afterAll, test, expect } from 'vitest';
import { act, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { requireServer } from './support/server-source';
import FolderProjectPanel from '../src/FolderProjectPanel';
import { TodoBadge } from '../src/TodoBadge';
import type { FolderPanelData } from '../src/FolderProjectPanel';
const { startTaskRelay } = requireServer('tests/helpers/task-relay.js');
const store = requireServer('session-folders.mts');
let h: Awaited<ReturnType<typeof startTaskRelay>>;
declare const jsdom: { reconfigure(options: { url: string }): void };
const originalUrl = window.location.href;
const originalFetch = globalThis.fetch;
beforeAll(async () => {
  h = await startTaskRelay({ users: [['alice', 'password']], machines: [] }); store.init(h.dataDir);
  jsdom.reconfigure({ url: `http://127.0.0.1:${h.port}/` });
  // Node fetch needs an absolute URL and the Origin header a browser sends on POST.
  globalThis.fetch = (url, init) => {
    const headers = new Headers(init?.headers);
    if (init?.method === 'POST') headers.set('Origin', window.location.origin);
    return originalFetch(new URL(String(url), window.location.href), { ...init, headers });
  };
});
afterAll(async () => { globalThis.fetch = originalFetch; jsdom.reconfigure({ url: originalUrl }); await h.stop(); store._resetForTest(); });
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
interface Folder { id: string; name: string; panel: FolderPanelData }
async function until(fn: () => boolean) {
  const end = Date.now() + 5000;
  while (!fn()) { if (Date.now() > end) throw new Error('UI did not update'); await act(async () => { await new Promise(r => setTimeout(r, 10)); }); }
}
const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); };
async function fill(el: HTMLInputElement, value: string) {
  await act(async () => { Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')!.set!.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); });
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
  const field = (label: string) => host.querySelector<HTMLInputElement>(`:is(input, textarea)[aria-label="${label}"]`)!;
  const button = (label: string) => [...host.querySelectorAll('button')].find(b => b.textContent === label || b.getAttribute('aria-label') === label)!;
  const submit = async (index: number) => act(async () => { host.querySelectorAll('form')[index].dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); });
  const todos = () => store.listFolders('alice')[0].panel.todos;
  // HTTP completion clears busy / editing; WebSocket delivery updates the rows.
  // Either can arrive first. Every mutation must await its rendered result AND
  // enabled controls before the next interaction. Form submissions also await
  // their draft reset so it cannot erase the next input.
  const settled = (fn: () => boolean) => until(() => fn() && !field('添加待办，回车确认').readOnly);
  try {
    await act(async () => root.render(<Screen />));
    await click(button('新建会话'));
    expect(launched).toBe(folder.id);
    expect(host.textContent).toContain('尚未连接飞书');
    expect(button('新建飞书文档')).toBeUndefined();
    expect(host.querySelector('[data-todo-badge]')).toBeNull();
    // 连着输入：发送期间输入框只读而不是禁用，焦点一直在；这时再按回车不会多加一条
    await act(async () => field('添加待办，回车确认').focus());
    await fill(field('添加待办，回车确认'), 'First'); await submit(0);
    expect([field('添加待办，回车确认').disabled, field('添加待办，回车确认').readOnly]).toEqual([false, true]);
    await submit(0);
    await settled(() => host.querySelector('[data-todo-badge]')?.textContent === '1' && field('添加待办，回车确认').value === '');
    expect(document.activeElement).toBe(field('添加待办，回车确认'));
    expect(todos()).toHaveLength(1);
    await fill(field('添加待办，回车确认'), 'Second'); await submit(0);
    await settled(() => host.querySelector('[data-todo-badge]')?.textContent === '2' && field('添加待办，回车确认').value === '');
    await click(button('下移')); await settled(() => field('编辑待办').value === 'Second');
    const check = host.querySelector<HTMLInputElement>('input[type=checkbox]')!;
    await act(async () => check.focus());
    await click(check);
    expect([check.disabled, check.getAttribute('aria-disabled')]).toEqual([false, 'true']);
    await settled(() => host.querySelector('[data-todo-badge]')?.textContent === '1');
    expect(document.activeElement).toBe(check);
    expect(todos()[0].completedAt).toBeGreaterThanOrEqual(todos()[0].createdAt);
    await click(button('隐藏已完成')); expect(localStorage.getItem('hare-project-hide-completed')).toBe('1');
    expect(host.querySelectorAll('input[type=checkbox]').length).toBe(1);
    await click(button('显示已完成'));
    await click(host.querySelector('input[type=checkbox]')!); await settled(() => host.querySelector('[data-todo-badge]')?.textContent === '2');
    expect(todos()[0].completedAt).toBeNull();
    const edit = field('编辑待办');
    await act(async () => edit.focus());
    await fill(edit, 'Local draft');
    const response = await fetch(`/api/project-folders/${folder.id}/items`, {
      method: 'POST', headers: { Authorization: `Bearer ${h.jwts.alice}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ collection: 'todos', action: 'edit', id: todos()[0].id, text: 'Other tab' }),
    });
    expect(response.ok).toBe(true);
    await until(() => !!host.querySelector('input[type=checkbox][aria-label="Other tab"]'));
    expect(field('编辑待办').value).toBe('Local draft');
    expect(document.activeElement).toBe(edit);
    await act(async () => edit.blur());
    await until(() => host.querySelector('[role=alert]')?.textContent?.includes('folder_todo_changed') === true);
    expect(todos()[0].text).toBe('Other tab');
    expect(edit.value).toBe('Local draft');
    await act(async () => edit.focus());
    // 待办仍是一行：粘贴进来的换行变成空格，回车保存，输入法选词的回车不算
    await fill(edit, 'Renamed \n  twice');
    await act(async () => { edit.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(edit);
    await act(async () => { edit.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    await settled(() => !!host.querySelector('input[type=checkbox][aria-label="Renamed twice"]'));
    expect(todos()[0].text).toBe('Renamed twice');
    await click(button('删除条目')); await settled(() => host.querySelectorAll('input[type=checkbox]').length === 1);
    await fill(field('网页或飞书文档链接'), 'https://workbox.feishu.cn/wiki/ABC');
    await fill(field('显示名（可选）'), 'Project notes'); await submit(1);
    await settled(() => host.querySelector('a')?.textContent === 'Project notes' && field('网页或飞书文档链接').value === '' && field('显示名（可选）').value === '');
    await click(host.querySelector('a')!);
    await until(() => !!host.querySelector('[data-feishu-embed] [role=alert]'));
    const setup = host.querySelector('[data-feishu-embed] [role=alert]')!.textContent;
    expect(setup).toContain('飞书未接入，可直接在飞书中打开');
    expect(setup).not.toContain('HARE_FEISHU_APP_ID');
    expect(host.querySelector('.folder-doc-viewer')).toBeNull();
    expect(host.querySelector('[data-feishu-embed] a')!.getAttribute('target')).toBe('_blank');
    await click(button('返回列表'));
    expect(host.querySelector('[data-feishu-embed]')).toBeNull();
    const documents = () => host.querySelector('section[aria-label="文档"]')!;
    const row = () => documents().querySelector('article')!;
    const docButton = (label: string) => row().querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
    const storedDocs = () => store.listFolders('alice')[0].panel.documents;
    const key = async (input: HTMLInputElement, key: string, isComposing = false) => act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key, isComposing, bubbles: true, cancelable: true }));
    });
    expect(row().textContent).toBe('Project notes');
    expect(row().querySelector('input')).toBeNull();
    for (const label of ['改名', '上移', '下移', '删除条目']) expect(docButton(label).title).toBe(label);
    await click(docButton('改名'));
    let nameInput = row().querySelector('input')!;
    expect(document.activeElement).toBe(nameInput);
    expect([nameInput.selectionStart, nameInput.selectionEnd]).toEqual([0, 'Project notes'.length]);
    expect(row().querySelector('a')).toBeNull();
    await fill(nameInput, 'Discarded'); await key(nameInput, 'Escape');
    expect(row().querySelector('input')).toBeNull();
    expect(row().textContent).toBe('Project notes');
    expect(storedDocs()[0].name).toBe('Project notes');
    await click(docButton('改名')); nameInput = row().querySelector('input')!;
    await fill(nameInput, '中文标题'); await key(nameInput, 'Enter', true);
    expect(document.activeElement).toBe(nameInput);
    expect(storedDocs()[0].name).toBe('Project notes');
    await key(nameInput, 'Enter');
    await settled(() => row().querySelector('input') === null && row().textContent === '中文标题');
    expect(storedDocs()[0].name).toBe('中文标题');
    await click(docButton('改名')); nameInput = row().querySelector('input')!;
    // Hold the real WebSocket transport to exercise HTTP-first completion:
    // finish() closes the editor while the row still has its previous title.
    socket.pause();
    await fill(nameInput, ''); await act(async () => nameInput.blur());
    await until(() => row().querySelector('input') === null);
    expect(storedDocs()[0].name).toBe('');
    expect(row().querySelector('a')!.textContent).toBe('中文标题');
    socket.resume();
    await settled(() => row().querySelector('input') === null && row().querySelector('a')?.textContent === 'https://workbox.feishu.cn/wiki/ABC');
    expect(row().querySelector('a')!.textContent).toBe('https://workbox.feishu.cn/wiki/ABC');
    await fill(field('网页或飞书文档链接'), 'https://workbox.feishu.cn/docx/DEF');
    await fill(field('显示名（可选）'), 'Second document'); await submit(1);
    await settled(() => documents().querySelectorAll('article').length === 2 && field('网页或飞书文档链接').value === '' && field('显示名（可选）').value === '');
    expect(docButton('下移').disabled).toBe(false);
    await click(docButton('下移')); await settled(() => row().textContent === 'Second document');
    expect(storedDocs()[0].name).toBe('Second document');
    await click(docButton('删除条目')); await settled(() => documents().querySelectorAll('article').length === 1);
    expect(storedDocs()).toHaveLength(1);
    await fill(field('网页或飞书文档链接'), `${window.location.origin}/report`);
    await fill(field('显示名（可选）'), 'Report page'); await submit(1);
    await settled(() => documents().querySelectorAll('article').length === 2 && field('网页或飞书文档链接').value === '');
    expect(storedDocs()[1]).toMatchObject({ kind: 'web', name: 'Report page' });
    await click([...documents().querySelectorAll('a')].find(a => a.textContent === 'Report page')!);
    expect(host.querySelector('[data-feishu-embed]')).toBeNull();
    expect(host.querySelector('.show-message')).not.toBeNull();
    await click(button('返回列表'));

    expect(host.querySelector('article')!.draggable).toBe(false);
  } finally { await act(async () => root.unmount()); socket.terminate(); host.remove(); }
});

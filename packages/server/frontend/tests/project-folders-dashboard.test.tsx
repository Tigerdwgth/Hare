// 桌面版项目文件夹（docs/session-folders.md）的整页接线：relay 推来的 project_folders + 各机器的 active_sessions
// 项目文件夹始终跨开发机；新建表单与目录各自选择机器。
// App → Dashboard → SessionTabs 全是真组件，事件真派发；替身只有宿主 API
// （见 tests/support/dashboard-harness.js）。组件本身的细节在 project-folders.test.tsx。

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import App from '../src/App.jsx';
import { FakeWebSocket, confirmDialogButton, installDashboardHost } from './support/dashboard-harness.js';
import type { ProjectFolder, ProjectFolderRequest } from '../src/useProjectFolders';
import { $, $$, must } from './support/dom';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let restoreHost: () => void;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  localStorage.clear();
  localStorage.setItem('token', 'tok-kai');
  restoreHost = installDashboardHost();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreHost();
});

const ws = () => must(FakeWebSocket.instances.at(-1), 'App 建的 WebSocket');
/** 页面发给 relay 的某一种文件夹请求（按 type 筛，结果按那一种请求的形态收窄） */
const sent = <T extends ProjectFolderRequest['type']>(type: T) =>
  (ws().sent as { type: string }[]).filter((m): m is Extract<ProjectFolderRequest, { type: T }> => m.type === type);
const emit = (msg: { type: string; [field: string]: unknown }) => act(async () => { ws().emit(msg); });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** 断开当前连接，等 Dashboard 起好下一条（停在握手中，CONNECTING）。 */
async function dropAndReconnecting() {
  const first = ws();
  FakeWebSocket.startConnecting = true;
  await act(async () => { first.close(); });
  await act(async () => { await sleep(1100); });
  expect(ws()).not.toBe(first);
}
const fire = (el: Element, type: 'click' | 'contextmenu') => act(async () => {
  el.dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
});
const createFolderButton = () => host.querySelector('.sidebar-create-actions [aria-label="新建文件夹"]');
const projectContent = () => $(host, '.project-folders');
const unfiled = () => $(host, '.unfiled-list');
const cwds = (el: ParentNode) => $$(el, '.sess-item .sess-cwd').map(e => e.textContent);
const rowByCwd = (cwd: string) => must($$(host, '.sess-item').find(r => r.querySelector('.sess-cwd')?.textContent === cwd), `cwd 为 ${cwd} 的会话行`);
const folderRowOrNull = (name: string) => host.querySelector<HTMLElement>(`.folder-row[aria-label="文件夹 ${name}"]`);
const folderRow = (name: string) => must(folderRowOrNull(name), `文件夹 ${name}`);
const menuItemOrUndefined = (text: string) => $$(document, '.hare-pop > div').find(d => (d.textContent ?? '').includes(text));
const menuItem = (text: string) => must(menuItemOrUndefined(text), `菜单项「${text}」`);
const MACHINES = [{ machineId: 'gpubox1', defaultWorkDir: '/home/sam' }, { machineId: 'workbox', defaultWorkDir: '/w' }];
const TREE: ProjectFolder[] = [{ id: 'arm', name: '机械臂', parentId: null }, { id: 'site', name: '官网', parentId: null }];

/** 连上并喂数据。withFolders = false 模拟旧 relay（从不推 project_folders）。 */
async function boot({ withFolders = true } = {}) {
  await act(async () => { root.render(<App />); });
  await act(async () => { ws().open(); });
  await emit({ type: 'whoami', role: 'user', username: 'kai' });
  if (withFolders) await emit({ type: 'project_folders', folders: TREE });
  await emit({ type: 'machine_list', machines: MACHINES });
  await emit({ type: 'active_sessions', machineId: 'gpubox1', sessions: [
    { sessionId: 'train', cwd: '/gpu/train', folderId: 'arm' }, { sessionId: 'scratch', cwd: '/gpu/scratch', folderId: null },
  ] });
  await emit({ type: 'active_sessions', machineId: 'workbox', sessions: [
    { sessionId: 'sim', cwd: '/w/sim', folderId: 'arm' }, { sessionId: 'web', cwd: '/w/web', folderId: 'site' },
  ] });
}

describe('项目文件夹：整页接线', () => {
  test('opening a session under expanded docs leaves done unread until the terminal is revealed', async () => {
    localStorage.setItem('hare-docs-panel', JSON.stringify({ open: true, expanded: true }));
    await boot();
    const snapshot = (isRunning: boolean) => emit({ type: 'active_sessions', machineId: 'workbox', sessions: [
      { sessionId: 'main', cwd: '/work', folderId: 'arm', statusPhase: isRunning ? 'working' : 'done', completionId: isRunning ? null : 'turn', completionUnread: !isRunning },
    ] });
    await snapshot(true);
    await snapshot(false);
    const phase = () => $(folderRow('机械臂'), '.folder-status').dataset.phase;
    await fire(rowByCwd('/work'), 'click');
    expect(host.querySelector('[data-docs-shell="expanded"]')).not.toBeNull();
    expect(phase()).toBe('done');
    const receipts = () => (ws().sent as { type: string }[]).filter(m => m.type === 'read_session_completion');
    expect(receipts()).toHaveLength(0);
    await fire($(host, 'button[title="收起右侧面板"]'), 'click');
    expect(receipts()).toEqual([{ type: 'read_session_completion', machineId: 'workbox', sessionId: 'main', completionId: 'turn' }]);
    expect(phase()).toBe('done');
  });

  test('opening a question also reads the completion behind it', async () => {
    await boot();
    await emit({ type: 'active_sessions', machineId: 'workbox', sessions: [
      { sessionId: 'review', cwd: '/review', statusPhase: 'question', completionId: 'previous-turn', completionUnread: true },
    ] });
    await fire(rowByCwd('/review'), 'click');
    expect(ws().sent).toContainEqual({ type: 'read_session_completion', machineId: 'workbox', sessionId: 'review', completionId: 'previous-turn' });
  });

  test('manually collapsing and expanding the sidebar keeps its selected tab', async () => {
    await boot();
    await fire(must($$(host, '.tab-btn').find(b => b.textContent?.includes('目录')), '目录'), 'click');
    const toggle = () => $(host, 'button[title$="侧边栏"]');
    await fire(toggle(), 'click');
    await fire(toggle(), 'click');
    expect($$(host, '.tab-btn').find(b => b.style.fontWeight === '600')?.textContent).toContain('目录');
  });

  test('dragging the sidebar below its collapse threshold keeps the last expanded width', async () => {
    await boot();
    const handle = $(host, 'div[style*="cursor: col-resize"]');
    await act(async () => { handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })); });
    await act(async () => {
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 15 }));
      window.dispatchEvent(new MouseEvent('pointerup'));
    });
    expect(localStorage.getItem('sidebar-collapsed')).toBe('true');
    expect(localStorage.getItem('sidebar-width')).toBe('240');
  });
  test('默认显示全部：一个文件夹里是两台开发机的会话；没归类的平铺并标机器', async () => {
    await boot();
    expect(cwds(projectContent())).toEqual(['/gpu/train', '/w/sim', '/w/web']);
    const actions = $(host, '.sidebar-create-actions');
    expect($(actions, '[aria-label="新建"]').parentElement).toBe(actions);
    expect($(actions, '[aria-label="新建文件夹"]').title).toBe('新建文件夹');
    expect(cwds(unfiled())).toEqual(['/gpu/scratch']);
    expect(unfiled().textContent).not.toContain('/w/');
  });

  test('右键任意开发机上的会话 → 放进文件夹：发 move_session（带它自己的机器），这一行立刻进文件夹', async () => {
    await boot();
    await fire(rowByCwd('/gpu/scratch'), 'contextmenu');
    await fire(menuItem('移动到文件夹'), 'click');
    await fire(menuItem('官网'), 'click');
    expect(sent('move_session')).toEqual([{ type: 'move_session', machineId: 'gpubox1', sessionId: 'scratch', folderId: 'site' }]);
    // 文件夹使用 relay 给的顺序，移动的会话仍保留各自身份。
    expect(cwds(projectContent())).toEqual(['/gpu/train', '/w/sim', '/gpu/scratch', '/w/web']);

    // 再从文件夹里拿出来
    await fire(rowByCwd('/w/sim'), 'contextmenu');
    await fire(menuItem('移出文件夹'), 'click');
    expect(sent('move_session')[1]).toEqual({ type: 'move_session', machineId: 'workbox', sessionId: 'sim', folderId: null });
    expect(cwds(unfiled())).toEqual(['/w/sim']);
  });

  test('文件夹内置顶：归在文件夹里的会话右键可置顶，排到这个文件夹最前并带标记；同一个文件夹换一个就顶掉原来的', async () => {
    await boot();
    await fire(rowByCwd('/gpu/scratch'), 'contextmenu');
    expect(menuItemOrUndefined('在文件夹内置顶'), '没归类的会话没有这一项').toBeUndefined();
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });

    const marked = () => $$(projectContent(), '.sess-item').filter(r => r.querySelector('[data-folder-pinned]')).map(r => $(r, '.sess-cwd').textContent);
    await fire(rowByCwd('/w/sim'), 'contextmenu');
    await fire(menuItem('在文件夹内置顶'), 'click');
    expect(sent('pin_in_folder')).toEqual([{ type: 'pin_in_folder', machineId: 'workbox', sessionId: 'sim', pinned: true }]);
    expect(cwds(projectContent())).toEqual(['/w/sim', '/gpu/train', '/w/web']);
    expect(marked()).toEqual(['/w/sim']);

    await fire(rowByCwd('/gpu/train'), 'contextmenu');
    await fire(menuItem('在文件夹内置顶'), 'click');
    expect(cwds(projectContent())).toEqual(['/gpu/train', '/w/sim', '/w/web']);
    expect(marked()).toEqual(['/gpu/train']);

    // relay 回推为准：另一个页面上换了置顶，这里跟着变
    await emit({ type: 'active_sessions', machineId: 'gpubox1', sessions: [
      { sessionId: 'train', cwd: '/gpu/train', folderId: 'arm', folderOrder: 0 }, { sessionId: 'scratch', cwd: '/gpu/scratch', folderId: null },
    ] });
    await emit({ type: 'active_sessions', machineId: 'workbox', sessions: [
      { sessionId: 'sim', cwd: '/w/sim', folderId: 'arm', folderOrder: 1, folderPinned: true }, { sessionId: 'web', cwd: '/w/web', folderId: 'site', folderOrder: 2 },
    ] });
    expect(cwds(projectContent())).toEqual(['/w/sim', '/gpu/train', '/w/web']);
    await fire(rowByCwd('/w/sim'), 'contextmenu');
    await fire(menuItem('取消文件夹内置顶'), 'click');
    expect(sent('pin_in_folder').at(-1)).toEqual({ type: 'pin_in_folder', machineId: 'workbox', sessionId: 'sim', pinned: false });
    expect(cwds(projectContent())).toEqual(['/gpu/train', '/w/sim', '/w/web']);
    expect(marked()).toEqual([]);
  });

  test('「新建文件夹」按钮 / 右键文件夹：发给 relay 的请求不带机器名；relay 推回新树后列表跟着变', async () => {
    await boot();
    // 连点两下也只出一行命名框，起名回车才发给 relay
    // 照浏览器的顺序点：mousedown 没被拦就把焦点挪到按钮上（命名框随之失焦），再 click
    const realClick = (el: HTMLElement) => act(async () => {
      const down = new window.MouseEvent('mousedown', { bubbles: true, cancelable: true });
      el.dispatchEvent(down);
      if (!down.defaultPrevented) el.focus();
      el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    await realClick($(host, '[aria-label="新建文件夹"]'));
    await realClick($(host, '[aria-label="新建文件夹"]'));
    await realClick($(host, '[aria-label="新建文件夹"]'));
    expect(sent('create_folder')).toEqual([]);
    expect($$(host, '.folder-draft')).toHaveLength(1);
    const input = $(host, '.folder-draft input', HTMLInputElement);
    expect(document.activeElement).toBe(input);
    await act(async () => {
      input.value = '数据合成';
      input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(sent('create_folder')).toEqual([{ type: 'create_folder', name: '数据合成', parentId: null }]);
    expect($$(host, '.folder-draft')).toHaveLength(0);
    await emit({ type: 'project_folders', folders: [...TREE, { id: 'new', name: '数据合成', parentId: null }] });
    expect(folderRowOrNull('数据合成')).not.toBeNull();

    await fire(folderRow('官网'), 'contextmenu');
    await fire(menuItem('删除文件夹'), 'click');
    await fire(must(confirmDialogButton('confirm'), '确认框的确认按钮'), 'click');
    expect(sent('delete_folder')).toEqual([{ type: 'delete_folder', folderId: 'site' }]);
    // relay 先重推会话（里面的会话变回没归类）、再推树
    await emit({ type: 'active_sessions', machineId: 'workbox', sessions: [
      { sessionId: 'sim', cwd: '/w/sim', folderId: 'arm' }, { sessionId: 'web', cwd: '/w/web', folderId: null },
    ] });
    await emit({ type: 'project_folders', folders: [TREE[0], { id: 'new', name: '数据合成', parentId: null }] });
    expect(folderRowOrNull('官网')).toBeNull();
    expect(cwds(unfiled())).toEqual(['/gpu/scratch', '/w/web']);
  });

  test('文件夹操作被 relay 拒绝（folder_error）：给一条提示，树以 relay 重推的为准', async () => {
    await boot();
    await emit({ type: 'folder_error', action: 'rename_folder', folderId: 'gone', error: '文件夹不存在，或不是你的' });
    expect(host.textContent).toContain('文件夹操作失败：文件夹不存在，或不是你的');
  });

  test('断线时在右键菜单里归类：没发出去，本地也不改（不留一个 relay 不知道的假归类）', async () => {
    await boot();
    await dropAndReconnecting();
    await fire(rowByCwd('/gpu/scratch'), 'contextmenu');
    await fire(menuItem('移动到文件夹'), 'click');
    await fire(menuItem('官网'), 'click');
    expect(sent('move_session')).toEqual([]);
    expect(cwds(unfiled())).toEqual(['/gpu/scratch']);
    expect(cwds(projectContent())).toEqual(['/gpu/train', '/w/sim', '/w/web']);
  });

  test('断线时新建文件夹：说明没连上，起好的名字留在原处，连上后再回车就建', async () => {
    await boot();
    await fire($(host, '[aria-label="新建文件夹"]'), 'click');
    await dropAndReconnecting();
    const input = $(host, '.folder-draft input', HTMLInputElement);
    const enter = () => act(async () => { input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    input.value = '数据合成';
    await enter();
    expect(host.textContent).toContain('还没连上服务器');
    expect($(host, '.folder-draft input', HTMLInputElement)).toBe(input);
    expect(input.value).toBe('数据合成');
    await act(async () => { ws().open(); });
    await emit({ type: 'whoami', role: 'user', username: 'kai' });
    await emit({ type: 'project_folders', folders: TREE });
    await enter();
    expect(sent('create_folder')).toEqual([{ type: 'create_folder', name: '数据合成', parentId: null }]);
    expect(host.querySelector('.folder-draft')).toBeNull();
  });

  test('断线时删除、置顶文件夹也说明没连上；重命名打开又点到别处（没改名）不算操作', async () => {
    await boot();
    await dropAndReconnecting();
    const notices = () => $$(host, '[role="status"]').filter(n => n.textContent?.includes('还没连上服务器'));
    await fire(folderRow('官网'), 'contextmenu');
    await fire(menuItem('重命名'), 'click');
    await act(async () => { (document.activeElement as HTMLElement).blur(); });
    expect(notices()).toHaveLength(0);
    await fire(folderRow('官网'), 'contextmenu');
    await fire(menuItem('置顶'), 'click');
    expect(notices()).toHaveLength(1);
    await fire(notices()[0], 'click');
    expect(notices()).toHaveLength(0);
    await fire(folderRow('官网'), 'contextmenu');
    await fire(menuItem('删除文件夹'), 'click');
    await fire(must(confirmDialogButton('confirm'), '确认框的确认按钮'), 'click');
    expect(notices()).toHaveLength(1);
  });

  test('重连到的是旧 relay（relay 回退了）：这条连接上 whoami 之后先到 session_list，文件夹这一层收起来，不留点了没反应的入口', async () => {
    await boot();
    expect(createFolderButton()).not.toBeNull();
    await dropAndReconnecting();
    await act(async () => { ws().open(); });
    await emit({ type: 'whoami', role: 'user', username: 'kai' });
    await emit({ type: 'session_list', sessions: [] });
    expect(createFolderButton()).toBeNull();
    await fire(rowByCwd('/gpu/scratch'), 'contextmenu');
    expect(document.querySelector('.hare-pop [data-icon="folder"]')).toBeNull();

    // 再连回新 relay：先到 project_folders，文件夹这一层回来
    await dropAndReconnecting();
    await act(async () => { ws().open(); });
    await emit({ type: 'whoami', role: 'user', username: 'kai' });
    await emit({ type: 'project_folders', folders: TREE });
    await emit({ type: 'session_list', sessions: [] });
    expect(createFolderButton()).not.toBeNull();
  });

  test('停止被 relay 拒绝（机器下线 / 共享进来的会话）：给一条「停止失败」的提示，不当作停掉了', async () => {
    await boot();
    await emit({ type: 'pty_error', action: 'stop_terminal', machineId: 'gpubox1', sessionId: 'scratch', error: 'Machine unavailable' });
    expect(host.textContent).toContain('停止失败：开发机不在线');
    await emit({ type: 'pty_error', action: 'stop_terminal', machineId: 'workbox', sessionId: 'web', error: '无权访问该会话' });
    expect(host.textContent).toContain('停止失败：无权访问该会话');
  });

  test('旧 relay（从不推 project_folders）：没有项目文件夹这一层，会话全部平铺，菜单里没有文件夹项', async () => {
    await boot({ withFolders: false });
    expect(createFolderButton()).toBeNull();
    expect(cwds(unfiled())).toEqual(['/gpu/scratch', '/gpu/train', '/w/sim', '/w/web']);
    await fire(rowByCwd('/w/sim'), 'contextmenu');
    expect(document.querySelector('.hare-pop [data-icon="folder"]')).toBeNull();
    expect(menuItemOrUndefined('移出文件夹')).toBeUndefined();
  });

  test('选中文件夹里的会话再点「新建」：对话框默认归入那个文件夹，启动请求带上它', async () => {
    await boot();
    await fire(rowByCwd('/w/sim'), 'click');
    await fire($(host, '.sidebar-create-actions [aria-label="新建"]'), 'click');
    expect($(document, '.launch-default-folder').textContent).toBe('归入文件夹：机械臂');
    await fire(must([...document.querySelectorAll('button')].find(b => b.textContent === '在这里启动'), '启动按钮'), 'click');
    const opens = (ws().sent as { type: string; create?: boolean; folderId?: string }[]).filter(m => m.type === 'open_terminal' && m.create);
    expect(opens.map(m => m.folderId)).toEqual(['arm']);
  });
});

// 桌面版项目文件夹（docs/session-folders.md）的整页接线：relay 推来的 project_folders + 各机器的 active_sessions
// → 侧栏的「项目文件夹」一层；侧栏顶部「选择开发机」→ 文件夹里只显示那台机器的会话；右键 / 「新建文件夹」按钮 → 发给 relay 的消息。
// App → Dashboard → MachineSelector / SessionTabs 全是真组件，事件真派发；替身只有宿主 API
// （见 tests/support/dashboard-harness.js）。组件本身的细节在 project-folders.test.tsx。

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import App from '../src/App.jsx';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';
import type { ProjectFolder, ProjectFolderRequest } from '../src/useProjectFolders';
import { $, $$, controlledBy, must } from './support/dom';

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
const projectToggleOrNull = () => host.querySelector<HTMLElement>('button.project-toggle');
const projectToggle = () => must(projectToggleOrNull(), '项目文件夹的折叠按钮');
const projectContent = () => controlledBy(projectToggle());
const machineToggle = (machineId: string) => $$(host, 'button.machine-toggle').find(b => b.title === machineId);
const machineContent = (machineId: string) => controlledBy(must(machineToggle(machineId), `开发机 ${machineId} 的分组`));
const cwds = (el: ParentNode) => $$(el, '.sess-item .sess-cwd').map(e => e.textContent);
const rowByCwd = (cwd: string) => must($$(host, '.sess-item').find(r => $(r, '.sess-cwd').textContent === cwd), `cwd 为 ${cwd} 的会话行`);
const folderRowOrNull = (name: string) => host.querySelector<HTMLElement>(`.folder-row[aria-label="文件夹 ${name}"]`);
const folderRow = (name: string) => must(folderRowOrNull(name), `文件夹 ${name}`);
const menuItemOrUndefined = (text: string) => $$(document, '.hare-pop > div').find(d => (d.textContent ?? '').includes(text));
const menuItem = (text: string) => must(menuItemOrUndefined(text), `菜单项「${text}」`);
const machineSelect = () => $(host, 'select', HTMLSelectElement);
/** 像用户在下拉里选一样：走 React 认的原生 value setter，再派发 change */
const selectMachine = (value: string) => act(async () => {
  const setValue = must(Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')?.set, 'select.value 的 setter');
  setValue.call(machineSelect(), value);
  machineSelect().dispatchEvent(new window.Event('change', { bubbles: true }));
});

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
  test('选「所有开发机」：一个文件夹里是两台开发机的会话；没归类的仍按开发机显示', async () => {
    localStorage.setItem('preferredMachine', '');   // 明确选过「所有开发机」
    await boot();
    expect(cwds(projectContent())).toEqual(['/w/web', '/gpu/train', '/w/sim']);
    expect(projectToggle().querySelector('.project-filter')).toBeNull();
    expect(cwds(machineContent('gpubox1'))).toEqual(['/gpu/scratch']);
    expect(machineToggle('workbox')).toBeUndefined();   // workbox 的会话全在文件夹里
  });

  test('侧栏顶部选中某台开发机：文件夹里只显示它的会话，文件夹都还在；选回「所有开发机」全部回来', async () => {
    localStorage.setItem('preferredMachine', '');
    await boot();
    await selectMachine('workbox');
    expect(cwds(projectContent())).toEqual(['/w/web', '/w/sim']);
    expect($(projectToggle(), '.project-filter').textContent).toBe('仅 workbox');
    expect($(projectContent(), '.project-hidden').textContent).toContain('另有 1 个会话');
    expect(folderRowOrNull('机械臂')).not.toBeNull();

    await selectMachine('gpubox1');
    expect(cwds(projectContent())).toEqual(['/gpu/train']);
    expect(folderRowOrNull('官网')).not.toBeNull();   // 这台机器上没有它的会话，文件夹照样在

    await selectMachine('');
    expect(cwds(projectContent())).toHaveLength(3);
  });

  test('从没选过开发机的人默认落在第一台上：文件夹按它筛，并写明还有几个会话在别的机器上', async () => {
    await boot();
    expect(machineSelect().value).toBe('gpubox1');
    expect(cwds(projectContent())).toEqual(['/gpu/train']);
    expect($(projectContent(), '.project-hidden').textContent).toContain('另有 2 个会话');
  });

  test('右键任意开发机上的会话 → 放进文件夹：发 move_session（带它自己的机器），这一行立刻进文件夹', async () => {
    localStorage.setItem('preferredMachine', '');
    await boot();
    await fire(rowByCwd('/gpu/scratch'), 'contextmenu');
    await fire(menuItem('官网'), 'click');
    expect(sent('move_session')).toEqual([{ type: 'move_session', machineId: 'gpubox1', sessionId: 'scratch', folderId: 'site' }]);
    // 文件夹里的会话按开发机排（gpubox1 在 workbox 前面），位置不随推送先后跳
    expect(cwds(projectContent())).toEqual(['/gpu/scratch', '/w/web', '/gpu/train', '/w/sim']);

    // 再从文件夹里拿出来
    await fire(rowByCwd('/w/sim'), 'contextmenu');
    await fire(menuItem('移出文件夹'), 'click');
    expect(sent('move_session')[1]).toEqual({ type: 'move_session', machineId: 'workbox', sessionId: 'sim', folderId: null });
    expect(machineToggle('workbox')).not.toBeUndefined();
  });

  test('「新建文件夹」按钮 / 右键文件夹：发给 relay 的请求不带机器名；relay 推回新树后列表跟着变', async () => {
    localStorage.setItem('preferredMachine', '');
    await boot();
    await fire($(host, '[aria-label="新建文件夹"]'), 'click');
    expect(sent('create_folder')).toEqual([{ type: 'create_folder', name: '新文件夹', parentId: null }]);
    await emit({ type: 'project_folders', folders: [...TREE, { id: 'new', name: '新文件夹', parentId: null }] });
    expect(folderRowOrNull('新文件夹')).not.toBeNull();

    const realConfirm = window.confirm;
    window.confirm = () => true;
    try {
      await fire(folderRow('官网'), 'contextmenu');
      await fire(menuItem('删除文件夹'), 'click');
    } finally {
      window.confirm = realConfirm;
    }
    expect(sent('delete_folder')).toEqual([{ type: 'delete_folder', folderId: 'site' }]);
    // relay 先重推会话（里面的会话变回没归类）、再推树
    await emit({ type: 'active_sessions', machineId: 'workbox', sessions: [
      { sessionId: 'sim', cwd: '/w/sim', folderId: 'arm' }, { sessionId: 'web', cwd: '/w/web', folderId: null },
    ] });
    await emit({ type: 'project_folders', folders: [TREE[0], { id: 'new', name: '新文件夹', parentId: null }] });
    expect(folderRowOrNull('官网')).toBeNull();
    expect(cwds(machineContent('workbox'))).toEqual(['/w/web']);
  });

  test('文件夹操作被 relay 拒绝（folder_error）：给一条提示，树以 relay 重推的为准', async () => {
    localStorage.setItem('preferredMachine', '');
    await boot();
    await emit({ type: 'folder_error', action: 'rename_folder', folderId: 'gone', error: '文件夹不存在，或不是你的' });
    expect(host.textContent).toContain('文件夹操作失败：文件夹不存在，或不是你的');
  });

  test('断线时在右键菜单里归类：没发出去，本地也不改（不留一个 relay 不知道的假归类）', async () => {
    localStorage.setItem('preferredMachine', '');
    await boot();
    await dropAndReconnecting();
    await fire(rowByCwd('/gpu/scratch'), 'contextmenu');
    await fire(menuItem('官网'), 'click');
    expect(sent('move_session')).toEqual([]);
    expect(cwds(machineContent('gpubox1'))).toEqual(['/gpu/scratch']);
    expect(cwds(projectContent())).toEqual(['/w/web', '/gpu/train', '/w/sim']);
  });

  test('重连到的是旧 relay（relay 回退了）：这条连接上 whoami 之后先到 session_list，文件夹这一层收起来，不留点了没反应的入口', async () => {
    localStorage.setItem('preferredMachine', '');
    await boot();
    expect(projectToggleOrNull()).not.toBeNull();
    await dropAndReconnecting();
    await act(async () => { ws().open(); });
    await emit({ type: 'whoami', role: 'user', username: 'kai' });
    await emit({ type: 'session_list', sessions: [] });
    expect(projectToggleOrNull()).toBeNull();
    await fire(rowByCwd('/gpu/scratch'), 'contextmenu');
    expect(document.querySelector('.hare-pop [data-icon="folder"]')).toBeNull();

    // 再连回新 relay：先到 project_folders，文件夹这一层回来
    await dropAndReconnecting();
    await act(async () => { ws().open(); });
    await emit({ type: 'whoami', role: 'user', username: 'kai' });
    await emit({ type: 'project_folders', folders: TREE });
    await emit({ type: 'session_list', sessions: [] });
    expect(projectToggleOrNull()).not.toBeNull();
  });

  test('停止被 relay 拒绝（机器下线 / 共享进来的会话）：给一条「停止失败」的提示，不当作停掉了', async () => {
    localStorage.setItem('preferredMachine', '');
    await boot();
    await emit({ type: 'pty_error', action: 'stop_terminal', machineId: 'gpubox1', sessionId: 'scratch', error: 'Machine unavailable' });
    expect(host.textContent).toContain('停止失败：开发机不在线');
    await emit({ type: 'pty_error', action: 'stop_terminal', machineId: 'workbox', sessionId: 'web', error: '无权访问该会话' });
    expect(host.textContent).toContain('停止失败：无权访问该会话');
  });

  test('旧 relay（从不推 project_folders）：没有项目文件夹这一层，会话全按开发机显示，菜单里没有文件夹项', async () => {
    localStorage.setItem('preferredMachine', '');
    await boot({ withFolders: false });
    expect(projectToggleOrNull()).toBeNull();
    expect(cwds(machineContent('workbox'))).toEqual(['/w/sim', '/w/web']);
    await fire(rowByCwd('/w/sim'), 'contextmenu');
    expect(document.querySelector('.hare-pop [data-icon="folder"]')).toBeNull();
    expect(menuItemOrUndefined('移出文件夹')).toBeUndefined();
  });
});

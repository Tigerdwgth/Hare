// 跨开发机的项目文件夹（docs/session-folders.md）在桌面侧栏里的样子与操作：
// 真渲染 SessionTabs、派发真 DOM 事件；拖放走真的 dnd-kit（鼠标按下 → 移动 → 松开）。
// 手机版的对应用例在 mobile-session-list.test.jsx 的「项目文件夹」一节。
import { act } from 'react';
import type { ComponentProps, ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { describe, beforeEach, afterEach, test, expect, vi } from 'vitest';
import SessionTabs from '../src/SessionTabs.jsx';
import { REVEAL_FLASH_MS } from '../src/folder-reveal';
import { ThemeContext, DARK } from '../src/theme.js';
import type { ProjectFolder } from '../src/useProjectFolders';
import { $, $$, controlledBy, must } from './support/dom';
import { ConfirmHost } from './support/confirm-host';
import { confirmDialog, confirmDialogButton } from './support/dashboard-harness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// SessionTabs 还是 JS：TS 从解构参数推断 props 时，没写默认值的每一个都算必填（三十多个）。
// 这些用例只给跟文件夹有关的几个（与改 TS 前一样），所以在这一处把 props 放宽成可选；值的类型照样检查。
type SessionTabsProps = ComponentProps<typeof SessionTabs>;
const Tabs = SessionTabs as ComponentType<Partial<SessionTabsProps>>;

// 一个人的树：机械臂（下面有 训练）、官网、一个空文件夹
const FOLDERS: ProjectFolder[] = [
  { id: 'site', name: '官网', parentId: null },
  { id: 'arm', name: '机械臂', parentId: null },
  { id: 'train', name: '训练', parentId: 'arm' },
  { id: 'empty', name: '空着的', parentId: null },
];
// 三台开发机；两台上各有一个叫 main 的会话
const SESSIONS = [
  { machineId: 'gpubox1', sessionId: 'sweep', cwd: '/gpu/sweep', folderId: 'train', isRunning: true },
  { machineId: 'gpubox1', sessionId: 'main', cwd: '/gpu/main', folderId: null, isRunning: false },
  { machineId: 'laptop-a.tailnet-example.ts.net', sessionId: 'main', cwd: '/laptop/arm', folderId: 'arm', isRunning: false },
  { machineId: 'laptop-a.tailnet-example.ts.net', sessionId: 'web', cwd: '/laptop/web', folderId: 'site', isRunning: false },
  { machineId: 'workbox', sessionId: 'eval', cwd: '/work/eval', folderId: 'train', isRunning: false },
  { machineId: 'workbox', sessionId: 'notes', cwd: '/work/notes', folderId: null, isRunning: false },
  { machineId: 'workbox', sessionId: 'top', cwd: '/work/top', folderId: 'site', pinnedAt: 100, isRunning: false },
];
const LAPTOP = 'laptop-a.tailnet-example.ts.net';

/** 回调被调用的记录：[哪个回调, ...它收到的参数] */
type Call = [string, ...unknown[]];

let host: HTMLDivElement; let root: Root; let calls: Call[];

beforeEach(() => {
  localStorage.clear();
  calls = [];
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

function render(overrides: Partial<SessionTabsProps> = {}) {
  act(() => root.render(
    <ThemeContext.Provider value={DARK}>
      <ConfirmHost><Tabs
        selfUsername="kai" activeSessions={SESSIONS} projectFolders={FOLDERS} openTerminals={[]}
        active={null}
        onOpen={(...a: unknown[]) => calls.push(['open', ...a])}
        onPinSession={(...a: unknown[]) => calls.push(['pin', ...a])}
        onRenameSession={(...a: unknown[]) => calls.push(['rename', ...a])}
        onMoveSession={(...a: unknown[]) => calls.push(['move-session', ...a])}
        onCreateFolder={(...a: unknown[]) => calls.push(['create-folder', ...a])}
        onStartCreateFolder={(...a: unknown[]) => calls.push(['start-create', ...a])}
        onRenameFolder={(...a: unknown[]) => calls.push(['rename-folder', ...a])}
        onDeleteFolder={(...a: unknown[]) => calls.push(['delete-folder', ...a])}
        onMoveFolder={(...a: unknown[]) => calls.push(['move-folder', ...a])}
        onPinFolder={(...a: unknown[]) => calls.push(['pin-folder', ...a])}
        onLaunchFolder={(...a: unknown[]) => calls.push(['launch-folder', ...a])}
        {...overrides}
      /></ConfirmHost>
    </ThemeContext.Provider>
  ));
}

const click = (el: Element) => act(() => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); });
const rightClick = (el: Element) => act(() => { el.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })); });
const projectContent = () => $(host, '.project-folders');
const unfiled = () => $(host, '.unfiled-list');
const folderRowOrNull = (name: string) => host.querySelector<HTMLElement>(`.folder-row[aria-label="文件夹 ${name}"]`);
const folderRow = (name: string) => must(folderRowOrNull(name), `文件夹 ${name}`);
const folderNode = (name: string) => must(folderRow(name).parentElement, `文件夹 ${name} 的节点`);
const rowsIn = (el: ParentNode) => $$(el, '.sess-item');
const cwdOf = (row: Element) => $(row, '.sess-cwd').textContent;
const cwds = (el: ParentNode) => rowsIn(el).map(cwdOf);
const rowByCwd = (cwd: string) => must(rowsIn(host).find(r => cwdOf(r) === cwd), `cwd 为 ${cwd} 的会话行`);
/** 只算直接放在这个文件夹里的会话行（不含子文件夹里的）。 */
const ownRows = (name: string) => rowsIn(folderNode(name)).filter(r => r.closest('.folder-node') === folderNode(name));
const ownRow = (name: string, i: number) => must(ownRows(name)[i], `文件夹 ${name} 里的第 ${i + 1} 行`);
const menuEntries = () => $$(document, '.hare-pop > div');
const menuItems = () => menuEntries().map(d => d.textContent).filter(Boolean);
const menuItemOrUndefined = (text: string) => menuEntries().find(d => (d.textContent ?? '').includes(text));
const menuItem = (text: string) => must(menuItemOrUndefined(text), `菜单项「${text}」`);
/** 菜单里带某个图标的项的文字（文件夹项是文件夹图标，当前所在的文件夹换成勾） */
const menuItemsWithIcon = (icon: string) => menuEntries().filter(d => d.querySelector(`[data-icon="${icon}"]`)).map(d => d.textContent);
/** 「移动到文件夹」子菜单里的项（不含搜索框那一行） */
const subEntries = () => $$(document, '.hare-submenu > [role^=menuitem]');
const subItems = () => subEntries().map(d => d.textContent);
const subItemsWithIcon = (icon: string) => subEntries().filter(d => d.querySelector(`[data-icon="${icon}"]`)).map(d => d.textContent);
const subItem = (text: string) => must(subEntries().find(d => d.textContent === text), `子菜单项「${text}」`);
const openFolderMenu = () => click(menuItem('移动到文件夹'));
/** 受控输入框要用原生 setter 赋值再派发 input 事件（React 盖掉了实例上的 value setter） */
function typeInto(input: HTMLInputElement, value: string) {
  const setter = must(Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set, 'value setter');
  act(() => { setter.call(input, value); input.dispatchEvent(new window.Event('input', { bubbles: true })); });
}
const key = (target: EventTarget, k: string) => act(() => {
  target.dispatchEvent(new window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true }));
});

describe('桌面：顶层文件夹', () => {
  test('folder status counts the stored subtree across pinned rows and stays visible on collapse', () => {
    render({
      projectFolders: FOLDERS.map(f => f.id === 'train' ? { ...f, pinnedOrder: 0 } : f),
      activeSessions: [
        { machineId: 'workbox', sessionId: 'main', folderId: 'arm', statusPhase: 'working' },
        { machineId: 'laptop-a', sessionId: 'main', folderId: 'train', statusPhase: 'permission' },
        { machineId: 'workbox', sessionId: 'review', folderId: 'train', statusPhase: 'done', pinnedAt: 1 },
        { machineId: 'workbox', sessionId: 'notes', folderId: 'site' },
        { machineId: 'workbox', sessionId: 'loose', folderId: null, statusPhase: 'question' },
      ],
    });
    const status = (name: string) => folderRow(name).querySelector<HTMLElement>('.folder-status');
    expect(status('机械臂')?.dataset.phase).toBe('permission');
    expect(status('机械臂')?.textContent).toBe('1 等你确认 · 1 已完成 · 1 工作中');
    expect(status('训练')?.textContent).toBe('1 等你确认 · 1 已完成');
    expect(status('官网')?.dataset.phase).toBe('idle');
    expect(status('官网')?.textContent).toBe('');
    expect(status('空着的')).toBeNull();
    click(folderRow('机械臂'));
    expect(status('机械臂')?.textContent).toBe('1 等你确认 · 1 已完成 · 1 工作中');
  });

  test('IME Enter and Escape keep the inline folder editor until the committed name is submitted', () => {
    render(); rightClick(folderRow('官网')); click(menuItem('重命名'));
    const input = folderRow('官网').querySelector('input')!;
    for (const key of ['Enter', 'Escape']) {
      act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key, isComposing: true })); });
      expect(input.isConnected).toBe(true);
      expect(calls).toEqual([]);
    }
    input.value = '网站';
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' })); });
    expect(calls).toEqual([['rename-folder', 'site', '网站']]);
  });

  test('folder and session names are keyboard buttons separate from their action buttons', () => {
    render();
    const expand = must(folderRow('训练').querySelector<HTMLButtonElement>('button.folder-toggle'), '训练的折叠箭头');
    expect(expand.getAttribute('aria-expanded')).toBe('true');
    expect(expand.getAttribute('aria-label')).toBe('收起文件夹');
    const open = ownRow('训练', 0).querySelector<HTMLButtonElement>('button.sess-name')!;
    open.focus();
    expect(document.activeElement).toBe(open);
    click(open);
    expect(calls[0].slice(0, 3)).toEqual(['open', 'gpubox1', 'sweep']);
    click(expand);
    expect(expand.getAttribute('aria-expanded')).toBe('false');
    expect(expand.getAttribute('aria-label')).toBe('展开文件夹');
    // 旧 relay 下发的文件夹没有项目面板：点名字照旧折叠 / 展开
    click(must(folderRow('训练').querySelector('button.folder-name'), '训练的名字'));
    expect(expand.getAttribute('aria-expanded')).toBe('true');
  });

  test('点文件夹名打开它的项目面板、不折叠；点箭头和行上其余地方才折叠', () => {
    const panel = { todos: [], documents: [] };
    render({
      projectFolders: FOLDERS.map(f => ({ ...f, panel })),
      onOpenProject: (...a: unknown[]) => calls.push(['open-project', ...a]),
    });
    const name = must(folderRow('机械臂').querySelector('button.folder-name'), '机械臂的名字');
    click(name);
    expect(calls).toEqual([['open-project', 'arm']]);
    expect(ownRows('机械臂')).toHaveLength(1);   // 没折起来
    click(must(folderRow('机械臂').querySelector('button.folder-toggle'), '机械臂的折叠箭头'));
    expect(ownRows('机械臂')).toHaveLength(0);
    click(folderRow('机械臂'));
    expect(ownRows('机械臂')).toHaveLength(1);
    expect(calls).toEqual([['open-project', 'arm']]);
  });

  test('collapsing pinned and ordinary folders preserves both choices after remount', () => {
    const props = { projectFolders: FOLDERS.map(f => f.id === 'arm' ? { ...f, pinnedOrder: 0 } : f) };
    render(props); click(folderRow('机械臂')); click(folderRow('官网'));
    act(() => root.render(null)); render(props);
    expect(ownRows('机械臂')).toHaveLength(0);
    expect(ownRows('官网')).toHaveLength(0);
  });

  test('invalid collapse memory and a full local store surface a preference error while rows still toggle', () => {
    localStorage.setItem('folderCollapsed:@projects', '{');
    render();
    expect(host.querySelector('.error-text[role=alert]')?.textContent).toContain('PREFERENCE_STORAGE_FAILED');
    act(() => root.render(null)); localStorage.clear();
    localStorage.setItem('x', 'x'.repeat(4_999_999));
    render(); click(folderRow('官网'));
    expect(ownRows('官网')).toHaveLength(0);
    expect(host.querySelector('.error-text[role=alert]')?.textContent).toContain('PREFERENCE_STORAGE_FAILED');
  });

  test('任意层级置顶到同一区，完整子树在会话之前，无重复，菜单可取消', () => {
    const folders = FOLDERS.map(f => f.id === 'arm' ? { ...f, pinnedOrder: 0 } : f);
    render({ projectFolders: folders });
    const pinned = controlledBy($(host, '.pinned-toggle'));
    expect(pinned.contains(folderNode('机械臂'))).toBe(true);
    expect(pinned.contains(folderNode('训练'))).toBe(true);
    expect(cwds(pinned)).toEqual(['/gpu/sweep', '/work/eval', '/laptop/arm', '/work/top']);
    expect(projectContent().contains(folderNode('机械臂'))).toBe(false);
    rightClick(folderRow('机械臂')); click(menuItem('取消置顶文件夹'));
    expect(calls).toEqual([['pin-folder', 'arm', false]]);
    render();
    expect(projectContent().contains(folderNode('机械臂'))).toBe(true);
    rightClick(folderRow('训练')); click(menuItem('置顶文件夹'));
    expect(calls.at(-1)).toEqual(['pin-folder', 'train', true]);
    render({ projectFolders: folders.map(f => f.id === 'train' ? { ...f, pinnedOrder: 1 } : f) });
    expect($$(host, '.folder-row').filter(e => e.textContent!.includes('训练')).length).toBe(1);
    expect(folderNode('机械臂').contains(folderRow('训练'))).toBe(false);
  });

  test('层级顺序：置顶组 → 顶层文件夹 → 未归类；文件夹不挂在任何一台机器下面', () => {
    render();
    const order = $$(host, 'button.pinned-toggle, .project-folders, section.unfiled-list').map(b => b.className);
    expect(order).toEqual(['pinned-toggle', 'project-folders', 'unfiled-list']);
    expect(unfiled().querySelector('.folder-row')).toBeNull();
  });

  test('一个文件夹里放着几台开发机的会话，每一行标出它在哪台机器上（短名，完整名在悬停提示里）', () => {
    render();
    expect(ownRows('训练').map(r => [$(r, '.sess-machine').textContent, cwdOf(r)]))
      .toEqual([['gpubox1', '/gpu/sweep'], ['workbox', '/work/eval']]);
    const laptopRow = ownRow('机械臂', 0);
    expect($(laptopRow, '.sess-machine').textContent).toBe('laptop-a');
    expect($(laptopRow, '.sess-machine').title).toBe(`开发机 ${LAPTOP}`);
    // 子文件夹嵌在父文件夹里
    expect(folderNode('机械臂').contains(folderRow('训练'))).toBe(true);
  });

  test('未归类跨机平铺，每行标机器，不重复文件夹里的会话', () => {
    render();
    expect(cwds(projectContent())).toEqual(['/laptop/web', '/gpu/sweep', '/work/eval', '/laptop/arm']);
    expect(cwds(unfiled())).toEqual(['/gpu/main', '/work/notes']);
    expect($$(unfiled(), '.sess-machine').map(e => e.textContent)).toEqual(['gpubox1', 'workbox']);
  });

  test('置顶的会话只在置顶组里（它归在哪个文件夹的记录留着，取消置顶就回到那个文件夹）', () => {
    render();
    expect(cwds(projectContent())).not.toContain('/work/top');
    render({ activeSessions: SESSIONS.map(s => ({ ...s, pinnedAt: undefined })) });
    expect(ownRows('官网').map(cwdOf)).toEqual(['/laptop/web', '/work/top']);
  });

  test('空文件夹照样显示；一个文件夹都没有时给出怎么开始的提示', () => {
    render();
    expect(folderRowOrNull('空着的')).not.toBeNull();
    render({ projectFolders: [] });
    expect($(projectContent(), '.project-empty').textContent).toContain('还没有文件夹');
    // 没有文件夹时所有会话平铺
    expect(cwds(unfiled())).toEqual(['/gpu/main', '/gpu/sweep', '/laptop/arm', '/laptop/web', '/work/eval', '/work/notes']);
  });

  test('点文件夹里的一行：按它自己的开发机打开（两台机器上同名的 main 不会开错）', () => {
    render();
    click(ownRow('机械臂', 0));
    expect(calls.map(c => [c[0], c[1], c[2], c[4]])).toEqual([['open', LAPTOP, 'main', '/laptop/arm']]);
  });

  test('当前会话在文件夹里时只高亮那一台机器上的那一行', () => {
    render({ active: { machineId: LAPTOP, sessionId: 'main' } });
    expect(rowByCwd('/laptop/arm').style.borderLeft).not.toContain('transparent');
    expect(rowByCwd('/gpu/main').style.borderLeft).toContain('transparent');
  });

  test('relay 不支持项目文件夹（没推过树）时：没有这一层，会话全部平铺，右键菜单里没有文件夹项', () => {
    render({ projectFolders: null });
    expect(host.querySelector('.project-folders')).toBeNull();
    expect(cwds(unfiled())).toEqual(['/gpu/main', '/gpu/sweep', '/laptop/arm', '/laptop/web', '/work/eval', '/work/notes']);
    rightClick(rowByCwd('/gpu/sweep'));
    expect(menuItemsWithIcon('folder')).toEqual([]);
    expect(menuItems().some(t => t.includes('移出文件夹'))).toBe(false);
  });
});

describe('桌面：折叠', () => {
  test('文件夹可以收起，刷新（重新挂载）后保持；不再按开发机各存一份', () => {
    render();
    click(folderRow('训练'));
    expect(cwds(projectContent())).toEqual(['/laptop/web', '/laptop/arm']);
    act(() => root.unmount());
    root = createRoot(host);
    render();
    expect(cwds(projectContent())).toEqual(['/laptop/web', '/laptop/arm']);
    expect(JSON.parse(must(localStorage.getItem('folderCollapsed:@projects'), '折叠状态'))).toEqual({ train: true });
  });

  test('空状态按钮先出命名框，不直接建', () => {
    render({ projectFolders: [], onStartCreateFolder: (...a: unknown[]) => calls.push(['start-create', ...a]) });
    click($(host, '.project-empty button'));
    expect(calls).toEqual([['start-create', null]]);
  });
});

describe('桌面：右键菜单', () => {
  test('任意开发机上没归类的会话 → 「移动到文件夹」子菜单按层级列出整棵树，选一个就放进去', () => {
    render();
    rightClick(rowByCwd('/gpu/main'));
    // 主菜单里不再平铺文件夹，只有一项展开子菜单
    expect(menuItemOrUndefined('官网')).toBeUndefined();
    expect(menuItemOrUndefined('移出文件夹')).toBeUndefined();
    expect(menuItem('移动到文件夹').getAttribute('aria-haspopup')).toBe('menu');
    openFolderMenu();
    expect(subItemsWithIcon('folder')).toEqual(['官网', '机械臂', '训练', '空着的']);
    expect(subEntries().map(d => d.style.paddingLeft)).toEqual(['10px', '10px', '24px', '10px']);   // 子文件夹缩进一层
    expect(subItemsWithIcon('check')).toEqual([]);
    click(subItem('训练'));
    expect(calls).toEqual([['move-session', 'gpubox1', 'main', 'train']]);
    expect(document.querySelector('.hare-pop')).toBeNull();
  });

  test('子菜单能搜索：按完整路径匹配、显示完整路径，回车选第一个；搜不到给提示', () => {
    render();
    rightClick(rowByCwd('/gpu/main'));
    openFolderMenu();
    const input = $(document, '.hare-submenu input', HTMLInputElement);
    expect(document.activeElement).toBe(input);   // 点开就能直接打字
    typeInto(input, '训练');
    expect(subItems()).toEqual(['机械臂 / 训练']);
    typeInto(input, '臂');
    expect(subItems()).toEqual(['机械臂', '机械臂 / 训练']);
    expect(subEntries().map(d => d.style.paddingLeft)).toEqual(['10px', '10px']);
    typeInto(input, '没有这个');
    expect(subItems()).toEqual([]);
    expect($(document, '.hare-submenu [role=status]').textContent).toBe('没有匹配的文件夹');
    typeInto(input, '官');
    key(input, 'Enter');
    expect(calls).toEqual([['move-session', 'gpubox1', 'main', 'site']]);
  });

  test('子菜单键盘：→ 展开、↓ 从搜索框进列表、Esc 只收起子菜单回到那一项，再按 Esc 才关菜单', () => {
    render();
    rightClick(rowByCwd('/gpu/main'));
    const parent = menuItem('移动到文件夹');
    act(() => parent.focus());
    key(parent, 'ArrowRight');
    const input = $(document, '.hare-submenu input', HTMLInputElement);
    expect(document.activeElement).toBe(input);
    key(input, 'ArrowDown');
    expect(document.activeElement).toBe(subItem('官网'));
    key(window, 'Escape');
    expect(document.querySelector('.hare-submenu')).toBeNull();
    expect(document.activeElement).toBe(menuItem('移动到文件夹'));
    key(window, 'Escape');
    expect(document.querySelector('.hare-pop')).toBeNull();
    expect(calls).toEqual([]);
  });

  test('指针移到「移动到文件夹」就展开子菜单（不抢焦点），移到别的项就收起', () => {
    render();
    rightClick(rowByCwd('/gpu/main'));
    const hover = (el: Element) => act(() => { el.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true })); });
    hover(menuItem('移动到文件夹'));
    expect(subItems()).toEqual(['官网', '机械臂', '训练', '空着的']);
    expect(document.activeElement?.closest('.hare-submenu')).toBeNull();
    hover(menuItem('重命名'));
    expect(document.querySelector('.hare-submenu')).toBeNull();
  });

  test('文件夹里的会话 → 当前所在的文件夹打 ✓，可以「移出文件夹」或换一个文件夹', () => {
    render();
    rightClick(ownRow('机械臂', 0));
    openFolderMenu();
    expect(subItemsWithIcon('check')).toEqual(['机械臂']);
    click(menuItem('移出文件夹'));
    rightClick(ownRow('机械臂', 0));
    openFolderMenu();
    click(subItem('官网'));
    expect(calls).toEqual([['move-session', LAPTOP, 'main', null], ['move-session', LAPTOP, 'main', 'site']]);
  });

  test('置顶组里的会话也能直接挪文件夹（文件夹不分机器，不用先取消置顶）', () => {
    render();
    rightClick(rowByCwd('/work/top'));
    openFolderMenu();
    expect(subItemsWithIcon('check')).toEqual(['官网']);
    click(subItem('空着的'));
    expect(calls).toEqual([['move-session', 'workbox', 'top', 'empty']]);
  });

  test('文件夹里的会话照样能置顶、改名，带的是它自己的开发机', () => {
    render();
    rightClick(ownRow('训练', 1));
    click(menuItem('置顶'));
    rightClick(ownRow('训练', 1));
    click(menuItem('重命名'));
    const input = $(folderNode('训练'), 'input', HTMLInputElement);
    act(() => {
      input.value = 'eval-2';
      input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(calls).toEqual([['pin', 'workbox', 'eval', true], ['rename', 'workbox', 'eval', 'eval-2']]);
  });

  test('右键文件夹：改名、新建子文件夹、删除（要确认），都不带机器名', () => {
    render();
    rightClick(folderRow('机械臂'));
    click(menuItem('重命名'));
    const input = $(folderRow('机械臂'), 'input', HTMLInputElement);
    act(() => {
      input.value = '机械臂二期';
      input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    rightClick(folderRow('机械臂'));
    click(menuItem('新建子文件夹'));

    for (const answer of ['cancel', 'confirm']) {
      rightClick(folderRow('机械臂'));
      click(menuItem('删除文件夹'));
      expect(must(confirmDialog(), '确认框').textContent).toContain('机械臂');
      click(must(confirmDialogButton(answer), answer));
    }
    expect(calls).toEqual([
      ['rename-folder', 'arm', '机械臂二期'],
      ['start-create', 'arm'],
      ['delete-folder', 'arm'],
    ]);
  });

  test('右键文件夹 → 「移动到文件夹」能放进任意一层，不列自己和自己的子树；嵌套的还能「移到最外层」', () => {
    render({ projectFolders: [...FOLDERS, { id: 'night', name: '夜间', parentId: 'train' }] });
    rightClick(folderRow('机械臂'));
    expect(menuItemOrUndefined('移到最外层')).toBeUndefined();
    openFolderMenu();
    expect(subItems()).toEqual(['官网', '空着的']);
    click(subItem('官网'));

    rightClick(folderRow('官网'));
    openFolderMenu();
    expect(subEntries().map(d => d.style.paddingLeft)).toEqual(['10px', '24px', '38px', '10px']);
    click(subItem('夜间'));

    rightClick(folderRow('夜间'));
    openFolderMenu();
    expect(subItemsWithIcon('check')).toEqual(['训练']);
    click(subItem('训练'));                    // 已经在里面：什么都不做
    rightClick(folderRow('夜间'));
    click(menuItem('移到最外层'));
    expect(calls).toEqual([['move-folder', 'arm', 'site'], ['move-folder', 'site', 'night'], ['move-folder', 'night', null]]);
  });

  test('文件夹行上的按钮直接新建子文件夹，不折叠这一行，也不打开项目面板', () => {
    render();
    click($(folderRow('训练'), 'button[aria-label="新建子文件夹"]'));
    expect(calls).toEqual([['start-create', 'train']]);
    expect(ownRows('训练')).toHaveLength(2);
  });
});

describe('桌面：管理员看全部会话（按人分组）', () => {
  const OWNED = [
    { machineId: 'workbox', sessionId: 'mine', cwd: '/admin/mine', owner: 'admin', folderId: null },
    { machineId: 'workbox', sessionId: 'carols', cwd: '/carol/api', owner: 'carol', folderId: 'arm' },
    { machineId: 'gpubox1', sessionId: 'carols2', cwd: '/carol/gpu', owner: 'carol', folderId: null },
    { machineId: 'gpubox1', sessionId: 'orphan', cwd: '/nobody', owner: null, folderId: null },
  ];

  test('项目文件夹在各人的分组上面，只有自己的树；放进去的别人的会话带归属徽章和机器名，不在那个人的组里重复', () => {
    render({ selfUsername: 'admin', activeSessions: OWNED });
    const order = $$(host, '.project-folders, button.owner-toggle').map(b => b.className);
    expect(order).toEqual(['project-folders', 'owner-toggle', 'owner-toggle', 'owner-toggle']);
    const filed = ownRow('机械臂', 0);
    expect(filed.textContent).toContain('carol');
    expect($(filed, '.sess-machine').textContent).toBe('workbox');

    const carol = must($$(host, 'button.owner-toggle').find(b => (b.textContent ?? '').includes('carol')), 'carol 的分组');
    expect(carol.textContent).toContain('1 会话');
    const carolContent = controlledBy(carol);
    expect(cwds(carolContent)).toEqual(['/carol/gpu']);
    expect(carolContent.querySelector('.folder-row')).toBeNull();
  });

  test('别人的、无主的会话同样能右键放进自己的文件夹', () => {
    render({ selfUsername: 'admin', activeSessions: OWNED });
    rightClick(rowByCwd('/nobody'));
    openFolderMenu();
    click(subItem('官网'));
    expect(calls).toEqual([['move-session', 'gpubox1', 'orphan', 'site']]);
  });
});

// ── 拖放：真的 dnd-kit ──────────────────────────────────────
// jsdom 不做布局，所有元素的 getBoundingClientRect 都是 0×0，dnd-kit 的碰撞检测因此什么都碰不到。
// 这里只补「元素在屏幕上的位置」这一样宿主缺口（给要用到的元素各指定一个矩形），
// 传感器、激活距离、碰撞检测、onDragEnd 全是真的。
describe('桌面：拖放归类', () => {
  /** 给元素指定的矩形（只关心纵向；宽度缺省 200） */
  interface Rect { top: number; height: number; width?: number }
  const rects = new Map<Element, Rect>();
  const place = (el: Element, top: number, height = 30) => rects.set(el, { top, height });
  const rectOfPlaced = (el: Element) => must(rects.get(el), '用 place() 指定过位置的元素');
  // 拖起来之后才挂出来的元素（「移出文件夹」「移到最外层」条）：dnd-kit 在它挂载的那一刻就量位置，只能按类名事先约定
  const STRIP: Rect = { top: 700, height: 30 };
  const UNNEST: Rect = { top: 760, height: 30 };

  beforeEach(() => {
    rects.clear();
    vi.spyOn(window.Element.prototype, 'getBoundingClientRect').mockImplementation(function rectOf(this: Element): DOMRect {
      const r = rects.get(this) || (this.classList.contains('project-unfile') ? STRIP
        : this.classList.contains('project-unnest') ? UNNEST : { top: -10000, height: 0, width: 0 });
      const width = r.width ?? 200;
      return {
        x: 0, y: r.top, left: 0, top: r.top, width, height: r.height,
        right: width, bottom: r.top + r.height, toJSON() { return this; },
      };
    });
  });

  // dnd-kit 在一次拖拽结束后的 50ms 内会吞掉 click（免得松手被当成点击）。用例之间隔开，别让上一条的尾巴吞掉下一条的点击
  afterEach(() => new Promise(resolve => setTimeout(resolve, 60)));

  const mouse = (target: EventTarget, type: 'mousedown' | 'mousemove' | 'mouseup', y: number) => act(() => {
    target.dispatchEvent(new window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 20, clientY: y }));
  });

  /** 按住 from 拖到 to 的位置松开；to 给数字 = 直接拖到那个纵坐标。 */
  function drag(from: Element, to: Element | number) {
    const start = rectOfPlaced(from).top + 10;
    mouse(from, 'mousedown', start);
    mouse(document, 'mousemove', start + 8);          // 超过 5px 的激活距离，开始拖
    const end = (typeof to === 'number' ? to : rectOfPlaced(to).top) + 10;
    mouse(document, 'mousemove', end);
    mouse(document, 'mousemove', end + 1);
    mouse(document, 'mouseup', end + 1);
  }

  for (const pinned of [false, true]) for (const nested of [false, true]) {
    const title = `${pinned ? '置顶' : '普通'}${nested ? '嵌套' : '根级'}`;
    const sourceId = nested ? 'train' : 'arm';
    const sourceCwd = nested ? '/work/eval' : '/laptop/arm';
    const sourceMachine = nested ? 'workbox' : LAPTOP;
    const sourceSession = nested ? 'eval' : 'main';
    const setup = () => render({
      projectFolders: FOLDERS.map(f => f.id === 'site' ? { ...f, pinnedOrder: 1 }
        : pinned && f.id === sourceId ? { ...f, pinnedOrder: 0 } : f),
      activeSessions: SESSIONS.map((s, folderOrder) => ({ ...s, folderOrder })),
    });
    for (const [target, y] of [['title', 610], ['row', 650], ['bottom', 695], ['strip', 710]] as const) {
      test(`${title}会话移出到 ${target}：提示条出现后列表整体下移`, () => {
        setup();
        const from = rowByCwd(sourceCwd);
        place(from, 100); place(unfiled(), 570, 100);
        place($(unfiled(), '.unfiled-title'), 570);
        place(rowByCwd('/work/notes'), 600, 40);
        mouse(from, 'mousedown', 110); mouse(document, 'mousemove', 120);
        // The newly mounted strip pushes the unchanged-height list down by 30px.
        place(unfiled(), 600, 100); place($(unfiled(), '.unfiled-title'), 600);
        place(rowByCwd('/work/notes'), 630, 40);
        mouse(document, 'mousemove', y); mouse(document, 'mouseup', y);
        expect(calls).toEqual([['move-session', sourceMachine, sourceSession, null]]);
      });
    }
    for (const [name, id] of [['空着的', 'empty'], ['官网', 'site']]) test(`${title}会话跨普通和置顶文件夹：${name}`, () => {
      setup(); place(rowByCwd(sourceCwd), 100); place(folderRow(name), 400);
      drag(rowByCwd(sourceCwd), folderRow(name));
      expect(calls).toEqual([['move-session', sourceMachine, sourceSession, id]]);
    });
    test(`${title}接收外面的会话`, () => {
      setup(); place(rowByCwd('/gpu/main'), 500); place(folderRow(nested ? '训练' : '机械臂'), 100);
      drag(rowByCwd('/gpu/main'), folderRow(nested ? '训练' : '机械臂'));
      expect(calls).toEqual([['move-session', 'gpubox1', 'main', sourceId]]);
    });
    test(`${title}会话上下排序`, () => {
      render({ projectFolders: FOLDERS.map(f => pinned && f.id === sourceId ? { ...f, pinnedOrder: 0 } : f),
        activeSessions: SESSIONS.map((s, folderOrder) => ({ ...s, folderOrder, folderId: s.cwd === '/gpu/sweep' ? sourceId : s.folderId })) });
      place(rowByCwd(sourceCwd), 100); place(rowByCwd('/gpu/sweep'), 150, 40);
      drag(rowByCwd(sourceCwd), 142);
      expect(calls).toEqual([['move-session', sourceMachine, sourceSession, sourceId, 0]]);
    });
  }

  test('拖动途中标出落点：会话行上下半画插入线；会话拖到文件夹上整块高亮；松手后提示消失', () => {
    render({ activeSessions: SESSIONS.map((s, folderOrder) => ({ ...s, folderOrder })) });
    const from = rowByCwd('/work/eval');
    place(from, 100); place(rowByCwd('/gpu/sweep'), 150, 40); place(folderRow('官网'), 300, 40);
    mouse(from, 'mousedown', 110); mouse(document, 'mousemove', 120);
    mouse(document, 'mousemove', 155);
    expect(rowByCwd('/gpu/sweep').dataset.dropHint).toBe('before');
    expect(rowByCwd('/gpu/sweep').style.boxShadow).toMatch(/^inset 0(px)? 2px 0(px)? /);
    mouse(document, 'mousemove', 185);
    expect(rowByCwd('/gpu/sweep').dataset.dropHint).toBe('after');
    mouse(document, 'mousemove', 302);
    expect(rowByCwd('/gpu/sweep').dataset.dropHint).toBeUndefined();
    expect(folderNode('官网').dataset.dropHint).toBe('inside');
    mouse(document, 'mouseup', 302);
    expect(calls).toEqual([['move-session', 'workbox', 'eval', 'site']]);
    expect(host.querySelector('[data-drop-hint]')).toBeNull();
  });

  test('按住文件夹名或箭头拖去排序：松手那一下的 click 不打开项目面板、不折叠', () => {
    const panel = { todos: [], documents: [] };
    render({ projectFolders: FOLDERS.map(f => ({ ...f, panel })), onOpenProject: (...a: unknown[]) => calls.push(['open-project', ...a]) });
    for (const handle of ['button.folder-name', 'button.folder-toggle']) {
      calls.length = 0;
      place(folderRow('官网'), 100); place(folderRow('空着的'), 300, 40);
      const grip = must(folderRow('官网').querySelector(handle), handle);
      mouse(grip, 'mousedown', 110); mouse(document, 'mousemove', 120);
      mouse(document, 'mousemove', 320);
      mouse(document, 'mouseup', 320);
      click(grip);   // 浏览器在 mouseup 后紧接着派发到同一元素上的 click
      expect(calls).toEqual([['move-folder', 'site', 'empty']]);
      expect(must(folderRow('官网').querySelector('button.folder-toggle'), '箭头').getAttribute('aria-expanded')).toBe('true');
    }
  });

  test('拖文件夹到别的文件夹上沿：只画插入线，不把整个文件夹染成「放进去」', () => {
    render();
    place(folderRow('官网'), 100); place(folderRow('空着的'), 300, 40);
    mouse(folderRow('官网'), 'mousedown', 110); mouse(document, 'mousemove', 120);
    mouse(document, 'mousemove', 302);
    expect(folderNode('空着的').dataset.dropHint).toBe('before');
    expect(folderNode('空着的').style.background).toBe('transparent');
    mouse(document, 'mousemove', 320);
    expect(folderNode('空着的').dataset.dropHint).toBe('inside');
    mouse(document, 'mouseup', 320);
    expect(calls).toEqual([['move-folder', 'site', 'empty']]);
  });

  test('置顶父文件夹内未置顶的子文件夹会话也能移出', () => {
    render({ projectFolders: FOLDERS.map(f => f.id === 'arm' ? { ...f, pinnedOrder: 0 } : f) });
    place(folderRow('机械臂'), 100); place(folderRow('训练'), 130);
    place(rowByCwd('/work/eval'), 190); place(unfiled(), 500, 100);
    drag(rowByCwd('/work/eval'), 570);
    expect(calls).toEqual([['move-session', 'workbox', 'eval', null]]);
  });

  test('两个置顶文件夹的中部落点嵌套，边缘落点才调整置顶顺序', () => {
    render({ projectFolders: FOLDERS.map(f => f.id === 'site' ? { ...f, pinnedOrder: 0 } : f.id === 'train' ? { ...f, pinnedOrder: 1 } : f) });
    place(folderRow('训练'), 100); place(folderRow('官网'), 300, 40);
    drag(folderRow('训练'), 310);
    expect(calls).toEqual([['move-folder', 'train', 'site']]);
  });

  for (const kind of ['session', 'folder']) test(`顶层列表中能把置顶区的 ${kind} 拖到移出条`, () => {
    render({ projectFolders: FOLDERS.map(f => f.id === 'train' ? { ...f, pinnedOrder: 0 } : f) });
    const from = kind === 'session' ? rowByCwd('/work/eval') : folderRow('训练');
    place(from, 100); drag(from, kind === 'session' ? STRIP.top : UNNEST.top);
    expect(calls).toEqual([kind === 'session' ? ['move-session', 'workbox', 'eval', null] : ['move-folder', 'train', null]]);
  });

  test('把另一台开发机上没归类的会话拖进文件夹', () => {
    render();
    const row = rowByCwd('/gpu/main');
    place(row, 400);
    place(folderRow('官网'), 100);
    drag(row, folderRow('官网'));
    expect(calls).toEqual([['move-session', 'gpubox1', 'main', 'site']]);
  });

  test('把文件夹里的会话拖到另一个文件夹：换文件夹；拖回它原来的文件夹：不发请求', () => {
    render();
    const row = ownRow('训练', 1);   // workbox 上的 eval
    place(row, 200);
    place(folderRow('空着的'), 500);
    drag(row, folderRow('空着的'));
    expect(calls).toEqual([['move-session', 'workbox', 'eval', 'empty']]);

    calls.length = 0;
    rects.clear();
    place(row, 200);
    place(folderRow('训练'), 190, 60);
    drag(row, folderRow('训练'));
    expect(calls).toEqual([]);
  });

  test('置顶文件夹拖拽只改变置顶顺序，不改变原父级', () => {
    render({ projectFolders: FOLDERS.map(f => f.id === 'site' ? { ...f, pinnedOrder: 0 } : f.id === 'train' ? { ...f, pinnedOrder: 1 } : f) });
    place(folderRow('训练'), 100); place(folderRow('官网'), 300);
    drag(folderRow('训练'), 292);
    expect(calls).toEqual([['pin-folder', 'train', true, 0]]);
  });

  test('把文件夹里的会话拖到未归类列表标题上：移出文件夹', () => {
    render();
    const row = ownRow('机械臂', 0);
    const group = unfiled();
    place(row, 100);
    place(group, 600, 80);
    drag(row, group);
    expect(calls).toEqual([['move-session', LAPTOP, 'main', null]]);
  });

  test('未归类会话行不会抢列表的移出放置区；空列表也能接收', () => {
    for (const empty of [false, true]) {
      render({ activeSessions: empty ? SESSIONS.filter(s => s.folderId) : SESSIONS });
      calls.length = 0; rects.clear();
      const row = ownRow('机械臂', 0);
      place(row, 100); place(unfiled(), 500, 100);
      if (!empty) place(rowByCwd('/work/notes'), 520, 40);
      drag(row, 525);
      expect(calls).toEqual([['move-session', LAPTOP, 'main', null]]);
    }
  });

  test('拖动文件夹里的会话时出现「拖到这里移出文件夹」的放置区，放上去就移出；平时不显示', () => {
    render();
    expect(host.querySelector('.project-unfile')).toBeNull();
    const row = ownRow('官网', 0);
    place(row, 100);
    mouse(row, 'mousedown', 110);
    mouse(document, 'mousemove', 120);
    expect($(host, '.project-unfile').textContent).toBe('拖到这里移出文件夹');
    mouse(document, 'mouseup', 120);
    expect(calls).toEqual([]);   // 没放到任何目标上
    expect(host.querySelector('.project-unfile')).toBeNull();

    return new Promise(resolve => setTimeout(resolve, 60)).then(() => {
      drag(row, STRIP.top);
      expect(calls).toEqual([['move-session', LAPTOP, 'web', null]]);
      expect(host.querySelector('.project-unfile')).toBeNull();
    });
  });

  test('拖没归类的会话时不出现「移出文件夹」的放置区（它本来就不在文件夹里）', () => {
    render();
    const row = rowByCwd('/work/notes');
    place(row, 400);
    mouse(row, 'mousedown', 410);
    mouse(document, 'mousemove', 420);
    expect(host.querySelector('.project-unfile')).toBeNull();
    mouse(document, 'mouseup', 420);
    expect(calls).toEqual([]);
  });

  test('把文件夹拖进另一个文件夹：嵌套；拖进自己的子文件夹：不发请求', () => {
    render();
    place(folderRow('官网'), 100);
    place(folderRow('空着的'), 500);
    drag(folderRow('官网'), folderRow('空着的'));
    expect(calls).toEqual([['move-folder', 'site', 'empty']]);

    calls.length = 0;
    rects.clear();
    place(folderRow('机械臂'), 100);
    place(folderRow('训练'), 300);
    drag(folderRow('机械臂'), folderRow('训练'));
    expect(calls).toEqual([]);
  });

  test('置顶组可以拖入文件夹', () => {
    render();
    const row = rowByCwd('/work/top');
    place(row, 10); place(folderRow('机械臂'), 200);
    drag(row, folderRow('机械臂'));
    expect(calls).toEqual([['move-session', 'workbox', 'top', 'arm']]);
  });

  test('文件夹标题上部 / 下部排序，中部嵌套；展开的子树不会抢标题', () => {
    for (const [offset, expected] of [[-8, ['move-folder', 'empty', null, 0]], [17, ['move-folder', 'empty', null, 1]], [2, ['move-folder', 'empty', 'site']]] as const) {
      render(); calls.length = 0; rects.clear();
      place(folderRow('空着的'), 300); place(folderNode('官网'), 100, 160); place(folderRow('官网'), 100, 30);
      drag(folderRow('空着的'), 100 + offset);
      expect(calls).toEqual([expected]);
    }
  });

  test('会话行上下半部决定前后；跨机同名按完整身份定位', () => {
    const sessions = SESSIONS.map((s, index) => ({ ...s, folderOrder: index }));
    for (const [offset, position] of [[-8, 0], [15, 1]]) {
      render({ activeSessions: sessions }); calls.length = 0; rects.clear();
      place(rowByCwd('/work/eval'), 300); place(rowByCwd('/gpu/sweep'), 100, 40);
      drag(rowByCwd('/work/eval'), 100 + offset);
      expect(calls).toEqual([['move-session', 'workbox', 'eval', 'train', position]]);
    }
  });

  test('旧 relay（没推过项目文件夹）：会话拖不起来，拖到未归类列表上也不发 move_session（否则旧 daemon 会删掉磁盘上的旧归类）', () => {
    // 旧 relay 原样下发开发机上的旧 folderId
    const legacy = [
      { machineId: 'workbox', sessionId: 'eval', cwd: '/work/eval', folderId: 'legacy-1', isRunning: false },
      { machineId: 'gpubox1', sessionId: 'main', cwd: '/gpu/main', folderId: null, isRunning: false },
    ];
    render({ projectFolders: null, activeSessions: legacy });
    const row = rowByCwd('/work/eval');
    const group = unfiled();
    place(row, 100);
    place(group, 400, 80);
    drag(row, group);
    expect(calls).toEqual([]);
    click($(row, 'button.sess-name'));
    expect(calls.map(call => call.slice(0, 3))).toEqual([['open', 'workbox', 'eval']]);
  });

  describe('三级嵌套：根、父、子三个放置区按真实布局同时参与命中', () => {
    // 项目 ⊃ 子项目 ⊃ 孙项目，另有一个根级的「别的」。每个文件夹的放置区是整个节点（标题行 + 展开的内容），
    // 根的放置区包住整棵树 —— 矩形按真实布局给：父节点的矩形包住子节点，根包住全部（只多出底部 2px 的内边距）。
    const NESTED: ProjectFolder[] = [
      { id: 'p', name: '项目', parentId: null },
      { id: 'c', name: '子项目', parentId: 'p' },
      { id: 'g', name: '孙项目', parentId: 'c' },
      { id: 'o', name: '别的', parentId: null },
    ];
    const NESTED_SESSIONS = [
      { machineId: 'workbox', sessionId: 'in-child', cwd: '/w/in-child', folderId: 'c', isRunning: false },
      { machineId: 'workbox', sessionId: 'in-parent', cwd: '/w/in-parent', folderId: 'p', isRunning: false },
      { machineId: 'workbox', sessionId: 'loose', cwd: '/w/loose', folderId: null, isRunning: false },
    ];
    /** 把整棵树按真实的上下嵌套摆好：每行 30px。 */
    function layOut() {
      const rootArea = must(folderNode('项目').parentElement, '项目文件夹的根放置区');
      place(rootArea, 0, 182);
      place(folderNode('项目'), 0, 150); place(folderRow('项目'), 0);
      place(folderNode('子项目'), 30, 90); place(folderRow('子项目'), 30);
      place(folderRow('孙项目'), 60, 30); place(folderRow('孙项目'), 60);
      place(ownRow('子项目', 0), 90);
      place(ownRow('项目', 0), 120);
      place(folderRow('别的'), 150, 30); place(folderRow('别的'), 150);
      place(rowByCwd('/w/loose'), 400);
    }

    test('会话落到父行、子行、孙行上：各自发出那一层的文件夹 id（嵌在外面的大矩形不会抢走）', () => {
      for (const [target, id] of [['项目', 'p'], ['子项目', 'c'], ['孙项目', 'g']] as const) {
        render({ projectFolders: NESTED, activeSessions: NESTED_SESSIONS });
        calls.length = 0;
        rects.clear();
        layOut();
        drag(rowByCwd('/w/loose'), folderRow(target));
        expect(calls).toEqual([['move-session', 'workbox', 'loose', id]]);
      }
    });

    test('文件夹落到另一个文件夹的标题行上：嵌进那一层', () => {
      render({ projectFolders: NESTED, activeSessions: NESTED_SESSIONS });
      layOut();
      drag(folderRow('别的'), folderRow('子项目'));
      expect(calls).toEqual([['move-folder', 'o', 'c']]);
    });

    test('子文件夹挪回最外层：拖动嵌套的文件夹时出现「移到最外层」的放置区，放上去就移到根级', () => {
      render({ projectFolders: NESTED, activeSessions: NESTED_SESSIONS });
      layOut();
      // 根的放置区和树一样大，空白只有底部 2px：拖到最后一个文件夹下面，要么落在「别的」上、要么落在树外面
      drag(folderRow('孙项目'), 152);
      expect(calls).toEqual([['move-folder', 'g', 'o']]);
      calls.length = 0;
      return new Promise(resolve => setTimeout(resolve, 60)).then(() => {
        expect(host.querySelector('.project-unnest')).toBeNull();
        drag(folderRow('孙项目'), UNNEST.top);
        expect(calls).toEqual([['move-folder', 'g', null]]);
        expect(host.querySelector('.project-unnest')).toBeNull();
      });
    });

    test('拖根级的文件夹、拖会话时不出现「移到最外层」（它们本来就在最外层 / 会话没有根级）', () => {
      render({ projectFolders: NESTED, activeSessions: NESTED_SESSIONS });
      layOut();
      for (const from of [folderRow('别的'), ownRow('子项目', 0)]) {
        const top = rectOfPlaced(from).top;
        mouse(from, 'mousedown', top + 10);
        mouse(document, 'mousemove', top + 20);
        expect(host.querySelector('.project-unnest')).toBeNull();
        mouse(document, 'mouseup', top + 20);
      }
      expect(calls).toEqual([]);
    });
  });

  test('点一下（没拖过激活距离）仍然是打开会话，不会被当成拖拽', () => {
    render();
    const row = rowByCwd('/gpu/main');
    place(row, 400);
    mouse(row, 'mousedown', 410);
    mouse(document, 'mousemove', 412);
    mouse(document, 'mouseup', 412);
    click(row);
    expect(calls.map(c => [c[0], c[1], c[2], c[4]])).toEqual([['open', 'gpubox1', 'main', '/gpu/main']]);
  });
});

for (const pinned of [false, true]) test(`folder plus launches root and nested folders without collapsing them (pinned=${pinned})`, () => {
  render({ projectFolders: FOLDERS.map(f => f.id === 'arm' && pinned ? { ...f, pinnedOrder: 0 } : f) });
  for (const [name, id] of [['机械臂', 'arm'], ['训练', 'train']]) {
    const button = $(folderRow(name), 'button[aria-label="在这里新建会话"]');
    expect(button.title).toBe('在这里新建会话');
    click(button);
    expect(calls.at(-1)).toEqual(['launch-folder', id]);
    expect(ownRows('训练')).toHaveLength(2);
    expect(folderRowOrNull('训练')).not.toBeNull();
  }
});

describe('桌面：搜索也搜文件夹', () => {
  const search = () => must(host.querySelector<HTMLInputElement>('input[type=search]'), '搜索框');
  const hits = () => $$(host, '.folder-search-hit').map(b => [$(b, '.folder-search-path').textContent, $(b, '.folder-search-count').textContent]);
  const hit = (path: string) => must($$(host, '.folder-search-hit').find(b => $(b, '.folder-search-path').textContent === path), `文件夹结果 ${path}`);
  const headings = () => $$(host, '[role=heading]').map(h => h.textContent);
  let scrolled: Element[];
  beforeEach(() => {
    scrolled = [];
    // jsdom 没有 scrollIntoView（宿主 API）：装一个记录调用的实现，替的是宿主，不是被测对象
    window.HTMLElement.prototype.scrollIntoView = function scrollIntoView(this: HTMLElement) { scrolled.push(this); };
  });
  afterEach(() => { delete (window.HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView; vi.useRealTimers(); });

  test('按名字命中的文件夹排在最前（完整路径 + 子树会话数），文件夹里的会话也算命中', () => {
    render();
    expect(search().placeholder).toBe('搜索会话或文件夹');
    typeInto(search(), '机械臂');
    expect(hits()).toEqual([['机械臂', '3']]);
    expect(headings()).toEqual(['文件夹', '会话']);
    expect(rowsIn(host).map(cwdOf).sort()).toEqual(['/gpu/sweep', '/laptop/arm', '/work/eval']);
    expect(hit('机械臂').title).toBe('在列表里定位到 机械臂');
  });

  test('关键词带「/」按完整路径找子文件夹；只命中会话时不出分组标题；都不命中给提示', () => {
    render();
    typeInto(search(), '机械臂 / 训练');
    expect(hits()).toEqual([['机械臂 / 训练', '2']]);
    // 路径里的「/」两边不打空格也行，文件夹和里面的会话都找得到
    typeInto(search(), '机械臂/训练');
    expect(hits()).toEqual([['机械臂 / 训练', '2']]);
    expect(rowsIn(host).map(cwdOf).sort()).toEqual(['/gpu/sweep', '/work/eval']);
    typeInto(search(), 'notes');
    expect(hits()).toEqual([]);
    expect(headings()).toEqual([]);
    expect(rowsIn(host).map(cwdOf)).toEqual(['/work/notes']);
    typeInto(search(), '没有这个');
    expect(host.textContent).toContain('没有匹配的会话或文件夹，请更换关键词');
  });

  test('点文件夹结果：退出搜索，展开它和折着的上级，滚到它并亮一下，过一会儿灭', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    render();
    click(must(folderRow('机械臂').querySelector('button.folder-toggle'), '机械臂的箭头'));
    expect(folderRowOrNull('训练')).toBeNull();
    typeInto(search(), '训练');
    click(hit('机械臂 / 训练'));
    expect(search().value).toBe('');
    expect(ownRows('训练').map(cwdOf).sort()).toEqual(['/gpu/sweep', '/work/eval']);
    expect(folderRow('训练').dataset.revealed).toBe('true');
    expect(scrolled).toEqual([folderRow('训练')]);
    act(() => { vi.advanceTimersByTime(REVEAL_FLASH_MS); });
    expect(folderRow('训练').dataset.revealed).toBeUndefined();
  });

  test('定位后高亮还没灭就又搜索：高亮照样按时灭，清空搜索回到树时不再滚过去', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    render();
    typeInto(search(), '训练');
    click(hit('机械臂 / 训练'));
    expect(scrolled).toEqual([folderRow('训练')]);
    typeInto(search(), 'notes');
    act(() => { vi.advanceTimersByTime(REVEAL_FLASH_MS); });
    typeInto(search(), '');
    expect(folderRow('训练').dataset.revealed).toBeUndefined();
    expect(scrolled).toHaveLength(1);
  });

  test('文件夹在折着的置顶区里：定位时把置顶区也展开', () => {
    render({ projectFolders: FOLDERS.map(f => f.id === 'train' ? { ...f, pinnedOrder: 0 } : f) });
    click(must(host.querySelector('[aria-label="收起置顶"]'), '收起置顶'));
    expect(folderRowOrNull('训练')).toBeNull();
    typeInto(search(), '训练');
    click(hit('机械臂 / 训练'));
    expect(host.querySelector('[aria-label="收起置顶"]')).not.toBeNull();
    expect(folderRow('训练').dataset.revealed).toBe('true');
    expect(scrolled).toEqual([folderRow('训练')]);
  });
});

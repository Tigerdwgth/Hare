// 手机版会话列表：机器选择、红绿灯、打开 / 关闭 / 停止、新建会话。
// 渲染真组件、点真按钮，断言的是「点下去到底调了什么、带了什么参数」——
// 参数错了（比如新建会话没带 cwd）页面看起来一切正常，终端却开在错的目录里。

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { confirmDialog, confirmDialogButton } from './support/dashboard-harness.js';
import { ConfirmHost } from './support/confirm-host';
import { createListPlace } from '../src/mobile/list-place';
import MobileSessionList from '../src/mobile/MobileSessionList.jsx';
import { sessionKey } from '../src/session-key.js';
import { DARK } from '../src/theme.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let calls;

const MACHINES = [
  { machineId: 'workbox', defaultWorkDir: '/Users/kai', sessionCount: 2 },
  { machineId: 'gpubox1', defaultWorkDir: '/home/sam', sessionCount: 1 },
];

const SESSIONS = [
  { machineId: 'workbox', sessionId: 'cc-abc', cwd: '/Users/kai/Hare', isRunning: true, statusPhase: 'working', mtime: new Date().toISOString() },
  { machineId: 'workbox', sessionId: 'my-shell', cwd: '/Users/kai/tmp', isRunning: false, mtime: new Date().toISOString() },
];

function render(overrides = {}) {
  const props = {
    machines: MACHINES,
    sessions: SESSIONS,
    openSessionKeys: new Set([sessionKey('workbox', 'my-shell')]),
    activeSessionKey: sessionKey('workbox', 'my-shell'),
    onOpen: (...a) => calls.push(['open', ...a]),
    onCloseTab: (...a) => calls.push(['close', ...a]),
    onStop: (...a) => calls.push(['stop', ...a]),
    onCreate: (...a) => calls.push(['create', ...a]),
    onRenameSession: (...a) => calls.push(['renameSession', ...a]),
    ...overrides,
  };
  act(() => { root.render(<ConfirmHost><MobileSessionList place={createListPlace()} {...props} /></ConfirmHost>); });
}

const buttons = () => Array.from(host.querySelectorAll('button'));
const byText = (t) => buttons().find(b => b.textContent === t);
const click = (el) => act(() => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });

/** 一行会话 = 带 borderLeft 的那层 div，用它显示的 cwd 定位（cwd 在列表里唯一）。 */
function row(cwd) {
  const el = Array.from(host.querySelectorAll('div')).find(d => (
    d.style.borderLeft && d.textContent.includes(cwd)
  ));
  if (!el) throw new Error(`找不到 cwd 为「${cwd}」的会话行`);
  return el;
}

const RUNNING_ROW = '/Users/kai/Hare';   // cc-abc，红灯
const IDLE_ROW = '/Users/kai/tmp';               // my-shell，绿灯、已打开、当前选中

/** 受控 input 要用原生 setter 赋值，React 覆盖了实例上的 value setter。 */
function type(input, value) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

/** 底部面板里的一项：按钮文字里同时有标签和提示，用 includes 匹配。 */
const sheetButtons = () => Array.from(host.querySelectorAll('.hare-sheet-up button'));
function sheetItem(text) {
  const el = sheetButtons().find(b => b.textContent.includes(text));
  if (!el) throw new Error(`面板里找不到「${text}」`);
  return el;
}

const rgb = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
};

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  calls = [];
  localStorage.clear();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('机器选择', () => {
  test('一台机器都没在线时说清楚，而不是空白一片', () => {
    render({ machines: [], sessions: [] });
    expect(host.textContent).toContain('没有在线的开发机');
  });
});

describe('红绿灯', () => {
  test('一条会话变更只重新计算该行；未变的行仍调用最新的打开操作', () => {
    let detailReads = 0;
    const unchanged = {
      ...SESSIONS[1],
      get cwd() { detailReads++; return IDLE_ROW; },
    };
    render({ sessions: [SESSIONS[0], unchanged] });
    expect(detailReads).toBeGreaterThan(0);
    detailReads = 0;
    render({
      sessions: [{ ...SESSIONS[0], statusPhase: 'idle' }, unchanged],
      onOpen: (...args) => calls.push(['latest', ...args]),
    });
    expect(row(RUNNING_ROW).querySelector('span[title="空闲"]')).toBeTruthy();
    expect(detailReads).toBe(0);
    click(row(IDLE_ROW));
    expect(calls).toEqual([['latest', 'workbox', 'my-shell', ['claude', '--resume', 'my-shell'], IDLE_ROW]]);
  });

  test('等人处理的红灯一直亮着，不闪', () => {
    render({ sessions: [{ ...SESSIONS[0], statusPhase: 'permission' }, { ...SESSIONS[1], statusPhase: 'question' }] });
    const lights = Array.from(host.querySelectorAll('span[title="等你确认"], span[title="等你回答"]')).filter(el => el.style.background === rgb(DARK.danger));
    expect(lights.length).toBeGreaterThanOrEqual(2);
    expect(lights.map(el => el.style.animation).join('')).toBe('');
  });

  test('relay 的 working 是黄灯，idle 是绿灯', () => {
    render();
    const running = row(RUNNING_ROW).querySelector('span[title="工作中"]');
    const idle = row(IDLE_ROW).querySelector('span[title="空闲"]');
    expect(running).toBeTruthy();
    expect(idle).toBeTruthy();
    expect(running.style.background).toBe(rgb(DARK.working));
    expect(running.style.animation).toContain('hare-working');
    expect(idle.style.background).toBe(rgb(DARK.success));
  });
});

describe('会话行上写什么', () => {
  const needed = () => [...host.querySelectorAll('.needs-you .mobile-session-row')];

  test('「需要你」里一个会话一行：红灯写等什么，做完的写多久以前；机器、工具和目录不写，重名的跟着机器名', () => {
    const at = new Date(Date.now() - 5 * 60_000).toISOString();
    const deploy = over => ({ sessionId: 'deploy', cwd: '/w/deploy', tool: 'claude', isRunning: true, statusAt: 5, statusPhase: 'permission', mtime: at, ...over });
    render({ sessions: [deploy({ machineId: 'workbox' }), deploy({ machineId: 'laptop-a', statusPhase: 'question' }),
      { sessionId: 'notes', machineId: 'workbox', cwd: '/w/notes', tool: 'claude', isRunning: true, statusAt: 4, statusPhase: 'done', completionUnread: true, mtime: at }] });
    expect(needed().map(el => el.textContent).sort()).toEqual(['deploylaptop-a等你回答', 'deployworkbox等你确认', 'notes5 分钟']);
    expect(needed().map(el => el.querySelector('.sess-name').parentElement.title)).toContain('deploy · laptop-a\n/w/deploy');
  });

  test('别的行：时间在名字那一行的右端；有仓库就不写路径；开着的不写字，当前的那个带 aria-current', () => {
    const git = { root: '/Users/kai/Hare', repoRoot: '/Users/kai/Hare', repoName: 'Hare', branch: 'main', linked: false };
    render({ sessions: [{ ...SESSIONS[0], git }, SESSIONS[1]] });
    const [first, second] = ['cc-abc', 'my-shell'].map(id => [...host.querySelectorAll('.mobile-session-row')].find(el => el.dataset.row.endsWith(id)));
    expect(first.querySelector('.mobile-sess-meta').textContent).toContain('Haremain');
    expect(first.querySelector('.mobile-sess-meta').textContent).not.toContain('/Users/kai');
    expect(second.querySelector('.mobile-sess-meta').textContent).toContain(IDLE_ROW);
    expect(host.textContent).not.toMatch(/已选中|已打开/);
    expect([...host.querySelectorAll('[aria-current]')].map(el => el.getAttribute('aria-label'))).toEqual(['my-shell']);
  });
});

describe('打开 / 关闭 / 停止', () => {
  test('点一行会话就打开它，并带上启动命令与 cwd', () => {
    render();
    click(row(RUNNING_ROW));
    // cc- 前缀的自动会话标题取 cwd 末段
    expect(calls).toEqual([['open', 'workbox', 'cc-abc', ['claude', '--resume', 'cc-abc'], '/Users/kai/Hare']]);
  });

  test('✕ 只对已打开的会话出现，且只关标签不打开会话', () => {
    render();
    expect(row(RUNNING_ROW).querySelector('button[aria-label="关闭标签"]')).toBeNull();
    const close = row(IDLE_ROW).querySelector('button[aria-label="关闭标签"]');
    expect(close).toBeTruthy();
    click(close);
    expect(calls).toEqual([['close', 'workbox', 'my-shell']]);   // 没有多出一条 open
  });

  test('停止会话藏在 ⋯ 面板里，两步才点得到（行尾不放一碰就杀进程的按钮）', () => {
    render();
    // 行上没有直接的停止按钮
    expect(row(RUNNING_ROW).querySelector('button[aria-label="停止会话"]')).toBeNull();
    click(row(RUNNING_ROW).querySelector('button[aria-label="会话操作"]'));
    expect(calls).toEqual([]);                      // 开面板不该顺带把会话打开
    click(sheetItem('停止会话'));
    expect(calls).toEqual([['stop', 'workbox', 'cc-abc']]);
  });

  test('重命名藏在 ⋯ 面板里：预填当前显示名，确认后带上原 sessionId 与新名', () => {
    render();
    click(row(IDLE_ROW).querySelector('button[aria-label="会话操作"]'));
    click(sheetItem('重命名'));
    const input = host.querySelector('.hare-sheet-up input');
    expect(input.value).toBe('my-shell');            // 用户自己起的会话名，标题即原名
    type(input, 'my-dev');
    click(sheetItem('确定'));
    expect(calls).toEqual([['renameSession', 'workbox', 'my-shell', 'my-dev']]);
  });

  test('⋯ 面板的标题下写着目录；名字是标题时，前面还有它的地址', () => {
    render({ sessions: [{ ...SESSIONS[0], title: '修登录', machineId: 'workbox' }, SESSIONS[1]] });
    const subtitle = text => { click([...host.querySelectorAll('.mobile-session-row')].find(el => el.textContent.includes(text)).querySelector('button[aria-label="会话操作"]')); return host.querySelector('.hare-sheet-up').textContent; };
    expect(subtitle('修登录')).toContain('workbox/cc-abc · /Users/kai/Hare');
    expect(subtitle('my-shell')).toContain('my-shell' + IDLE_ROW);
  });

  test('自动会话（cc-）重命名时预填的是 cwd 末段，不是没法读的 cc-abc', () => {
    render();
    click(row(RUNNING_ROW).querySelector('button[aria-label="会话操作"]'));
    click(sheetItem('重命名'));
    expect(host.querySelector('.hare-sheet-up input').value).toBe('Hare');
  });

  test('当前会话高亮，其它的不高亮', () => {
    render();
    expect(row(IDLE_ROW).style.borderLeft).toContain(rgb(DARK.accent));
    expect(row(RUNNING_ROW).style.borderLeft).toContain('transparent');
  });
});

describe('复制对话 ID', () => {
  // jsdom 没有 document.execCommand（宿主 API）：装一个记录调用的实现，替的是宿主，不是被测对象
  afterEach(() => { delete document.execCommand; });

  test('有对话 ID 的会话在 ⋯ 面板里能复制完整 ID，没有的不出现这一项', () => {
    const copied = [];
    document.execCommand = (cmd) => { copied.push({ cmd, text: document.querySelector('textarea')?.value }); return true; };
    const uuid = '6413b165-4754-4028-8af3-23e0cd88ce4d';
    render({ sessions: [{ ...SESSIONS[0], agent: 'agy', conversationId: uuid }, SESSIONS[1]] });
    click(row(RUNNING_ROW).querySelector('button[aria-label="会话操作"]'));
    click(sheetItem('复制对话 ID（6413b165）'));
    expect(copied).toEqual([{ cmd: 'copy', text: uuid }]);
    expect(host.querySelector('.hare-sheet-up')).toBeNull();   // 复制后面板收起
    click(row(IDLE_ROW).querySelector('button[aria-label="会话操作"]'));
    expect(sheetButtons().some(b => b.textContent.includes('复制对话 ID'))).toBe(false);
  });

  test('对不上对话 ID 的会话在 ⋯ 面板里给窗口编号（zmx 会话名）', () => {
    const copied = [];
    document.execCommand = (cmd) => { copied.push({ cmd, text: document.querySelector('textarea')?.value }); return true; };
    render({ sessions: [{ ...SESSIONS[0], agent: 'codex', zmxName: 'cc-3f2a9c0d1e7b' }, SESSIONS[1]] });
    click(row(RUNNING_ROW).querySelector('button[aria-label="会话操作"]'));
    expect(sheetButtons().some(b => b.textContent.includes('复制对话 ID'))).toBe(false);
    click(sheetItem('复制窗口编号（cc-3f2a9c0d1e7b）'));
    expect(copied).toEqual([{ cmd: 'copy', text: 'cc-3f2a9c0d1e7b' }]);
  });
});

describe('新建会话', () => {
  test('默认收起，点「＋ 新建」才展开', () => {
    render();
    expect(host.textContent).not.toContain('工作目录');
    click(byText('新建'));
    expect(host.textContent).toContain('工作目录');
  });

  test('目录预填这台机器的默认工作目录', () => {
    render();
    click(byText('新建'));
    const dir = host.querySelector('input[placeholder="/home/you/project"]');
    expect(dir.value).toBe('/Users/kai');
  });

  test('已有会话的 cwd 作为快捷选项，点一下就填进去', () => {
    render();
    click(byText('新建'));
    const chip = byText('/Users/kai/tmp');
    expect(chip).toBeTruthy();
    click(chip);
    expect(host.querySelector('input[placeholder="/home/you/project"]').value).toBe('/Users/kai/tmp');
  });

  test('选 CLI + 填目录 → 带着机器/目录/命令创建，并收起面板', async () => {
    render();
    click(byText('新建'));
    click(byText('bash'));
    type(host.querySelector('input[placeholder="/home/you/project"]'), '/srv/app');
    await act(async () => byText('在这里启动').click());
    expect(calls).toEqual([['create', 'workbox', '/srv/app', ['bash']]]);
    expect(host.textContent).not.toContain('工作目录');
  });

  test('当前会话在文件夹里：新建面板默认归入那个文件夹（可取消），创建时带上它', async () => {
    const folders = [{ id: 'arm', name: '机械臂', parentId: null }, { id: 'train', name: '训练', parentId: 'arm' }];
    const filed = { machineId: 'workbox', sessionId: 'eval', cwd: '/Users/kai/eval', folderId: 'train', folderOrder: 0, mtime: new Date().toISOString() };
    render({ folders, folderSessions: [filed], activeSessionKey: sessionKey('workbox', 'eval') });
    click(byText('新建'));
    expect(host.querySelector('.launch-default-folder').textContent).toBe('归入文件夹：机械臂 / 训练');
    click(byText('bash'));
    await act(async () => byText('在这里启动').click());
    click(byText('新建'));
    act(() => host.querySelector('.launch-default-folder input').click());
    click(byText('bash'));
    await act(async () => byText('在这里启动').click());
    expect(calls).toEqual([['create', 'workbox', '/Users/kai', ['bash'], 'train'], ['create', 'workbox', '/Users/kai', ['bash']]]);
  });

  test('当前会话没归类：新建面板没有归入文件夹的选项', () => {
    render({ folders: [{ id: 'arm', name: '机械臂', parentId: null }] });
    click(byText('新建'));
    expect(host.querySelector('.launch-default-folder')).toBeNull();
  });

  // 面板开着时切表单机器：预填的是上一台机器的目录，不换掉就会把会话开到
  // 新机器上一个不存在的路径里（macOS 的 /Users/... 拿去 Linux 开发机上）
  test('面板开着时切到另一台机器：目录换成那台机器的默认目录，创建也落在那台', () => {
    render();
    click(byText('新建'));
    expect(host.querySelector('input[placeholder="/home/you/project"]').value).toBe('/Users/kai');
    act(() => {
      const select = host.querySelector('select');
      select.value = 'gpubox1';
      select.dispatchEvent(new window.Event('change', { bubbles: true }));
    });
    expect(host.querySelector('input[placeholder="/home/you/project"]').value).toBe('/home/sam');
    click(byText('在这里启动'));
    expect(calls).toEqual([['create', 'gpubox1', '/home/sam', expect.any(Array)]]);
  });

  test('目录为空时不让创建 —— 开在哪儿都不知道', () => {
    render({ machines: [{ machineId: 'workbox', defaultWorkDir: '', sessionCount: 0 }], sessions: [] });
    click(byText('新建'));
    const go = byText('在这里启动');
    expect(go.disabled).toBe(true);
    click(go);
    expect(calls).toEqual([]);
  });
});

describe('空列表', () => {
  test('没有会话时给的是下一步动作，不是一片空白', () => {
    render({ sessions: [], openSessionKeys: new Set(), activeSessionKey: null });
    expect(host.textContent).toContain('暂无会话');
    expect(host.textContent).toContain('点「新建」开始第一个');
    expect(host.textContent).not.toContain('邀请码');
    render({ machines: [], sessions: [], openSessionKeys: new Set(), activeSessionKey: null });
    expect(host.textContent).toContain('没有在线的开发机');
    expect(host.textContent).toContain('请让管理员发一个邀请码');
  });
});

// ── 项目文件夹（跨开发机）────────────────────────────────────────
//
// 手机上没有右键也不能拖拽（拖拽 sensor 会和列表滚动抢手势），所有文件夹操作都走
// 「⋯ → 底部面板」。这里断言的就是那条唯一通路：点下去到底调了什么、带了什么参数。
// 文件夹是登录用户自己的一棵树，不挂在哪台开发机下面：操作都不带机器名，
// 与 MobileShell 的输入一致：folderSessions 是归类会话，sessions 是所有机器上的未归类会话。

const FOLDERS = [
  { id: 'f-work', name: '工作', parentId: null },
  { id: 'f-sub', name: '子项目', parentId: 'f-work' },
  { id: 'f-misc', name: '杂项', parentId: null },
];

const GPU_ROW = '/home/sam/train';
// cc-abc（workbox）和 train（gpubox1）放在同一个子文件夹里，my-shell 没归类
const FOLDER_SESSIONS = [
  { ...SESSIONS[0], folderId: 'f-sub' },
  { machineId: 'gpubox1', sessionId: 'train', cwd: GPU_ROW, folderId: 'f-sub', isRunning: false, mtime: new Date().toISOString() },
].map((s, folderOrder) => ({ ...s, folderOrder }));
const LOOSE_SESSIONS = [{ ...SESSIONS[1], folderId: null }];

function renderWithFolders(overrides = {}) {
  render({
    folders: FOLDERS,
    folderSessions: FOLDER_SESSIONS,
    sessions: LOOSE_SESSIONS,
    onMoveSession: (...a) => calls.push(['moveSession', ...a]),
    onCreateFolder: (...a) => calls.push(['createFolder', ...a]),
    onRenameFolder: (...a) => calls.push(['renameFolder', ...a]),
    onDeleteFolder: (...a) => calls.push(['deleteFolder', ...a]),
    onMoveFolder: (...a) => calls.push(['moveFolder', ...a]),
    onPinSession: (...a) => calls.push(['pin', ...a]),
    ...overrides,
  });
}

/** 文件夹行：用 aria-label 定位，避免和会话行混淆。 */
const folderRow = (name) => {
  const el = host.querySelector(`div[aria-label="文件夹 ${name}"]`);
  if (!el) throw new Error(`找不到文件夹行「${name}」`);
  return el;
};
const folderMenu = (name) => folderRow(name).querySelector(`button[aria-label="文件夹操作 ${name}"]`);
const hasRow = (cwd) => Array.from(host.querySelectorAll('div')).some(
  d => d.style.borderLeft && d.textContent.includes(cwd)
);
const createFolderButton = () => host.querySelector('button[aria-label="新建文件夹"]');

describe('项目文件夹', () => {
  test('相邻文件夹状态变化时，保留未变的待办徽标并刷新当前汇总', () => {
    let reads = 0;
    const panel = { get todos() { reads++; return [{ completedAt: null }]; } };
    const folders = FOLDERS.map(folder => folder.id === 'f-misc' ? { ...folder, panel } : folder);
    renderWithFolders({ folders });
    expect(reads).toBeGreaterThan(0);
    reads = 0;
    renderWithFolders({ folders, folderSessions: FOLDER_SESSIONS.map(s => ({ ...s, statusPhase: 'idle' })) });
    expect(folderRow('工作').querySelector('.folder-status').dataset.phase).toBe('idle');
    expect(reads).toBe(0);
    click(folderMenu('工作'));
    expect(host.querySelector('.hare-sheet-up').textContent).toContain('2 个会话');
  });

  test('按树渲染：子文件夹缩进在父级下；一个文件夹里放着两台开发机的会话，每行标出机器名', () => {
    renderWithFolders();
    expect(folderRow('工作')).toBeTruthy();
    expect(folderRow('子项目')).toBeTruthy();
    // 子文件夹的缩进要比父级深
    const pad = (el) => parseInt(el.style.paddingLeft, 10);
    expect(pad(folderRow('子项目'))).toBeGreaterThan(pad(folderRow('工作')));
    expect(row(RUNNING_ROW).querySelector('[title="开发机 workbox"]').textContent).toBe('workbox');
    expect(row(GPU_ROW).querySelector('[title="开发机 gpubox1"]').textContent).toBe('gpubox1');
    // 没归类的会话仍在列表里（不会因为有了文件夹就消失），行上同样标出机器名
    expect(hasRow(IDLE_ROW)).toBe(true);
    expect(row(IDLE_ROW).querySelector('[title="开发机 workbox"]').textContent).toBe('workbox');
  });

  test('排在置顶组下面、未归类会话上面；计数是所有开发机上归了类的会话', () => {
    renderWithFolders({
      pinnedSessions: [{ machineId: 'gpubox1', sessionId: 'top', cwd: '/home/sam/top', pinnedAt: 5, mtime: new Date().toISOString() }],
    });
    const text = host.textContent;
    expect(text.indexOf('置顶')).toBeLessThan(text.indexOf('工作'));
    expect(text.indexOf('工作')).toBeLessThan(text.indexOf(IDLE_ROW));
    expect(folderRow('工作').textContent).toContain('2');
    expect(host.querySelector('.machine-section').textContent).toContain('未归类');
  });


  test('点文件夹里另一台机器上的会话：按它自己的机器打开，不是当前选中的那台', () => {
    renderWithFolders();
    click(row(GPU_ROW));
    expect(calls.map(c => c.slice(0, 3))).toEqual([['open', 'gpubox1', 'train']]);
  });

  test('点文件夹行折叠，里面的会话真的从列表里消失（不是只藏起来）', () => {
    renderWithFolders();
    expect(hasRow(RUNNING_ROW)).toBe(true);
    click(folderRow('工作'));                 // 折叠父级，连子树一起收
    expect(hasRow(RUNNING_ROW)).toBe(false);
    expect(host.querySelector('div[aria-label="文件夹 子项目"]')).toBeNull();
    click(folderRow('工作'));                 // 再点展开
    expect(hasRow(RUNNING_ROW)).toBe(true);
  });

  test('折叠后仍显示会话数，里面有在跑的会话就亮红点', () => {
    renderWithFolders();
    click(folderRow('工作'));
    // 「工作」子树里有两台机器上的两个会话，其中 cc-abc 在跑
    expect(folderRow('工作').textContent).toContain('2');
    const dot = Array.from(folderRow('工作').querySelectorAll('span'))
      .find(el => el.style.borderRadius === '50%');
    expect(dot).toBeTruthy();
  });

  test('空文件夹给出怎么放东西进去的提示，而不是一片空白', () => {
    renderWithFolders();
    expect(host.textContent).toContain('空文件夹');
  });

  test('没归类的会话 ⋯ → 移动到文件夹 → 选目标，带对 machineId/sessionId/folderId', () => {
    renderWithFolders();
    click(row(IDLE_ROW).querySelector('button[aria-label="会话操作"]'));
    expect(sheetItem('移动到文件夹').textContent).toContain('未归类');
    click(sheetItem('移动到文件夹'));
    click(sheetItem('杂项'));
    click(sheetItem('放在最后'));
    expect(calls).toEqual([['moveSession', 'workbox', 'my-shell', 'f-misc']]);
  });

  test('另一台开发机上的会话同样能挪：带的是它自己的机器，不是当前选中的那台', () => {
    renderWithFolders();
    click(row(GPU_ROW).querySelector('button[aria-label="会话操作"]'));
    expect(sheetItem('移动到文件夹').textContent).toContain('工作 / 子项目');
    click(sheetItem('移动到文件夹'));
    click(sheetItem('杂项'));
    click(sheetItem('放在最后'));
    expect(calls).toEqual([['moveSession', 'gpubox1', 'train', 'f-misc']]);
  });

  test('文件夹内置顶：归了类的会话 ⋯ 里能置顶，置顶的排在文件夹最前并带标记；没归类的没有这一项', () => {
    const order = () => Array.from(host.querySelectorAll('.mobile-session-row')).map(r => r.textContent.includes(GPU_ROW) ? 'train' : r.textContent.includes(RUNNING_ROW) ? 'cc-abc' : 'other');
    renderWithFolders({ onPinInFolder: (...a) => calls.push(['pinInFolder', ...a]) });
    click(row(IDLE_ROW).querySelector('button[aria-label="会话操作"]'));
    expect(sheetButtons().some(b => b.textContent.includes('在文件夹内置顶'))).toBe(false);
    click(row(GPU_ROW).querySelector('button[aria-label="会话操作"]'));
    click(sheetItem('在文件夹内置顶'));
    expect(calls).toEqual([['pinInFolder', 'gpubox1', 'train', true]]);

    calls = [];
    renderWithFolders({
      onPinInFolder: (...a) => calls.push(['pinInFolder', ...a]),
      folderSessions: FOLDER_SESSIONS.map(s => s.sessionId === 'train' ? { ...s, folderPinned: true } : s),
    });
    expect(order().slice(0, 2)).toEqual(['train', 'cc-abc']);
    expect(row(GPU_ROW).querySelector('[data-folder-pinned]')).not.toBeNull();
    expect(row(RUNNING_ROW).querySelector('[data-folder-pinned]')).toBeNull();
    click(row(GPU_ROW).querySelector('button[aria-label="会话操作"]'));
    click(sheetItem('取消文件夹内置顶'));
    expect(calls).toEqual([['pinInFolder', 'gpubox1', 'train', false]]);
  });

  test('从文件夹里拿出来传 null，不是空串（relay 按 null 判「没归类」）', () => {
    renderWithFolders();
    click(row(RUNNING_ROW).querySelector('button[aria-label="会话操作"]'));
    click(sheetItem('移动到文件夹'));
    click(sheetItem('不放进文件夹'));
    expect(calls).toEqual([['moveSession', 'workbox', 'cc-abc', null]]);
  });

  test('置顶组里的会话也能直接挪文件夹，不用先取消置顶', () => {
    renderWithFolders({
      pinnedSessions: [{ machineId: 'gpubox1', sessionId: 'top', cwd: '/home/sam/top', pinnedAt: 5, mtime: new Date().toISOString() }],
    });
    click(row('/home/sam/top').querySelector('button[aria-label="会话操作"]'));
    click(sheetItem('移动到文件夹'));
    click(sheetItem('工作'));
    click(sheetItem('放在最后'));
    expect(calls).toEqual([['moveSession', 'gpubox1', 'top', 'f-work']]);
  });

  test('移动文件夹时排掉自己和自己的子树，否则树会成环；挪到最外层传 null', () => {
    renderWithFolders();
    click(folderMenu('工作'));
    click(sheetItem('移动到…'));
    // 目标里不能出现「工作」自己，也不能出现它的子孙「子项目」
    const labels = sheetButtons().map(b => b.textContent);
    expect(labels.some(t => t.includes('杂项'))).toBe(true);
    expect(labels.some(t => t === '工作')).toBe(false);
    expect(labels.some(t => t === '子项目')).toBe(false);
    click(sheetItem('杂项'));
    click(sheetItem('放在最后'));
    click(folderMenu('子项目'));
    click(sheetItem('移动到…'));
    click(sheetItem('最外层'));
    click(sheetItem('放在最后'));
    expect(calls).toEqual([['moveFolder', 'f-work', 'f-misc', 0], ['moveFolder', 'f-sub', null, 2]]);
  });

  test('＋ 文件夹 → 输入名字 → 建在最外层，不带机器名', () => {
    renderWithFolders();
    click(createFolderButton());
    type(host.querySelector('.hare-sheet-up input'), '新分组');
    click(sheetItem('创建'));
    expect(calls).toEqual([['createFolder', '新分组', null]]);
  });


  test('一台开发机都不在线时也能建文件夹（它不挂在机器下面）', () => {
    renderWithFolders({ machines: [], sessions: [], folderSessions: [] });
    expect(createFolderButton().disabled).toBe(false);
    expect(byText('新建').disabled).toBe(true);
  });

  test('列表照常刷新时面板不受影响', () => {
    renderWithFolders();
    click(folderMenu('工作'));
    renderWithFolders({ folderSessions: [...FOLDER_SESSIONS] });   // 2.5s 一次的 active_sessions 刷新
    expect(sheetItem('在里面新建子文件夹')).toBeTruthy();
  });

  // 中文名要靠输入法：iOS 拼音键盘在组合中按「确认」，会先来一个 Enter 的 keydown。
  // 把它当成提交，建出来的就是「xiangmu」而不是「项目」。
  test('输入法组合中的回车不提交；组合结束后的回车才提交', () => {
    renderWithFolders();
    click(createFolderButton());
    const input = host.querySelector('.hare-sheet-up input');
    type(input, 'xiangmu');
    act(() => { input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true })); });
    // Safari 会先发 compositionend 再发 keydown，此时 isComposing 已是 false，只剩 keyCode 229 能认出来
    act(() => { input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true })); });
    expect(calls).toEqual([]);
    type(input, '项目');
    act(() => { input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', keyCode: 13, bubbles: true })); });
    expect(calls).toEqual([['createFolder', '项目', null]]);
  });

  test('在文件夹里新建子文件夹时带上 parentId', () => {
    renderWithFolders();
    click(folderMenu('工作'));
    click(sheetItem('在里面新建子文件夹'));
    type(host.querySelector('.hare-sheet-up input'), '子分组');
    click(sheetItem('创建'));
    expect(calls).toEqual([['createFolder', '子分组', 'f-work']]);
  });

  test('重命名预填原名，确认后带上新名字', () => {
    renderWithFolders();
    click(folderMenu('杂项'));
    click(sheetItem('重命名'));
    expect(host.querySelector('.hare-sheet-up input').value).toBe('杂项');
    type(host.querySelector('.hare-sheet-up input'), '归档');
    click(sheetItem('确定'));
    expect(calls).toEqual([['renameFolder', 'f-misc', '归档']]);
  });

  test('删除要先确认；用户点取消就什么都不发', () => {
    renderWithFolders();
    click(folderMenu('杂项'));
    click(sheetItem('删除文件夹'));
    expect(confirmDialog().textContent).toContain('杂项');
    click(confirmDialogButton('cancel'));
    expect(calls).toEqual([]);

    click(folderMenu('杂项'));
    click(sheetItem('删除文件夹'));
    click(confirmDialogButton('confirm'));
    expect(calls).toEqual([['deleteFolder', 'f-misc']]);
  });

  test('没有文件夹时显示平铺列表、提示与新建按钮', () => {
    renderWithFolders({ folders: [], folderSessions: [], sessions: SESSIONS });
    expect(host.querySelector('div[aria-label^="文件夹 "]')).toBeNull();
    expect(host.querySelector('.project-empty').textContent).toContain('还没有文件夹');
    expect(host.querySelector('.machine-section').textContent).toContain('未归类');
    expect(hasRow(RUNNING_ROW)).toBe(true);
    expect(hasRow(IDLE_ROW)).toBe(true);
    expect(createFolderButton().title).toBe('新建文件夹');
    expect(createFolderButton().parentElement).toBe(byText('新建').parentElement);
    click(host.querySelector('.project-empty button'));
    type(host.querySelector('.hare-sheet-up input'), '第一个文件夹');
    click(sheetItem('创建'));
    expect(calls).toEqual([['createFolder', '第一个文件夹', null]]);
  });

  test('relay 不支持项目文件夹（没推过树）时：没有「＋ 文件夹」，会话 ⋯ 里也没有「移动到文件夹」', () => {
    render();                                  // 不传 folders
    expect(createFolderButton()).toBeNull();
    click(row(RUNNING_ROW).querySelector('button[aria-label="会话操作"]'));
    expect(buttons().some(b => b.textContent.includes('移动到文件夹'))).toBe(false);
  });
});

describe('文件夹排序菜单与启动', () => {
  test('会话上移 / 下移按完整机器身份提交位置', () => {
    renderWithFolders();
    click(row(GPU_ROW).querySelector('button[aria-label="会话操作"]'));
    click(sheetItem('上移'));
    expect(calls).toEqual([['moveSession', 'gpubox1', 'train', 'f-sub', 0]]);
    calls.length = 0;
    click(row(RUNNING_ROW).querySelector('button[aria-label="会话操作"]'));
    click(sheetItem('下移'));
    expect(calls[0].slice(0, 2)).toEqual(['moveSession', 'workbox']);
    expect(calls[0].slice(-2)).toEqual(['f-sub', 1]);
  });

  test('文件夹上移；移动到目标后可选具体同级之前的位置', () => {
    renderWithFolders();
    click(folderMenu('杂项')); click(sheetItem('上移'));
    expect(calls).toEqual([['moveFolder', 'f-misc', null, 0]]);
    calls.length = 0;
    click(folderMenu('子项目')); click(sheetItem('移动到…')); click(sheetItem('最外层'));
    click(sheetItem('放在 杂项 前面'));
    expect(calls).toEqual([['moveFolder', 'f-sub', null, 1]]);
  });

  test('文件夹启动菜单打开复用表单；选择机器后默认目录跟随它', () => {
    renderWithFolders();
    click(folderMenu('子项目')); click(sheetItem('在这里新建会话'));
    const dialog = document.querySelector('[role="dialog"]');
    const select = dialog.querySelector('select');
    act(() => { select.value = 'gpubox1'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(dialog.querySelector('input').value).toBe(GPU_ROW);
    expect([...dialog.querySelectorAll('button')].some(b => b.textContent === 'codex')).toBe(true);
  });
});

describe('搜索也搜文件夹（手机）', () => {
  let scrolled;
  beforeEach(() => {
    scrolled = [];
    // jsdom 没有 scrollIntoView（宿主 API）：装一个记录调用的实现，替的是宿主，不是被测对象
    window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() { scrolled.push(this); };
  });
  afterEach(() => { delete window.HTMLElement.prototype.scrollIntoView; });
  const search = () => host.querySelector('input[type=search]');
  const hits = () => Array.from(host.querySelectorAll('.folder-search-hit')).map(b => b.textContent);
  const folderRowOrNull = (name) => host.querySelector(`div[aria-label="文件夹 ${name}"]`);

  test('搜文件夹名：命中的文件夹列在最前，里面的会话也列出来；点文件夹结果回到树，展开上级并定位', () => {
    renderWithFolders();
    click(folderRow('工作'));   // 先把上级折起来
    expect(folderRowOrNull('子项目')).toBeNull();
    type(search(), '子项目');
    expect(hits()).toEqual(['工作 / 子项目2']);
    expect(hasRow(GPU_ROW)).toBe(true);
    click(host.querySelector('.folder-search-hit'));
    expect(search().value).toBe('');
    expect(folderRow('子项目').dataset.revealed).toBe('true');
    expect(scrolled).toEqual([folderRow('子项目')]);
    expect(hasRow(GPU_ROW)).toBe(true);
  });
});

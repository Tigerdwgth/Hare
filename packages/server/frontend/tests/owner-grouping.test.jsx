// 管理员「全部会话」视图按归属人分组：桌面侧边栏 + 手机会话列表。
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, afterEach, test, expect } from 'vitest';
import SessionTabs from '../src/SessionTabs.jsx';
import MobileSessionList from '../src/mobile/MobileSessionList.jsx';
import { ThemeContext, DARK } from '../src/theme.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let host, root, calls;

// 文件夹是每个人自己的（管理员也只有自己的那棵树）：这里的 FOLDERS 就是登录的 admin 的树
const SESSIONS = [
  { machineId: 'workbox', sessionId: 'mine', cwd: '/admin-work', owner: 'admin', folderId: null, isRunning: true },
  { machineId: 'workbox', sessionId: 'theirs', cwd: '/proj-work', owner: 'carol', folderId: null, isRunning: false },
  { machineId: 'gpu', sessionId: 'theirs2', cwd: '/proj-gpu', owner: 'carol', folderId: 'fa', isRunning: false },
  { machineId: 'gpu', sessionId: 'theirs3', cwd: '/proj-gpu-3', owner: 'carol', folderId: null, isRunning: false },
  { machineId: 'gpu', sessionId: 'orphan', cwd: '/nobody', owner: null, folderId: null, isRunning: false },
];
const FOLDERS = [{ id: 'fa', name: '管理员项目', parentId: null }];

beforeEach(() => {
  localStorage.clear(); calls = [];
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

function renderDesktop(activeSessions = SESSIONS) {
  act(() => root.render(<ThemeContext.Provider value={DARK}>
    <SessionTabs selfUsername="admin" activeSessions={activeSessions} historySessions={[]} openTerminals={[]}
      active={null} projectFolders={FOLDERS}
      onCreateFolder={(...a) => calls.push(a)} />
  </ThemeContext.Provider>));
}
const ownerToggle = label => [...host.querySelectorAll('button.owner-toggle')].find(b => b.textContent.includes(label));
const ownerContent = label => document.getElementById(ownerToggle(label).getAttribute('aria-controls'));

test('桌面：按人分组，自己在前、无主垫底；各人的组里只有没归进文件夹的会话，没有文件夹', () => {
  renderDesktop();
  const headers = [...host.querySelectorAll('button.owner-toggle')].map(b => b.textContent);
  expect(headers).toHaveLength(3);
  expect(headers[0]).toContain('admin（我）');
  expect(headers[1]).toContain('carol');
  expect(headers[1]).toContain('2 会话');
  expect(headers[2]).toContain('无主');

  const mine = ownerContent('admin（我）');
  expect(mine.querySelectorAll('.sess-item')).toHaveLength(1);
  expect(mine.querySelector('.folder-row')).toBeNull();

  const carol = ownerContent('carol');
  expect(carol.querySelector('.folder-row')).toBeNull();
  // 同一个人跨两台机器聚在一组
  expect([...carol.querySelectorAll('button.machine-toggle')].map(b => b.title)).toEqual(['workbox', 'gpu']);
  // 组标题已经说明归属，行内不再重复归属徽章
  expect(carol.querySelector('.sess-item').textContent).not.toContain('carol');
});

test('桌面：管理员自己的项目文件夹在各人的分组上面；放进去的别人的会话行上带归属，不在那个人的组里重复', () => {
  renderDesktop();
  const toggles = [...host.querySelectorAll('button.project-toggle, button.owner-toggle')];
  expect(toggles[0].className).toBe('project-toggle');
  const project = document.getElementById(toggles[0].getAttribute('aria-controls'));
  expect(project.textContent).toContain('管理员项目');
  const filed = project.querySelector('.sess-item');
  expect(filed.textContent).toContain('/proj-gpu');
  expect(filed.textContent).toContain('carol');
  expect(ownerContent('carol').textContent).not.toContain('/proj-gpu/');
  expect([...ownerContent('carol').querySelectorAll('.sess-cwd')].map(e => e.textContent)).toEqual(['/proj-work', '/proj-gpu-3']);
});

test('桌面：新建文件夹的入口只有项目文件夹那一层的一个，各人的组里没有', () => {
  renderDesktop();
  expect(host.querySelectorAll('.folder-add-btn')).toHaveLength(1);
  expect(ownerContent('admin（我）').querySelector('.folder-add-btn')).toBeNull();
  expect(ownerContent('carol').querySelector('.folder-add-btn')).toBeNull();
});

test('桌面：折叠某人的分组，刷新后保持', () => {
  renderDesktop();
  act(() => ownerToggle('carol').click());
  expect(ownerContent('carol').hidden).toBe(true);
  expect(ownerContent('admin（我）').hidden).toBe(false);
  renderDesktop([...SESSIONS, { machineId: 'gpu', sessionId: 'new', cwd: '/x', owner: 'carol' }]);
  expect(ownerToggle('carol').getAttribute('aria-expanded')).toBe('false');
  expect(ownerToggle('carol').textContent).toContain('3 会话');
});

test('桌面：会话没有归属字段（普通用户）时维持按机器显示', () => {
  renderDesktop(SESSIONS.map(({ owner, ...s }) => s));
  expect(host.querySelector('button.owner-toggle')).toBeNull();
  expect([...host.querySelectorAll('button.machine-toggle')].map(b => b.title)).toEqual(['workbox', 'gpu']);
});

test('手机：项目文件夹在最上面（跨开发机），下面选中机器上没归类的会话按人分段', () => {
  act(() => root.render(<ThemeContext.Provider value={DARK}>
    <MobileSessionList
      selfUsername="admin"
      machines={[{ machineId: 'workbox', defaultWorkDir: '/' }]} selectedMachine="workbox" onSelectMachine={() => {}}
      sessions={SESSIONS.filter(s => s.machineId === 'workbox')}
      folders={FOLDERS} folderSessions={SESSIONS.filter(s => s.folderId === 'fa')}
      openSessionKeys={new Set()} activeSessionKey={null}
      onOpen={() => {}} onCloseTab={() => {}} onStop={() => {}} onCreate={() => {}} onRenameSession={() => {}}
    />
  </ThemeContext.Provider>));
  const text = host.textContent;
  const iFolder = text.indexOf('管理员项目');
  const iMine = text.indexOf('admin（我）');
  const iCarol = text.indexOf('carol', iMine);
  expect(iFolder).toBeGreaterThan(-1);
  expect(text.indexOf('/proj-gpu')).toBeGreaterThan(iFolder);   // 另一台机器上的会话就在文件夹里
  expect(iMine).toBeGreaterThan(text.indexOf('/proj-gpu'));
  expect(iCarol).toBeGreaterThan(iMine);
  expect(text.indexOf('/proj-work')).toBeGreaterThan(iCarol);
});

// 新建项目文件夹先起名再建（docs/session-folders.md）：真渲染 SessionTabs + 真的 useProjectFolders，
// 记下 hook 发给 relay 的每条消息。连点「新建」只出一行命名框，回车才发 create_folder，Esc 不发。
import { act, useEffect, useState } from 'react';
import type { ComponentProps, ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { describe, beforeEach, afterEach, test, expect } from 'vitest';
import SessionTabs from '../src/SessionTabs.jsx';
import { ThemeContext, DARK } from '../src/theme.js';
import useProjectFolders from '../src/useProjectFolders';
import type { FiledSession, ProjectFolder, ProjectFolderRequest } from '../src/useProjectFolders';
import { $, $$, must } from './support/dom';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type SessionTabsProps = ComponentProps<typeof SessionTabs>;
const Tabs = SessionTabs as ComponentType<Partial<SessionTabsProps>>;

const FOLDERS: ProjectFolder[] = [
  { id: 'arm', name: '机械臂', parentId: null },
  { id: 'site', name: '官网', parentId: null },
];
const SESSIONS = [
  { machineId: 'workbox', sessionId: 'eval', cwd: '/work/eval', folderId: 'arm', isRunning: false },
  { machineId: 'workbox', sessionId: 'notes', cwd: '/work/notes', folderId: null, isRunning: false },
];

let host: HTMLDivElement; let root: Root; let sent: ProjectFolderRequest[];

function Harness({ folders }: { folders: ProjectFolder[] }) {
  const [sessions, setSessions] = useState<(FiledSession & { cwd: string; isRunning: boolean })[]>(SESSIONS);
  const pf = useProjectFolders((msg) => { sent.push(msg); return true; }, setSessions, () => {});
  const { handleMessage, startCreateFolder } = pf;
  useEffect(() => { handleMessage({ type: 'project_folders', folders } as { type: string }); }, [handleMessage, folders]);
  return (
    <ThemeContext.Provider value={DARK}>
      {/* 只调 startCreateFolder(null)、会抢焦点的按钮：验证命名框失焦时的处理（Dashboard 那个按钮不抢焦点，见 project-folders-dashboard） */}
      <button type="button" className="toolbar-new-folder" onClick={() => startCreateFolder(null)} />
      <Tabs selfUsername="kai" activeSessions={sessions} projectFolders={pf.folders} openTerminals={[]} active={null}
        onCreateFolder={pf.createFolder} folderDraft={pf.draft}
        onStartCreateFolder={pf.startCreateFolder} onCancelCreateFolder={pf.cancelCreateFolder}
        onRenameFolder={pf.renameFolder} onDeleteFolder={pf.deleteFolder} onMoveFolder={pf.moveFolder}
        onPinFolder={pf.pinFolder} onMoveSession={pf.moveSession} onPinInFolder={pf.pinInFolder} />
    </ThemeContext.Provider>
  );
}

beforeEach(() => {
  localStorage.clear();
  sent = [];
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = (folders = FOLDERS) => act(() => root.render(<Harness folders={folders} />));
const click = (el: Element) => act(() => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); });
const rightClick = (el: Element) => act(() => { el.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })); });
const press = (el: Element, key: string) => act(() => { el.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })); });
// React 的 onBlur 听的是会冒泡的 focusout
const blur = (el: Element) => act(() => { el.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })); });
// 照浏览器的顺序点：mousedown（没被拦就把焦点挪到按钮上，命名框随之失焦）→ click。jsdom 的 click 事件本身不挪焦点。
const realClick = (el: HTMLElement) => act(() => {
  const down = new window.MouseEvent('mousedown', { bubbles: true, cancelable: true });
  el.dispatchEvent(down);
  if (!down.defaultPrevented) el.focus();
  el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
});
const startFromToolbar = () => realClick($(host, '.toolbar-new-folder'));
const drafts = () => $$(host, '.folder-draft');
const draftInput = () => $(must(drafts()[0], '命名行'), 'input', HTMLInputElement);
const folderRow = (name: string) => $(host, `.folder-row[aria-label="文件夹 ${name}"]`);
const menuItem = (text: string) => must($$(document, '.hare-pop > div').find(d => (d.textContent ?? '').includes(text)), `菜单项「${text}」`);

describe('新建文件夹：先起名再建', () => {
  test('点新建只出命名框（默认名已选中、拿到焦点），什么都不发', () => {
    render();
    startFromToolbar();
    expect(drafts()).toHaveLength(1);
    const input = draftInput();
    expect(input.value).toBe('新文件夹');
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, '新文件夹'.length]);
    expect(sent).toEqual([]);
  });

  test('连点几次新建（每次按钮都抢走焦点），还是只有一行命名框，一个都不建', () => {
    render();
    startFromToolbar(); startFromToolbar(); startFromToolbar();
    expect(drafts()).toHaveLength(1);
    expect(sent).toEqual([]);
  });

  test('起名回车 → 发一条 create_folder，命名框消失；卸载时补发的 blur 不再建第二个', () => {
    render();
    startFromToolbar();
    const input = draftInput();
    input.value = '数据合成';
    press(input, 'Enter');
    blur(input);
    expect(sent).toEqual([{ type: 'create_folder', name: '数据合成', parentId: null }]);
    expect(drafts()).toHaveLength(0);
  });

  test('名字清空回车 → 用默认名建', () => {
    render();
    startFromToolbar();
    const input = draftInput();
    input.value = '   ';
    press(input, 'Enter');
    expect(sent).toEqual([{ type: 'create_folder', name: '新文件夹', parentId: null }]);
  });

  test('Esc 取消：不建，之后的 blur 也不建', () => {
    render();
    startFromToolbar();
    const input = draftInput();
    press(input, 'Escape');
    blur(input);
    expect(sent).toEqual([]);
    expect(drafts()).toHaveLength(0);
  });

  test('没起名就点到别处 = 取消，不建', () => {
    render();
    startFromToolbar();
    blur(draftInput());
    expect(sent).toEqual([]);
    expect(drafts()).toHaveLength(0);
  });

  test('起了名再点到别处 = 按这个名字建，只建一个', () => {
    render();
    startFromToolbar();
    const input = draftInput();
    input.value = '周报';
    blur(input);
    expect(sent).toEqual([{ type: 'create_folder', name: '周报', parentId: null }]);
  });

  test('右键「新建子文件夹」：折着的父文件夹也展开，命名框在它里面', () => {
    render();
    click(folderRow('机械臂')); // 折起来
    const armNode = () => must(folderRow('机械臂').parentElement, '机械臂节点');
    expect(armNode().querySelector('.folder-children')).toBeNull();
    rightClick(folderRow('机械臂'));
    click(menuItem('新建子文件夹'));
    expect($$(armNode(), '.folder-draft')).toHaveLength(1);
    const input = draftInput();
    input.value = '训练';
    press(input, 'Enter');
    expect(sent).toEqual([{ type: 'create_folder', name: '训练', parentId: 'arm' }]);
  });

  test('一个文件夹都没有、也没有会话时，点新建照样出命名框', () => {
    act(() => root.render(<Harness folders={[]} />));
    startFromToolbar();
    expect(drafts()).toHaveLength(1);
    expect(host.querySelector('.project-empty')).toBeNull();
  });
});

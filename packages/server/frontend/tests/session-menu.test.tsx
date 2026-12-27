// The session menu on the desktop (right click) and the phone (⋯ sheet) has the same entries and does the same things.
// The desktop starts with them; the phone puts what is used most on its first screen. Both real lists, real events.
import { act } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createListPlace } from '../src/mobile/list-place';
import SessionTabsJs from '../src/SessionTabs.jsx';
import MobileSessionListJs from '../src/mobile/MobileSessionList.jsx';
import { sessionKey } from '../src/session-key.js';
import { ThemeContext, DARK } from '../src/theme.js';
import { ConfirmHost } from './support/confirm-host';
import { $, $$, must } from './support/dom';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// JS components whose optional props the type inference does not see (docs/typescript.md 4.3)
const SessionTabs = SessionTabsJs as unknown as ComponentType<Record<string, unknown>>;
const MobileSessionList = MobileSessionListJs as unknown as ComponentType<Record<string, unknown>>;

const SESSION = { machineId: 'workbox', sessionId: 'api', cwd: '/w/api', folderId: 'work', canShare: true, agent: 'claude', conversationId: 'c-1' };
const FOLDERS = [{ id: 'work', name: 'Work', parentId: null }];
const SHARED = ['置顶', '不上浮到「需要你」', '在文件夹内置顶', '查看消息', '派任务给它…', '接活', '共享会话…', '转交给…', '重命名', '复制对话 ID（c-1）', '复制地址'];

let host: HTMLDivElement;
let root: Root;
let calls: unknown[][];
const call = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]); };
const common = () => ({
  isAdmin: true, selfUsername: 'alice', machines: [{ machineId: 'workbox' }],
  onPinSession: call('pin'), onTitleSource: call('title-source'), onRenameSession: call('rename'), onNeedsYouHidden: call('needs-you'), onPinInFolder: call('pin-in-folder'), onViewMessages: call('messages'),
});
const tasks = () => ({ onAssignTask: call('assign'), onToggleWorker: call('worker') });

beforeEach(() => {
  localStorage.clear();
  calls = [];
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

function mount(node: ReactNode) {
  act(() => root.render(<ThemeContext.Provider value={DARK}><ConfirmHost>{node}</ConfirmHost></ThemeContext.Provider>));
}
const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });

function desktop(session: object = SESSION) {
  mount(<SessionTabs {...common()} activeSessions={[session]} projectFolders={FOLDERS} openTerminals={[]} active={null}
    taskActions={{ ...tasks(), isTaskWorker: () => true }}
    migrationActions={{ migrationFor: () => null, onMigrate: call('migrate') }} />);
  return () => {
    act(() => { $(host, '.sess-item').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    return $$(document, '.hare-pop > [role^=menuitem]');
  };
}

function phone(session: object = SESSION) {
  mount(<MobileSessionList place={createListPlace()} {...common()} sessions={[]} folderSessions={[session]} folders={FOLDERS}
    openSessionKeys={new Set([sessionKey('workbox', 'api')])} onViewDocs={call('docs')} taskActions={{ ...tasks(), isWorker: () => true }} />);
  return () => {
    click($(host, '.mobile-session-row button[aria-label="会话操作"]'));
    return $$(host, '.hare-sheet-up button').filter(b => b.getAttribute('aria-label') !== '关闭');
  };
}

const PHONE = ['重命名', '移动到文件夹', '项目文档', '查看消息', '置顶', '不上浮到「需要你」', '在文件夹内置顶', '派任务给它…', '接活', '共享会话…', '转交给…',
  '复制对话 ID（c-1）', '复制地址', '关闭标签', '停止会话', '取消'];

test('desktop: the shared entries come first', () => {
  const labels = desktop()().map(row => row.textContent ?? '');
  SHARED.forEach((label, i) => expect(labels[i], `entry ${i + 1}`).toContain(label));
});

test('phone: rename, move, documents, messages and pin come first, stop comes last', () => {
  const labels = phone()().map(row => row.textContent ?? '');
  expect(labels).toHaveLength(PHONE.length);
  PHONE.forEach((label, i) => expect(labels[i], `entry ${i + 1}`).toContain(label));
});

test.each([['desktop', desktop], ['phone', phone]] as const)('%s: each shared entry calls its own action', (_name, open) => {
  const menu = open();
  const entry = (label: string) => must(menu().find(row => row.textContent?.startsWith(label)), label);
  click(entry('置顶'));

  const target = ['workbox', 'api'];
  const expected: [string, unknown[]][] = [
    ['置顶', ['pin', ...target, true]], ['不上浮', ['needs-you', ...target, true]], ['在文件夹内置顶', ['pin-in-folder', ...target, true]],
    ['查看消息', ['messages', ...target]], ['派任务给它', ['assign', ...target]], ['接活', ['worker', ...target, false]],
  ];
  for (const [label, wanted] of expected) {
    calls = [];
    click(entry(label));
    expect(calls).toEqual([wanted]);
  }
});

test.each([['desktop', desktop], ['phone', phone]] as const)('%s: one entry takes or drops the name from the session', (_name, open) => {
  const long = '把登录页的报错信息改成用户能看懂的话并补上测试再发布到两台机器上';
  for (const [fields, label, source] of [
    [{ title: 'Fix login', agentTitle: 'Fix login' }, '不用会话里的名字', 'hare'],
    [{ agentTitle: 'Fix login' }, '改用会话里的名字：『Fix login』', 'agent'],
    [{ agentTitle: long }, `改用会话里的名字：『${long.slice(0, 24)}…』`, 'agent'],
  ] as const) {
    const menu = open({ ...SESSION, ...fields });
    const rows = menu();
    calls = [];
    click(must(rows.find(row => row.textContent === label), label));
    expect(calls).toEqual([['title-source', 'workbox', 'api', source]]);
  }
  expect(open()().some(row => row.textContent?.includes('会话里的名字'))).toBe(false);
});

test('desktop: the row shows the title, its tooltip the address; the rename box starts with the title and sends only a change', () => {
  const menu = desktop({ ...SESSION, title: 'Fix login', agentTitle: 'Fix login' });
  const name = $(host, '.sess-name');
  expect([name.textContent, name.title.split('\n').slice(0, 2)]).toEqual(['Fix login', ['Fix login', 'workbox/api']]);
  const rename = (value?: string) => {
    click(must(menu().find(row => row.textContent === '重命名'), 'rename'));
    const input = $(host, '.sess-item input') as HTMLInputElement;
    expect(input.value).toBe('Fix login');
    if (value) input.value = value;
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
  };
  calls = [];
  rename();
  expect(calls).toEqual([]);
  rename('api');
  expect(calls).toEqual([['rename', 'workbox', 'api', 'api']]);
});

test('phone: confirming the rename sheet without a change sends nothing and closes it', () => {
  const menu = phone({ ...SESSION, title: 'Fix login', agentTitle: 'Fix login' });
  expect($(host, '.mobile-session-row .sess-name').textContent).toBe('Fix login');
  click(must(menu().find(row => row.textContent?.startsWith('重命名')), 'rename'));
  expect(($(host, '.hare-sheet-up input') as HTMLInputElement).value).toBe('Fix login');
  calls = [];
  click(must($$(host, '.hare-sheet-up button').find(b => b.textContent === '确定'), 'confirm'));
  expect(calls).toEqual([]);
  expect(host.querySelector('.hare-sheet-up')).toBeNull();
});

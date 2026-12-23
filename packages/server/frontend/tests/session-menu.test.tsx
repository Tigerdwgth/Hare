// The session menu on the desktop (right click) and the phone (⋯ sheet) starts with the same entries in the same
// order and does the same things. Both real lists, real events.
import { act } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test } from 'vitest';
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
const SHARED = ['置顶', '不上浮到「需要你」', '在文件夹内置顶', '查看消息', '派任务给它…', '接活', '共享会话…', '转交给…', '重命名', '复制对话 ID（c-1）'];

let host: HTMLDivElement;
let root: Root;
let calls: unknown[][];
const call = (name: string) => (...args: unknown[]) => { calls.push([name, ...args]); };
const common = () => ({
  isAdmin: true, selfUsername: 'alice', machines: [{ machineId: 'workbox' }],
  onPinSession: call('pin'), onNeedsYouHidden: call('needs-you'), onPinInFolder: call('pin-in-folder'), onViewMessages: call('messages'),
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

function desktop() {
  mount(<SessionTabs {...common()} activeSessions={[SESSION]} projectFolders={FOLDERS} openTerminals={[]} active={null}
    taskActions={{ ...tasks(), isTaskWorker: () => true }}
    migrationActions={{ migrationFor: () => null, onMigrate: call('migrate') }} />);
  return () => {
    act(() => { $(host, '.sess-item').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
    return $$(document, '.hare-pop > [role^=menuitem]');
  };
}

function phone() {
  mount(<MobileSessionList {...common()} sessions={[]} folderSessions={[SESSION]} folders={FOLDERS}
    openSessionKeys={new Set([sessionKey('workbox', 'api')])} taskActions={{ ...tasks(), isWorker: () => true }} />);
  return () => {
    click($(host, '.mobile-session-row button[aria-label="会话操作"]'));
    return $$(host, '.hare-sheet-up button').filter(b => b.getAttribute('aria-label') !== '关闭');
  };
}

test.each([['desktop', desktop], ['phone', phone]] as const)('%s: shared entries first, in one order, each calling its own action', (_name, open) => {
  const menu = open();
  const labels = menu().map(row => row.textContent ?? '');
  SHARED.forEach((label, i) => expect(labels[i], `entry ${i + 1}`).toContain(label));
  click(must(menu()[0], 'first entry'));

  const target = ['workbox', 'api'];
  const expected = [
    ['pin', ...target, true], ['needs-you', ...target, true], ['pin-in-folder', ...target, true],
    ['messages', ...target], ['assign', ...target], ['worker', ...target, false],
  ];
  expected.forEach((wanted, i) => {
    calls = [];
    click(must(menu()[i], `entry ${i + 1}`));
    expect(calls).toEqual([wanted]);
  });
});

// 会话右键菜单里的「复制对话 ID」：开发机的对话绑定台账经 active_sessions 带下来 conversationId，
// 桌面侧栏（开发机分组、置顶组）右键能看到短 ID、点一下复制完整 ID；旧开发机不带字段时没有这一项。
//
// 组件是真组件、事件真派发。jsdom 没有 document.execCommand / window.prompt（宿主 API），
// 这里装上记录调用的实现 —— 替的是宿主，不是被测对象（与 clipboard.test.js 同一做法）。

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import SessionTabs from '../src/SessionTabs.jsx';
import { ThemeContext, DARK } from '../src/theme.js';
import { shortConversationId } from '../src/session-conversation.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const UUID = '6413b165-4754-4028-8af3-23e0cd88ce4d';
const SESSIONS = [
  { machineId: 'workbox', sessionId: 'web', cwd: '/mac/web', isRunning: false, agent: 'claude', conversationId: UUID },
  { machineId: 'workbox', sessionId: 'shell', cwd: '/mac/shell', isRunning: false, agent: 'shell' },
  { machineId: 'gpu', sessionId: 'train', cwd: '/gpu/train', isRunning: true, agent: 'opencode', conversationId: 'ses_3f2a9c0d1e7bXYZabc', pinnedAt: 1000 },
  // 对不上对话 ID 的 codex（恢复后还没发话），改过名：窗口编号是 zmx 自己的会话名，与列表里的名字不同
  { machineId: 'gpu', sessionId: 'eval', cwd: '/gpu/eval', isRunning: false, agent: 'codex', zmxName: 'new-codex-1734501234567' },
  // 既有对话 ID 又有窗口编号：只给对话 ID
  { machineId: 'gpu', sessionId: 'sweep', cwd: '/gpu/sweep', isRunning: false, agent: 'claude', conversationId: UUID, zmxName: 'cc-3f2a9c0d1e7b' },
];

let host;
let root;
let copied;
let prompted;
let copyResult;

beforeEach(() => {
  copied = [];
  prompted = [];
  copyResult = true;
  document.execCommand = (cmd) => {
    copied.push({ cmd, text: document.querySelector('textarea')?.value });
    return copyResult;
  };
  window.prompt = (message, value) => { prompted.push({ message, value }); return null; };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete document.execCommand;
  delete window.prompt;
});

function render() {
  act(() => root.render(
    <ThemeContext.Provider value={DARK}>
      <SessionTabs
        selfUsername="kai" activeSessions={SESSIONS} openTerminals={[]}
        active={null} projectFolders={[]}
        onOpen={() => {}} onStop={() => {}} onPinSession={() => {}} onRenameSession={() => {}}
      />
    </ThemeContext.Provider>
  ));
}

const rowByCwd = (cwd) => [...host.querySelectorAll('.sess-item')].find(r => r.textContent.includes(cwd));
const rightClick = (el) => act(() => {
  el.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
});
const menuItem = (text) => [...document.querySelectorAll('.hare-pop > div')].find(d => d.textContent.includes(text));
const click = (el) => act(() => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });

describe('复制对话 ID', () => {
  test('短 ID：UUID 留前 8 位，其它过长的截到 15 字加省略号', () => {
    expect(shortConversationId(UUID)).toBe('6413b165');
    expect(shortConversationId('ses_3f2a9c0d1e7bXYZabc')).toBe('ses_3f2a9c0d1e7…');
    expect(shortConversationId('line-agent-42')).toBe('line-agent-42');
  });

  test('开发机分组里右键：显示短 ID，点击复制完整 ID', () => {
    render();
    rightClick(rowByCwd('/mac/web'));
    const item = menuItem('复制对话 ID');
    expect(item.textContent).toBe('复制对话 ID（6413b165）');
    expect(item.querySelector('[data-icon="copy"]')).toBeTruthy();
    click(item);
    expect(copied).toEqual([{ cmd: 'copy', text: UUID }]);
    expect(prompted).toEqual([]);
  });

  test('置顶组里右键同样有这一项（opencode 的 ses_ ID）', () => {
    render();
    rightClick(rowByCwd('/gpu/train'));
    click(menuItem('复制对话 ID'));
    expect(copied.map(c => c.text)).toEqual(['ses_3f2a9c0d1e7bXYZabc']);
  });

  test('对话 ID 和窗口编号都没有的会话（旧开发机）菜单里没有这一项', () => {
    render();
    rightClick(rowByCwd('/mac/shell'));
    expect(menuItem('重命名')).toBeTruthy();
    expect(menuItem('复制对话 ID')).toBeUndefined();
  });

  test('对不上对话 ID 的会话给「复制窗口编号」：复制 zmx 会话名（改过名也是建好时那个）', () => {
    render();
    rightClick(rowByCwd('/gpu/eval'));
    expect(menuItem('复制对话 ID')).toBeUndefined();
    const item = menuItem('复制窗口编号');
    expect(item.textContent).toBe('复制窗口编号（new-codex-17345…）');
    click(item);
    expect(copied.map(c => c.text)).toEqual(['new-codex-1734501234567']);
  });

  test('有对话 ID 时只给对话 ID，不再多一项窗口编号', () => {
    render();
    rightClick(rowByCwd('/gpu/sweep'));
    expect(menuItem('复制对话 ID')).toBeTruthy();
    expect(menuItem('复制窗口编号')).toBeUndefined();
  });

  test('窗口编号复制被拒时同样弹出可手动复制的输入框', () => {
    copyResult = false;
    render();
    rightClick(rowByCwd('/gpu/eval'));
    click(menuItem('复制窗口编号'));
    expect(prompted).toEqual([{ message: '浏览器拒绝了复制，请手动复制窗口编号：', value: 'new-codex-1734501234567' }]);
  });

  test('浏览器拒绝复制时弹出可手动复制的输入框，不能点了没反应', () => {
    copyResult = false;
    render();
    rightClick(rowByCwd('/mac/web'));
    click(menuItem('复制对话 ID'));
    expect(prompted).toEqual([{ message: '浏览器拒绝了复制，请手动复制对话 ID：', value: UUID }]);
  });
});

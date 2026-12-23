// 手机版会话间消息（docs/session-messaging.md 6.2）的端到端接线：useRelay → MobileShell 列表工具栏 ✉ /
// 会话行徽标 / ⋯「消息」→ 懒加载的消息整页（线程列表 → 只读线程页）与底部面板。
// useRelay / MobileShell / MobileSessionList / MobileMessages 全是真组件；替身只有宿主 API
// （WebSocket 构造器等，见 tests/support/dashboard-harness.js）。

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import MobileShell from '../src/mobile/MobileShell.jsx';
import { ThemeContext, DARK } from '../src/theme.js';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';
import { MOBILE_OPEN_KEY } from '../src/machine-prefs.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let host;
let root;
let restoreHost;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  localStorage.clear();
  restoreHost = installDashboardHost();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreHost();
});

const ws = () => FakeWebSocket.instances.at(-1);
const sent = (type) => ws().sent.filter(m => m.type === type);
const byLabelPrefix = (p) => Array.from(host.querySelectorAll('button[aria-label]')).find(b => b.getAttribute('aria-label').startsWith(p));
const byText = (t) => Array.from(host.querySelectorAll('button')).find(b => b.textContent.startsWith(t));
const rowByCwd = (cwd) => Array.from(host.querySelectorAll('div')).find(d => d.style.borderLeft && d.textContent.includes(cwd));
const page = () => host.querySelector('[role="dialog"][aria-label="会话间消息"]');
const threadPage = () => host.querySelector('[role="dialog"][aria-label="消息线程"]');

const click = async (el) => {
  await act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
};
async function waitFor(pred, what) {
  for (let i = 0; i < 50 && !pred(); i++) await act(async () => { await sleep(10); });
  if (!pred()) throw new Error(`等不到：${what}`);
}

async function boot() {
  await act(async () => {
    root.render(
      <ThemeContext.Provider value={DARK}>
        <MobileShell token="tok" onAuthFailed={async () => null} isDark onToggleTheme={() => {}} />
      </ThemeContext.Provider>
    );
  });
  await act(async () => { ws().open(); });
  await act(async () => {
    ws().emit({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/work' }] });
    ws().emit({
      type: 'active_sessions', machineId: 'workbox', sessions: [
        { sessionId: 'cc-one', cwd: '/work/alpha', tool: 'claude', mtime: new Date().toISOString() },
        { sessionId: 'cc-two', cwd: '/work/beta', tool: 'claude', mtime: new Date().toISOString() },
      ],
    });
  });
}

const ref = (sessionId) => ({ machineId: 'workbox', sessionId });
function message(over = {}) {
  return {
    id: 'm1', threadId: 't1', from: ref('cc-one'), to: ref('cc-two'), principal: 'alice',
    text: '帮我看下 beta 的单测为什么挂了', replyTo: null, hop: 0, createdAt: 1_700_000_000_000,
    status: 'delivered', statusAt: 1_700_000_000_000, via: 'zmx', reason: null,
    auto: false, expectReply: true, replyId: null, seen: false, ...over,
  };
}
const reply = message({
  id: 'm2', from: ref('cc-two'), to: ref('cc-one'), text: '少了一个 fixture，已补上', replyTo: 'm1',
  expectReply: false, via: 'inbox', auto: true, createdAt: 1_700_000_060_000,
});
const list = (messages) => ({ type: 'session_messages', machineId: null, sessionId: null, messages, hasMore: false, unread: [] });

test('旧 relay：没收到 session_messages 时列表工具栏没有 ✉、会话 ⋯ 里没有「消息」', async () => {
  await boot();
  expect(sent('list_session_messages')).toEqual([{ type: 'list_session_messages', limit: 500 }]);
  expect(byLabelPrefix('消息')).toBeUndefined();
  await click(rowByCwd('/work/beta').querySelector('button[aria-label="会话操作"]'));
  expect(byText('重命名')).toBeTruthy();
  expect(byText('消息')).toBeUndefined();
});

describe('新 relay', () => {
  test('会话行未读徽标 + 列表工具栏总数；✉ 进线程列表 → 点进线程页（气泡、自动回复标记）→ 发已读 → 返回', async () => {
    await boot();
    // 有了回复，relay 把原消息置为 replied 并带上 replyId（agent-messaging.js _createReply）
    await act(async () => { ws().emit(list([message({ status: 'replied', replyId: 'm2' }), reply])); });

    expect(rowByCwd('/work/beta').querySelector('.sess-msg-badge').textContent).toContain('1');
    expect(rowByCwd('/work/alpha').querySelector('[aria-label="1 条未读消息"]')).toBeTruthy();
    expect(byLabelPrefix('消息').getAttribute('aria-label')).toBe('消息，2 条未读');

    await click(byLabelPrefix('消息'));
    await waitFor(() => page(), '消息整页');
    const rows = page().querySelectorAll('[data-thread-id]');
    expect(rows).toHaveLength(1);
    expect(rows[0].textContent).toContain('workbox/alpha');
    expect(rows[0].textContent).toContain('workbox/beta');
    expect(rows[0].textContent).toContain('已回复');
    expect(sent('mark_messages_seen')).toHaveLength(0);
    expect(rows[0].tagName).toBe('BUTTON');

    await click(rows[0]);
    expect(threadPage()).toBeTruthy();
    const bubbles = threadPage().querySelectorAll('[data-message-id]');
    expect(Array.from(bubbles).map(b => b.dataset.messageId)).toEqual(['m1', 'm2']);
    expect(bubbles[1].textContent).toContain('自动');
    expect(bubbles[1].textContent).toContain('少了一个 fixture');
    // 只读：线程页里没有输入框
    expect(threadPage().querySelector('textarea, input')).toBeNull();
    expect(sent('mark_messages_seen')).toEqual([
      { type: 'mark_messages_seen', machineId: 'workbox', sessionId: 'cc-two', messageIds: ['m1'] },
      { type: 'mark_messages_seen', machineId: 'workbox', sessionId: 'cc-one', messageIds: ['m2'] },
    ]);

    await click(host.querySelector('button[aria-label="返回消息列表"]'));
    expect(threadPage()).toBeNull();
    expect(page()).toBeTruthy();
    await click(host.querySelector('button[aria-label="关闭消息"]'));
    expect(page()).toBeNull();
  });

  test('会话 ⋯ →「消息」：底部面板只列这个会话的线程、直接展开并发已读；排队原因是人话', async () => {
    await boot();
    const queued = message({ id: 'm3', threadId: 't3', from: ref('cc-x'), to: ref('cc-two'), text: '排着的', status: 'queued', reason: 'human_typing', via: null, createdAt: 1_700_000_200_000 });
    const unrelated = message({ id: 'm4', threadId: 't4', from: ref('cc-x'), to: ref('cc-one'), text: '与 beta 无关' });
    await act(async () => { ws().emit(list([message(), queued, unrelated])); });

    await click(rowByCwd('/work/beta').querySelector('button[aria-label="会话操作"]'));
    const entry = byText('查看消息');
    expect(entry.textContent).toContain('2 条未读');
    await click(entry);
    await waitFor(() => host.querySelector('[data-thread-id]'), '会话消息面板');
    const threads = Array.from(host.querySelectorAll('[data-thread-id]')).map(t => t.dataset.threadId);
    expect(threads).toEqual(['t3', 't1']);
    expect(host.querySelector('[data-message-id="m3"] [data-message-status]').textContent).toBe('有人正在对方终端里打字，排队中');
    expect(sent('mark_messages_seen')).toEqual([
      { type: 'mark_messages_seen', machineId: 'workbox', sessionId: 'cc-two', messageIds: ['m3'] },
      { type: 'mark_messages_seen', machineId: 'workbox', sessionId: 'cc-two', messageIds: ['m1'] },
    ]);

    // 点气泡上的会话名 = 打开那个会话的终端
    await click(host.querySelector('[data-message-id="m1"] .msg-session-link'));
    expect(host.querySelector('[data-thread-id]')).toBeNull();
    expect(JSON.parse(localStorage.getItem(MOBILE_OPEN_KEY)))
      .toEqual([expect.objectContaining({ machineId: 'workbox', sessionId: 'cc-one' })]);
  });

  test('线程被 relay 删掉（removed）时线程页退回列表，不留空页', async () => {
    await boot();
    await act(async () => { ws().emit(list([message()])); });
    await click(byLabelPrefix('消息'));
    await waitFor(() => page(), '消息整页');
    await click(page().querySelector('[data-thread-id]'));
    expect(threadPage()).toBeTruthy();
    await act(async () => { ws().emit({ type: 'session_message', message: message(), removed: true }); });
    expect(threadPage()).toBeNull();
    expect(page().textContent).toContain('还没有会话间消息');
  });
});

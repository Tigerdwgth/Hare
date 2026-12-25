// 桌面版会话间消息（docs/session-messaging.md 6.1）的端到端接线：relay 推来的列表 / 单条推送 →
// 会话行徽标、侧栏「消息」入口 → 抽屉（懒加载）里的线程、状态人话、筛选、已读回执、点会话名开终端。
// App → Dashboard → SessionTabs / MessagesPanel 全是真组件，事件真派发；替身只有宿主 API
// （WebSocket 构造器等，见 tests/support/dashboard-harness.js）。消息对象的形状照 relay 的
// wire() + projectOne()（packages/server/agent-messaging.js）。

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App.jsx';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';
import { openSettings, settingOption, settingValue } from './support/settings';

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
  localStorage.setItem('token', 'tok-alice');
  restoreHost = installDashboardHost();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreHost();
});

const ws = () => FakeWebSocket.instances.at(-1);
const sent = (type) => ws().sent.filter(m => m.type === type);
const buttons = () => Array.from(host.querySelectorAll('button'));
const entry = () => buttons().find(b => b.title.startsWith('会话间消息'));
const item = (name) => Array.from(host.querySelectorAll('.sess-item')).find(d => d.textContent.includes(name));
const drawer = () => host.querySelector('[role="dialog"][aria-label="会话间消息"]');
const threadRows = () => Array.from(drawer()?.querySelectorAll('[data-thread-id]') || []);

const click = async (el) => {
  await act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
};
const contextMenu = async (el) => {
  await act(async () => { el.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 })); });
};
const menuItem = (label) => Array.from(document.querySelectorAll('.hare-pop > div')).find(d => d.textContent === label);

/** 抽屉是懒加载块：等它真的挂上。 */
async function waitFor(pred, what) {
  for (let i = 0; i < 50 && !pred(); i++) await act(async () => { await sleep(10); });
  if (!pred()) throw new Error(`等不到：${what}`);
}

async function boot() {
  await act(async () => { root.render(<App />); });
  await act(async () => { ws().open(); });
  await act(async () => {
    ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }] });
    ws().emit({
      type: 'active_sessions', machineId: 'mA', sessions: [
        { sessionId: 'api', cwd: '/w/api', tool: 'claude' },
        { sessionId: 'train', cwd: '/w/train', tool: 'claude' },
      ],
    });
  });
}

const ref = (sessionId) => ({ machineId: 'mA', sessionId });
function message(over = {}) {
  return {
    id: 'm1', threadId: 't1', from: ref('api'), to: ref('train'), principal: 'alice',
    text: '训练跑完了吗？跑完把 loss 曲线发我', replyTo: null, hop: 0, createdAt: 1_700_000_000_000,
    status: 'queued', statusAt: 1_700_000_000_000, via: null, reason: 'target_running',
    auto: false, expectReply: true, replyId: null, seen: false, ...over,
  };
}
const list = (messages, unread = []) => ({ type: 'session_messages', machineId: null, sessionId: null, messages, hasMore: false, unread });

describe('旧 relay（不认 list_session_messages）', () => {
  test('连上就请求列表；一直没收到 session_messages 时没有入口、没有徽标、右键菜单没有「查看消息」', async () => {
    await boot();
    expect(sent('list_session_messages')).toHaveLength(1);
    expect(sent('list_session_messages')[0]).toEqual({ type: 'list_session_messages', limit: 500 });
    expect(entry()).toBeUndefined();
    expect(host.querySelector('.sess-msg-badge')).toBeNull();
    await contextMenu(item('train'));
    expect(menuItem('置顶')).toBeTruthy();
    expect(menuItem('查看消息')).toBeUndefined();
  });
});

describe('新 relay', () => {
  test('徽标与入口：未读数、⏸ 排队原因的人话；抽屉里线程、状态、展开后发已读、已读后徽标消失', async () => {
    await boot();
    await act(async () => { ws().emit(list([message()], [{ machineId: 'mA', sessionId: 'train', count: 1 }])); });

    // 会话行：接收方 train 上有未读 1 + 灰色 ⏸（悬停是人话），发送方 api 上什么都没有（还没送达，没有等回复）
    const badge = item('train').querySelector('.sess-msg-badge');
    expect(badge.textContent).toContain('1');
    expect(badge.querySelector('[aria-label="有排队中的消息"]').title).toBe('1 条消息排队中：对方在忙，排队中');
    expect(item('api').querySelector('.sess-msg-badge')).toBeNull();
    expect(entry().textContent).toBe('1');

    await click(entry());
    await waitFor(() => drawer(), '消息抽屉');
    expect(threadRows()).toHaveLength(1);
    const row = threadRows()[0];
    expect(row.textContent).toContain('mA/api');
    expect(row.textContent).toContain('mA/train');
    expect(row.textContent).toContain('训练跑完了吗');
    expect(row.querySelector('[data-thread-state]').textContent).toBe('排队中');
    // 只列出来、没展开，不算看过
    expect(sent('mark_messages_seen')).toHaveLength(0);

    const link = row.querySelector('.msg-session-link');
    const key = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true, bubbles: true });
    await act(async () => link.dispatchEvent(key));
    expect(key.defaultPrevented).toBe(false);
    expect(row.querySelector('[data-message-id]')).toBeNull();
    await click(row.querySelector('[role="button"]'));
    expect(row.querySelector('[data-message-status]').textContent).toBe('对方在忙，排队中');
    expect(sent('mark_messages_seen')).toEqual([
      { type: 'mark_messages_seen', machineId: 'mA', sessionId: 'train', messageIds: ['m1'] },
    ]);

    // relay 记下已读后给这个用户的所有页面重推一份列表
    await act(async () => { ws().emit(list([message({ seen: true })])); });
    expect(item('train').querySelector('.sess-msg-badge').textContent).not.toMatch(/\d/);
    expect(entry().textContent).toBe('');
    expect(sent('mark_messages_seen')).toHaveLength(1);
  });

  test('状态推送：送达后两端亮 ⇄；投递失败只在抽屉里标红（不弹提示）；筛选；removed 后线程消失', async () => {
    await boot();
    await act(async () => { ws().emit(list([message({ seen: true })])); });
    await act(async () => { ws().emit({ type: 'session_message', message: message({ seen: true, status: 'delivered', reason: null }) }); });
    expect(item('api').querySelector('[aria-label="等回复"]')).toBeTruthy();
    expect(item('train').querySelector('[aria-label="等回复"]')).toBeTruthy();

    const failed = message({ id: 'm2', threadId: 't2', from: ref('train'), to: { machineId: 'mB', sessionId: 'gone' }, text: '结果在 /tmp/x', status: 'undeliverable', reason: 'session_gone', seen: false, createdAt: 1_700_000_100_000 });
    await act(async () => { ws().emit({ type: 'session_message', message: failed }); });
    // 发给别人会话（不在自己列表里）的消息不算自己的未读
    expect(entry().textContent).toBe('');
    expect(host.textContent).not.toContain('对方会话已经不在了');   // 没有弹提示

    await click(entry());
    await waitFor(() => drawer(), '消息抽屉');
    expect(threadRows().map(r => r.dataset.threadId)).toEqual(['t2', 't1']);
    const failRow = threadRows()[0];
    expect(failRow.querySelector('[data-thread-state]').textContent).toBe('投递失败');
    await click(failRow.querySelector('[role="button"]'));
    expect(failRow.querySelector('[data-message-status]').textContent).toBe('对方会话已经不在了');

    const kind = (label) => Array.from(drawer().querySelectorAll('button')).find(b => b.textContent === label);
    await click(kind('失败的'));
    expect(threadRows().map(r => r.dataset.threadId)).toEqual(['t2']);
    await click(kind('等回复的'));
    expect(threadRows().map(r => r.dataset.threadId)).toEqual(['t1']);
    await click(kind('全部'));

    await act(async () => { ws().emit({ type: 'session_message', message: failed, removed: true }); });
    expect(threadRows().map(r => r.dataset.threadId)).toEqual(['t1']);
  });

  test('右键「查看消息」：抽屉筛到这个会话且线程直接展开；抽屉浮在终端区上（绝对定位，不挤压终端）', async () => {
    await boot();
    const other = message({ id: 'm9', threadId: 't9', from: ref('x'), to: ref('y'), text: '别的会话之间' });
    await act(async () => { ws().emit(list([message(), other])); });
    await contextMenu(item('train'));
    await click(menuItem('查看消息'));
    await waitFor(() => drawer(), '消息抽屉');
    expect(drawer().textContent).toContain('只看 mA/train');
    expect(threadRows().map(r => r.dataset.threadId)).toEqual(['t1']);
    expect(threadRows()[0].querySelector('[data-message-id="m1"]')).toBeTruthy();
    expect(sent('mark_messages_seen')).toHaveLength(1);
    expect(drawer().parentElement.style.position).toBe('absolute');

    // 去掉会话筛选：两个线程都在，回到折叠
    await click(drawer().querySelector('button[aria-label="不再只看这个会话"]'));
    expect(threadRows()).toHaveLength(2);
    expect(threadRows()[0].querySelector('[data-message-id]')).toBeNull();
  });

  test('点气泡上的会话名打开那个会话的终端，抽屉收起', async () => {
    await boot();
    await act(async () => { ws().emit(list([message()])); });
    await contextMenu(item('train'));
    await click(menuItem('查看消息'));
    await waitFor(() => drawer(), '消息抽屉');
    const link = drawer().querySelector('[data-message-id="m1"] .msg-session-link');
    expect(link.textContent).toBe('mA/api');
    await click(link);
    expect(drawer()).toBeNull();
    expect(JSON.parse(localStorage.getItem('openTerminals'))).toEqual([
      expect.objectContaining({ machineId: 'mA', sessionId: 'api', cwd: '/w/api' }),
    ]);
  });

  test('消息请求被拒（pty_error action=mark_messages_seen）不当成「无权会话」去关终端标签', async () => {
    await boot();
    await act(async () => { ws().emit(list([])); });
    await click(item('train'));
    expect(JSON.parse(localStorage.getItem('openTerminals'))).toHaveLength(1);
    await act(async () => {
      ws().emit({ type: 'pty_error', action: 'mark_messages_seen', machineId: 'mA', sessionId: 'train', error: '无权访问该会话' });
    });
    expect(JSON.parse(localStorage.getItem('openTerminals'))).toHaveLength(1);
  });

  test('管理员切「隐藏他人会话」后按新范围重拉消息列表（relay 切范围时只重推会话列表）', async () => {
    await boot();
    await act(async () => { ws().emit({ type: 'whoami', role: 'admin', username: 'admin' }); });
    await act(async () => { ws().emit(list([])); });
    const settings = await openSettings(host, '管理');
    await click(settingOption(settings, 'sessions-shown', settingValue(settings, 'sessions-shown') === 'true' ? 'false' : 'true'));
    const types = ws().sent.map(m => m.type);
    const scopeAt = types.lastIndexOf('set_visibility_scope');
    expect(scopeAt).toBeGreaterThan(-1);
    expect(types.slice(scopeAt + 1)).toContain('list_session_messages');
  });

  test('重连后重新拉一份全量列表', async () => {
    await boot();
    await act(async () => { ws().emit(list([message()])); });
    const first = ws();
    expect(host.textContent).not.toContain('连接中断，正在重连…');
    FakeWebSocket.startConnecting = true;
    await act(async () => { first.close(); });
    await act(async () => { await sleep(2100); });
    expect(host.textContent).toContain('连接中断，正在重连…');
    expect(ws()).not.toBe(first);
    await act(async () => { ws().open(); });
    expect(host.textContent).not.toContain('连接中断，正在重连…');
    expect(sent('list_session_messages')).toHaveLength(1);
  });
});

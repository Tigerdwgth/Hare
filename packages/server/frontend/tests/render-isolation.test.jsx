// 整页渲染隔离：relay 推来的高频消息（负载上报、会话快照、重复的会话清单）不能把开着的终端、
// 每一行的展示徽标拖着一起重渲染。会话一多（几百个）、终端一多，这就是打字和滚动卡顿的来源。
//
// App 及以下全是真组件，替身只有宿主 API（support/dashboard-harness.js）。
// vi.mock 只给三个真组件套一层计数（照原样调用真实现），用来数它们被渲染了几次。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, Profiler } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App.jsx';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';

const counts = vi.hoisted(() => ({ toolbar: 0, badge: 0, list: 0 }));
// NeedsYou 不带 memo、由会话列表直接渲染：它的次数就是整个列表渲染了几次
vi.mock('../src/SessionListParts.tsx', async (load) => {
  const real = await load();
  return { ...real, NeedsYou: (props) => { counts.list++; return real.NeedsYou(props); } };
});
vi.mock('../src/TerminalToolbar.tsx', async (load) => {
  const real = await load();
  return { ...real, default: (props) => { counts.toolbar++; return real.default(props); } };
});
vi.mock('../src/docs/ShowIndicators.tsx', async (load) => {
  const real = await load();
  return { ...real, ShowBadge: (props) => { counts.badge++; return real.ShowBadge(props); } };
});

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SESSION_COUNT = 200;
const sessions = Array.from({ length: SESSION_COUNT }, (_, i) => ({ sessionId: `s${i}`, cwd: `/p/${i}/`, tool: 'bash', mtime: 1000 + i }));

let host, root, restoreHost, commits;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem('token', 'tok-alice');
  restoreHost = installDashboardHost();
  commits = 0;
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreHost();
});

const ws = () => FakeWebSocket.instances.at(-1);
const emit = (msg) => act(async () => { ws().emit(msg); });
const row = (cwd) => Array.from(host.querySelectorAll('.sess-item')).find(d => d.textContent.includes(cwd));
const resetCounts = () => { counts.toolbar = 0; counts.badge = 0; counts.list = 0; commits = 0; };

async function bootWithTerminals() {
  await act(async () => {
    root.render(<Profiler id="app" onRender={() => { commits++; }}><App /></Profiler>);
  });
  await act(async () => { ws().open(); });
  await emit({ type: 'whoami', role: 'user', username: 'alice', features: ['show/1'] });
  await emit({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/p' }] });
  await emit({ type: 'active_sessions', machineId: 'workbox', sessions });
  expect(host.querySelectorAll('.sess-item')).toHaveLength(SESSION_COUNT);
  for (const cwd of ['/p/0/', '/p/1/']) {
    await act(async () => { row(cwd).dispatchEvent(new MouseEvent('click', { bubbles: true })); });
    await act(async () => { await vi.dynamicImportSettled(); });
  }
  expect(host.querySelectorAll('.xterm')).toHaveLength(2);
  expect(counts.toolbar).toBeGreaterThan(0);
  expect(counts.badge).toBeGreaterThanOrEqual(SESSION_COUNT);
}

describe('高频消息不连带终端与会话行重渲染', () => {
  const stats = (k) => ({ type: 'machine_stats', machineId: 'workbox',
    stats: { at: k, cpu: { util: k / 100, cores: 8 }, mem: { totalMB: 1000, availMB: 1000 - k }, gpus: [] }, load: { running: 1, idle: 0, waiting: 0 } });

  test('20 条负载上报：没开着看负载的面板时整页一次都不渲染', async () => {
    await bootWithTerminals();
    resetCounts();
    for (let k = 0; k < 20; k++) await emit(stats(k));
    expect(commits).toBe(0);
  });

  test('设置的负载页开着：数字跟着变；内容相同、只有采样时刻不同的上报不渲染', async () => {
    await bootWithTerminals();
    await emit(stats(10));
    await act(async () => { host.querySelector('button[aria-label="设置"]').click(); });
    await act(async () => { await vi.dynamicImportSettled(); });
    await act(async () => { [...host.querySelectorAll('[role="tab"]')].find(b => b.textContent === '开发机负载').click(); });
    const cpu = () => host.querySelector('.machine-load-row [data-load="CPU"]').textContent;
    expect(cpu()).toContain('10%');
    await emit(stats(42));
    expect(cpu()).toContain('42%');
    resetCounts();
    await emit({ ...stats(42), stats: { ...stats(42).stats, at: 999 } });
    expect(commits).toBe(0);
  });

  test('20 条只改了一个无关会话的快照：终端不渲染，徽标只跟着那一行渲染（不随会话数增长）', async () => {
    await bootWithTerminals();
    resetCounts();
    for (let k = 0; k < 20; k++) {
      await emit({ type: 'active_sessions', machineId: 'workbox',
        sessions: sessions.map((s, i) => (i === SESSION_COUNT - 1 ? { ...s, mtime: 9000 + k } : s)) });
    }
    expect(counts.toolbar).toBe(0);
    expect(counts.badge).toBeLessThanOrEqual(20);
  });

  test('某个会话有新展示：只有它那一行的徽标重渲染，徽标照样出现', async () => {
    await bootWithTerminals();
    resetCounts();
    await emit({ type: 'show_state', machineId: 'workbox', sessionId: 's7', presentationId: 'p1', presentationTarget: '/p/7/plan.md', seen: false,
      entries: [{ target: '/p/7/plan.md', title: '计划', kind: 'md', at: 2, pinned: false }] });
    expect(counts.toolbar).toBe(0);
    expect(counts.badge).toBeLessThanOrEqual(2);
    expect(row('/p/7/').querySelector('[data-show-badge]')?.getAttribute('aria-label')).toContain('计划');
    expect(host.querySelectorAll('[data-show-badge]')).toHaveLength(1);
  });

  test('时间走过一分钟：只有时间变了的那些行更新文字，列表其余部分不渲染；页面在后台时不更新，回来补上', async () => {
    await bootWithTerminals();
    vi.useFakeTimers({ now: Date.now(), toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
    try {
      const now = Date.now();
      const aged = sessions.map((s, i) => ({ ...s, mtime: i === 3 ? now - 50_000 : i === 4 ? now - 40_000 : now - 30 * 86_400_000 - i }));
      await emit({ type: 'active_sessions', machineId: 'workbox', sessions: aged });
      const age = (cwd) => row(cwd).querySelector('.sess-time').textContent;
      expect([age('/p/3/'), age('/p/4/')]).toEqual(['刚刚', '刚刚']);
      resetCounts();
      await act(async () => { vi.advanceTimersByTime(12_000); });
      expect([age('/p/3/'), age('/p/4/')]).toEqual(['1 分钟', '刚刚']);
      await act(async () => { vi.advanceTimersByTime(10_000); });
      expect([age('/p/3/'), age('/p/4/')]).toEqual(['1 分钟', '1 分钟']);
      expect(counts.list).toBe(0);

      hidden = true;
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); vi.advanceTimersByTime(120_000); });
      expect(age('/p/3/')).toBe('1 分钟');
      hidden = false;
      await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(age('/p/3/')).toBe('3 分钟');
    } finally {
      delete document.hidden;
      vi.useRealTimers();
    }
  });

  test('20 条内容相同的 session_list：一次提交都没有', async () => {
    await bootWithTerminals();
    const list = { type: 'session_list', sessions: sessions.map(s => ({ sessionId: s.sessionId, machineId: 'workbox' })) };
    await emit(list);
    resetCounts();
    for (let k = 0; k < 20; k++) await emit(list);
    expect(commits).toBe(0);
  });
});

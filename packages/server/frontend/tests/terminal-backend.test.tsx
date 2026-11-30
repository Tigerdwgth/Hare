// 会话的终端后端（tmux / zmx）在界面上的体现：zmx 会话行上有个小标记、分屏工具条整条禁用并说明原因；
// tmux 会话（以及不带 backend 字段的旧开发机发来的会话）与从前一模一样。
// App → Dashboard → SessionTabs 全是真组件，事件真派发；替身只有宿主 API（见 support/dashboard-harness.js）。
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import App from '../src/App.jsx';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';
import { backendBadge, sessionBackend, splitToolbarState, supportsSplit } from '../src/terminal-backend.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** 浏览器发给服务器的一条消息（只列断言用到的字段）。 */
interface SentMessage {
  type: string;
  machineId?: string;
  sessionId?: string;
}

interface HarnessSocket {
  sent: SentMessage[];
  open(): void;
  emit(msg: object): void;
}

let host: HTMLDivElement;
let root: Root;
let restoreHost: () => void;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  localStorage.clear();
  localStorage.setItem('token', 'tok');
  restoreHost = installDashboardHost();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreHost();
});

const ws = (): HarnessSocket => (FakeWebSocket as unknown as { instances: HarnessSocket[] }).instances.at(-1) as HarnessSocket;

async function boot(): Promise<void> {
  await act(async () => { root.render(<App />); });
  await act(async () => { ws().open(); });
  // 同一台机器上两种会话并存：tmux 会话不带 backend（开发机只给非 tmux 的会话带这个字段），zmx 会话带 'zmx'
  await act(async () => {
    ws().emit({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/w' }] });
    ws().emit({
      type: 'active_sessions', machineId: 'workbox', sessions: [
        { sessionId: 'main', cwd: '/home/kai/tmux-proj', tool: 'bash' },
        { sessionId: 'zx1', cwd: '/home/kai/zmx-proj', tool: 'claude', backend: 'zmx' },
      ],
    });
  });
}

const click = async (el: Element): Promise<void> => {
  await act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
};

function row(cwd: string): HTMLElement {
  const el = Array.from(host.querySelectorAll<HTMLElement>('.sess-item')).find((d) => d.textContent?.includes(cwd));
  if (!el) throw new Error(`找不到 cwd 为「${cwd}」的会话行`);
  return el;
}

/** 分屏工具条的 9 个按钮：新建 4 个、切换 4 个、删除 1 个（按 title 认）。 */
function splitButtons(): HTMLButtonElement[] {
  const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>('button.topbar-btn'));
  return buttons.filter((b) => /分屏|先打开并激活一个终端/.test(b.title));
}

describe('terminal-backend 纯函数', () => {
  test('只认得 zmx，其余（含缺省、旧开发机）都按 tmux', () => {
    expect(sessionBackend({ backend: 'zmx' })).toBe('zmx');
    expect(sessionBackend({})).toBe('tmux');
    expect(sessionBackend(null)).toBe('tmux');
    expect(sessionBackend({ backend: 'screen' })).toBe('tmux');
    expect(supportsSplit('tmux')).toBe(true);
    expect(supportsSplit('zmx')).toBe(false);
    expect(backendBadge({})).toBeNull();
    expect(backendBadge({ backend: 'zmx' })?.label).toBe('zmx');
  });

  test('分屏工具条：没终端 / 没连上的提示与从前一致；zmx 会话禁用并说明原因', () => {
    expect(splitToolbarState({ hasTerminal: false, wsReady: true, backend: 'tmux' })).toEqual({ enabled: false, reason: '先打开并激活一个终端' });
    expect(splitToolbarState({ hasTerminal: true, wsReady: false, backend: 'tmux' })).toEqual({ enabled: false, reason: '先打开并激活一个终端' });
    expect(splitToolbarState({ hasTerminal: true, wsReady: true, backend: 'tmux' })).toEqual({ enabled: true, reason: null });
    const zmx = splitToolbarState({ hasTerminal: true, wsReady: true, backend: 'zmx' });
    expect(zmx.enabled).toBe(false);
    expect(zmx.reason).toMatch(/zmx 会话不支持分屏/);
  });
});

describe('Dashboard 里的 zmx 会话', () => {
  test('会话行：zmx 会话在 cwd 那一行有标记，tmux 会话没有', async () => {
    await boot();
    const zmxBadge = row('/home/kai/zmx-proj').querySelector<HTMLElement>('.sess-backend');
    expect(zmxBadge?.textContent).toBe('zmx');
    expect(zmxBadge?.title).toMatch(/zmx/);
    expect(row('/home/kai/tmux-proj').querySelector('.sess-backend')).toBeNull();
  });

  test('激活 zmx 会话：分屏工具条整条禁用并说明原因，点了也不发分屏请求；切回 tmux 会话恢复可用', async () => {
    await boot();
    await click(row('/home/kai/zmx-proj'));
    let buttons = splitButtons();
    expect(buttons).toHaveLength(9);
    for (const b of buttons) {
      expect(b.disabled).toBe(true);
      expect(b.title).toMatch(/zmx 会话不支持分屏/);
    }
    for (const b of buttons) await click(b);
    const splitOps = ws().sent.filter((m) => ['split_terminal', 'select_pane', 'kill_pane'].includes(m.type));
    expect(splitOps).toEqual([]);

    await click(row('/home/kai/tmux-proj'));
    buttons = splitButtons();
    expect(buttons).toHaveLength(9);
    for (const b of buttons) expect(b.disabled).toBe(false);
    await click(buttons[0] as HTMLButtonElement);
    expect(ws().sent.filter((m) => m.type === 'split_terminal')).toEqual([
      expect.objectContaining({ type: 'split_terminal', machineId: 'workbox', sessionId: 'main' }),
    ]);
  });
});

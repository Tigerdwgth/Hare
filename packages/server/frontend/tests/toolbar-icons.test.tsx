// 换成线性图标的那几排入口（桌面侧栏、侧栏窄条、设置、手机顶栏、登录页）：
// 每个入口仍然在、title / aria-label 原样、画的是 SVG 不是表情字符、点了照常生效。
// App / Dashboard / MobileShell 都是真组件；替身只有宿主 API（tests/support/dashboard-harness.js）。
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import App from '../src/App.jsx';
import MobileShell from '../src/mobile/MobileShell.jsx';
import Login from '../src/Login.jsx';
import { ThemeContext, DARK } from '../src/theme.js';
import { FakeWebSocket, installDashboardHost, confirmDialog, confirmDialogButton } from './support/dashboard-harness.js';
import { $, $$, must } from './support/dom';
import { openSettings } from './support/settings';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let restoreHost: () => void;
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

const ws = () => must(FakeWebSocket.instances.at(-1), 'WebSocket');
const click = (el: Element) => act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); });
// 改密码、添加用户、开发机都是懒加载的弹窗：点开后等分块到了再看
const openLazy = async (el: Element) => { await click(el); await act(() => vi.dynamicImportSettled()); };
const byLabel = (label: string) => $(host, `button[aria-label="${label}"]`);
const byTitle = (title: string) => $(host, `button[title="${title}"]`);
/** 按钮里画的图标名；同时断言它是 SVG、没有残留的表情文字 */
function iconOf(button: HTMLElement): string | null {
  const svg = button.querySelector('svg');
  expect(svg?.getAttribute('aria-hidden')).toBe('true');
  return svg?.getAttribute('data-icon') ?? null;
}

async function bootDashboard(role: 'admin' | 'user') {
  localStorage.setItem('token', 'tok-kai');
  await act(async () => { root.render(<App />); });
  await act(async () => { ws().open(); });
  await act(async () => { ws().emit({ type: 'whoami', role, username: 'kai' }); });
}

const withText = (scope: ParentNode, text: string) => must($$(scope, 'button').find(b => b.textContent === text), text);

describe('桌面侧栏', () => {
  test('新建会话那一排只有设置一个入口，点击区 28 × 28；别的都在设置里', async () => {
    await bootDashboard('admin');
    const gear = byLabel('设置');
    expect(iconOf(gear)).toBe('settings');
    expect(gear.textContent).toBe('');
    expect([gear.style.width, gear.style.height]).toEqual(['28px', '28px']);
    for (const gone of ['修改密码', '添加用户', '开发机', '退出登录']) expect(host.querySelector(`button[aria-label="${gone}"]`)).toBeNull();
    expect($$(host, 'button').some(b => /提示音|切换到(日间|夜间)模式|只看我的/.test(b.title + b.textContent))).toBe(false);
  });

  test('折叠成窄条也有设置；窄条的页签与消息都是 SVG 图标', async () => {
    await bootDashboard('user');
    await act(async () => { ws().emit({ type: 'session_messages', machineId: null, sessionId: null, messages: [], hasMore: false, unread: [] }); });
    await click(byTitle('折叠侧边栏'));
    for (const [name, text, icon] of [['会话', '会话', 'sessions'], ['目录', '目录', 'folder'], ['消息', '消息', 'mail'], ['设置', '设置', 'settings']]) {
      const b = byLabel(name);
      expect(iconOf(b)).toBe(icon);
      expect(b.textContent).toBe(text);
    }
    expect((await openSettings(host)).getAttribute('aria-label')).toBe('设置');
  });
});

describe('设置里的入口', () => {
  test('图标都是 SVG；普通用户没有「管理」', async () => {
    await bootDashboard('admin');
    const settings = await openSettings(host);
    expect(iconOf(withText(settings, '修改密码'))).toBe('key');
    expect(iconOf(withText(settings, '退出登录'))).toBe('power');
    await openSettings(host, '通知');
    expect($$(settings, '[data-setting=sound] button').map(iconOf)).toEqual(['bell', 'bell-off']);
    await openSettings(host, '管理');
    expect($$(settings, '[data-setting=sessions-shown] button').map(iconOf)).toEqual(['eye-off', 'users']);
    expect(iconOf(withText(settings, '管理开发机'))).toBe('monitor');
    expect(iconOf(withText(settings, '添加用户'))).toBe('user-plus');
    await act(async () => { ws().emit({ type: 'whoami', role: 'user', username: 'kai' }); });
    expect($$(settings, '[role=tab]').map(tab => tab.textContent)).not.toContain('管理');
  });

  test('修改密码、添加用户、开发机：设置收起，打开对应的面板', async () => {
    await bootDashboard('admin');
    for (const [section, entry, title] of [['账号', '修改密码', '修改密码'], ['管理', '添加用户', '添加用户'], ['管理', '管理开发机', '开发机']]) {
      await openLazy(withText(await openSettings(host, section), entry));
      expect(host.querySelector('[role=dialog] [role=tablist]')).toBeNull();
      expect($(host, '[role=dialog]').textContent).toContain(title);
      await act(async () => { document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
      expect(host.querySelector('[role=dialog]')).toBeNull();
    }
  });

  test('退出登录：确认后回到登录页（登录页的标志是新 logo 的 SVG）', async () => {
    await bootDashboard('admin');
    await click(withText(await openSettings(host), '退出登录'));
    // 应用内确认框（不是 window.confirm）：先问，确认后才退出
    expect(confirmDialog()?.textContent).toContain('退出登录？下次打开要重新输密码。');
    expect(host.querySelector('img[alt="Hare"]')).toBeNull();   // 还没退出，不在登录页
    await click(confirmDialogButton('confirm'));
    const logo = $(host, 'img[alt="Hare"]', HTMLImageElement);
    expect(logo.getAttribute('src')).toMatch(/mark-dark\.svg$|^data:image\/svg\+xml/);
    expect(localStorage.getItem('token')).toBeNull();
  });
});

describe('手机版顶栏', () => {
  test('会话列表 / 消息 / 看板 / 主题都是 SVG 图标，名字原样，点了照常生效', async () => {
    let toggled = 0;
    await act(async () => {
      root.render(
        <ThemeContext.Provider value={DARK}>
          <MobileShell token="tok" onLogout={() => {}} onAuthFailed={async () => null} onTokenRenewed={() => {}} isDark onToggleTheme={() => { toggled += 1; }} />
        </ThemeContext.Provider>,
      );
    });
    await act(async () => { ws().open(); });
    await act(async () => {
      ws().emit({ type: 'whoami', role: 'user', username: 'alice' });
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/work', capabilities: ['tasks/1'] }] });
      ws().emit({ type: 'tasks', tasks: [], workers: [] });
      ws().emit({ type: 'session_messages', machineId: null, sessionId: null, messages: [], hasMore: false, unread: [] });
    });
    expect(iconOf(byLabel('会话列表'))).toBe('menu');
    expect(byLabel('会话列表').title).toBe('会话列表');
    await click(byLabel('更多'));
    const theme = [...host.querySelectorAll('button')].find(b => b.textContent === '切换主题')!;
    expect(iconOf(theme)).toBe('sun');
    await click(theme);
    expect(toggled).toBe(1);
    const board = byLabel('看板');
    expect(iconOf(board)).toBe('board');
    expect(board.textContent).toBe('');
    const mail = byLabel('消息');
    expect(iconOf(mail)).toBe('mail');
    expect(mail.textContent).toBe('');
  });
});

describe('登录页', () => {
  test('深色用杏橙版标志、浅色用陶橙版；主题按钮是 SVG', async () => {
    await act(async () => { root.render(<Login onLogin={() => {}} onRegister={() => {}} isDark onToggleTheme={() => {}} />); });
    const dark = $(host, 'img[alt="Hare"]', HTMLImageElement).getAttribute('src');
    expect(iconOf(byTitle('切换到日间模式'))).toBe('sun');
    await act(async () => { root.render(<Login onLogin={() => {}} onRegister={() => {}} isDark={false} onToggleTheme={() => {}} />); });
    const light = $(host, 'img[alt="Hare"]', HTMLImageElement).getAttribute('src');
    expect(dark).not.toBe(light);
    expect(iconOf(byTitle('切换到夜间模式'))).toBe('moon');
  });
});

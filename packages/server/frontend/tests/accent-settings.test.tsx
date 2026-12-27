// 强调色设置（docs/appearance.md）：设置「外观」里点预设 / 输自定义色，整个界面当场变；刷新后保持；跟着账号走；
// 旧 relay 只记在本机；本机存储不可用时照常换色；非法输入被拒；恢复默认；语义色不变。
//
// App / Dashboard / SettingsModal / AppearanceSettings / Login / MobileApp 全是真组件、真事件；
// /api/* 打到真的 relay HTTP 应用（packages/server/index.js + 临时 sql.js 库），强调色真的落库、换一张票读回来。
// 替身只有宿主 API：WebSocket（tests/support/dashboard-harness.js）与布局。
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import App from '../src/App.jsx';
import MobileApp from '../src/mobile/MobileApp.jsx';
import { AccentSetting } from '../src/AppearanceSettings';
import { ThemeContext, getTheme } from '../src/theme.js';
import { ACCENT_STORAGE_KEY, bootAccent, getAccentState } from '../src/accent/store';
import { hexToRgb } from '../src/accent/color';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';
import { startProfileRelay } from './support/real-profile-relay.js';
import { $, $$, must } from './support/dom';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let relay: Awaited<ReturnType<typeof startProfileRelay>>;
/** 页面发出的 /api/profile 写入 */
let profileWrites: Record<string, unknown>[] = [];
/** 模拟还不认强调色的旧 relay：应答里去掉 accent 字段 */
let legacyRelay = false;
/** 已经回给页面的 /api/me 次数 */
let meReplies = 0;

async function relayFetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  if (url === '/api/profile' && init.method === 'PATCH') profileWrites.push(JSON.parse(init.body || 'null'));
  const reply = await relay.pageFetch(url, init, (u, body) => (body && legacyRelay && (u === '/api/me' || u === '/api/profile')
    ? Object.fromEntries(Object.entries(body).filter(([k]) => k !== 'accent'))
    : body));
  if (url === '/api/me') meReplies += 1;
  return reply;
}

const tokenOf = (username: string) => relay.tokenOf(username);
async function accountAccent(username: string): Promise<unknown> {
  return (await relay.request('GET', '/api/me', { token: await tokenOf(username) })).body?.accent;
}
async function setAccountAccent(username: string, accent: string | null): Promise<void> {
  await relay.request('PATCH', '/api/profile', { token: await tokenOf(username), body: JSON.stringify({ accent }) });
}

beforeAll(async () => {
  relay = await startProfileRelay({ users: ['alice', 'bob', 'kai', 'workbox-user', 'laptop-a'], password: 'secret123' });
});
afterAll(() => relay?.close());

let host: HTMLDivElement;
let root: Root;
let restoreHost: () => void;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  profileWrites = [];
  legacyRelay = false;
  meReplies = 0;
  localStorage.clear();
  bootAccent();
  restoreHost = installDashboardHost({ fetchImpl: relayFetch });
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  restoreHost();
  localStorage.clear();
  bootAccent();
});

/** 'rgb(r, g, b)'：jsdom 把内联的十六进制颜色读成这种写法 */
const rgb = (hex: string) => { const { r, g, b } = hexToRgb(hex); return `rgb(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)})`; };

async function waitFor<T>(fn: () => T | null | undefined | false | Promise<T | null | undefined | false>, what: string, ms = 5000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    let value: T | null | undefined | false = null;
    await act(async () => { value = await fn(); });
    if (value) return value;
    if (Date.now() > until) throw new Error(`等不到：${what}`);
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  }
}

const click = (el: Element) => act(async () => { (el as HTMLElement).click(); });

/** 按 React 认得的方式改输入框（直接赋 .value 不触发 onChange） */
async function typeInto(input: HTMLInputElement, value: string) {
  const setter = must(Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set, 'input.value 的 setter');
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}
const blur = (el: HTMLElement) => act(async () => { el.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })); });

const ws = () => must(FakeWebSocket.instances.at(-1), 'App 建的 WebSocket');

/** 桌面版登录后的主界面：一台开发机、两个会话，train 上有 1 条未读消息（会话行上的徽标） */
async function bootDashboard(username: string) {
  localStorage.setItem('token', await tokenOf(username));
  await act(async () => { root.render(<App />); });
  await act(async () => { ws().open(); });
  await act(async () => {
    ws().emit({ type: 'whoami', role: 'user', username });
    ws().emit({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/w' }] });
    ws().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [
      { sessionId: 'api', cwd: '/w/api', tool: 'claude', isRunning: false },
      { sessionId: 'train', cwd: '/w/train', tool: 'claude', isRunning: false },
    ] });
  });
  await act(async () => {
    const ref = (sessionId: string) => ({ machineId: 'workbox', sessionId });
    ws().emit({ type: 'session_messages', machineId: null, sessionId: null, hasMore: false, unread: [], messages: [{
      id: 'm1', threadId: 't1', from: ref('api'), to: ref('train'), principal: username, text: 'loss?', replyTo: null, hop: 0,
      createdAt: 1_700_000_000_000, status: 'delivered', statusAt: 1_700_000_000_000, via: null, reason: null,
      auto: false, expectReply: false, replyId: null, seen: false,
    }] });
  });
  // /api/me 回来、账号同步跑过（再让出一轮，资料的 setState 与同步效应落地）
  await waitFor(() => meReplies > 0, '账号资料已到');
  await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
}

const settingsButton = () => $(host, 'button[aria-label="设置"]');
const dialog = () => $(document.body, '[role="dialog"][aria-label="设置"]');
const tab = (name: string) => must($$(dialog(), '[role="tab"]').find((b) => b.textContent === name), `「${name}」页签`);
const preset = (id: string) => $(dialog(), `[role="radio"][data-accent="${id}"]`);
const accentSection = () => $(dialog(), '[data-testid="accent-setting"]');
const hexInput = () => $(accentSection(), 'input[aria-label="强调色的十六进制色值"]', HTMLInputElement);
const unreadBadge = () => must($$(host, '.sess-item').find((d) => d.textContent?.includes('train'))?.querySelector<HTMLElement>('[title*="未读"]'), 'train 上的未读徽标');
const statusLight = () => must($$(host, '.sess-item').find((d) => d.textContent?.includes('api'))?.querySelector<HTMLElement>('[title="空闲"]'), 'api 的状态灯');
/** Dashboard 自己那段全局样式里的焦点环规则 */
const focusRingCss = () => must($$(document.body, 'style').map((s) => s.textContent ?? '').find((css) => css.includes('.sidebar-btn:focus-visible')), '侧栏按钮的焦点环样式');

async function openAppearance() {
  await click(settingsButton());
  await act(() => vi.dynamicImportSettled());
  await click(tab('外观'));
}

describe('桌面版：设置 → 外观 → 强调色', () => {
  test('leaving Appearance immediately keeps the last custom accent in the account', async () => {
    await setAccountAccent('bob', 'rose');
    await bootDashboard('bob');
    await openAppearance();
    await typeInto(hexInput(), '#123456');
    await click(tab('账号'));
    await waitFor(async () => await accountAccent('bob') === '#123456', '最后输入的颜色已写入账号');
  });

  test('点预设：选中的页签、主按钮、徽标、单选、焦点环当场换色，不用点保存，并写进账号；状态灯不变', async () => {
    await bootDashboard('alice');
    const DEF = getTheme(true);
    expect(getComputedStyle(unreadBadge()).backgroundColor).toBe(rgb(DEF.accentFill));
    const lightBefore = getComputedStyle(statusLight()).backgroundColor;
    expect(focusRingCss()).toContain(`outline: 2px solid ${DEF.accent}`);

    await openAppearance();
    expect(tab('外观').style.borderBottomColor).toBe(rgb(DEF.accent));
    expect(preset('indigo').getAttribute('aria-checked')).toBe('true');
    // 品牌橙排第一
    expect($$(accentSection(), '[role="radio"]')[0].dataset.accent).toBe('brand');

    await click(preset('brand'));
    const B = getTheme(true, 'brand');
    expect(getAccentState().value).toBe('brand');
    expect(preset('brand').getAttribute('aria-checked')).toBe('true');
    expect(preset('indigo').getAttribute('aria-checked')).toBe('false');
    // 选中的页签下划线、主题切换里选中那格（实底 + 字色）、会话行的未读徽标、焦点环
    expect(tab('外观').style.borderBottomColor).toBe(rgb(B.accent));
    const darkMode = $(dialog(), '[data-setting=theme] [data-value=true]');
    expect(getComputedStyle(darkMode).backgroundColor).toBe(rgb(B.accentFill));
    expect(getComputedStyle(darkMode).color).toBe(rgb(B.onAccent));
    expect(getComputedStyle(unreadBadge()).backgroundColor).toBe(rgb(B.accentFill));
    expect(focusRingCss()).toContain(`outline: 2px solid ${B.accent}`);
    // 全页的选区与原生控件
    const pageCss = $(document.body, 'style[data-hare-accent]');
    expect(pageCss.dataset.hareAccent).toBe('brand');
    expect(pageCss.textContent).toContain(`accent-color: ${B.accentFill}`);
    // 语义色不跟着变
    expect(getComputedStyle(statusLight()).backgroundColor).toBe(lightBefore);

    await waitFor(() => dialog().textContent?.includes('已保存到账号'), '保存到账号的说明');
    expect(await accountAccent('alice')).toBe('brand');
    expect(localStorage.getItem(ACCENT_STORAGE_KEY)).toBe('brand');

    // 主按钮：账号页签里改了昵称之后的「保存」
    await click(tab('账号'));
    await typeInto($(dialog(), '#profile-nickname', HTMLInputElement), 'Alice');
    const save = must($$(dialog(), 'button').find((b) => b.textContent === '保存'), '保存按钮');
    expect(getComputedStyle(save).backgroundColor).toBe(rgb(B.accentFill));
    expect(getComputedStyle(save).color).toBe(rgb(B.onAccent));
  });

  test('自定义：十六进制当场预览并写进账号；读不清的颜色提示已微调；非法输入被拒并有提示、不换色', async () => {
    await bootDashboard('bob');
    await openAppearance();

    await typeInto(hexInput(), '#14B8A6');
    expect(getAccentState().value).toBe('#14b8a6');
    expect(tab('外观').style.borderBottomColor).toBe(rgb(getTheme(true, '#14b8a6').accent));
    expect($(accentSection(), 'input[type="color"]', HTMLInputElement).value).toBe('#14b8a6');
    await waitFor(async () => (await accountAccent('bob')) === '#14b8a6', '自定义色写进账号');

    // 纯黑在深色主题上读不清：自动推亮，并说明实际用的颜色
    await typeInto(hexInput(), '000000');
    const K = getTheme(true, '#000000');
    expect(getAccentState().value).toBe('#000000');
    const adjusted = $(accentSection(), '[data-testid="accent-adjusted"]');
    expect(adjusted.textContent).toContain('已为可读性微调');
    expect(adjusted.textContent).toContain(K.accent);
    expect(tab('外观').style.borderBottomColor).toBe(rgb(K.accent));

    // 非法输入：回车 / 离开输入框时提示，强调色不变
    await typeInto(hexInput(), 'not-a-color');
    await blur(hexInput());
    expect($(accentSection(), '[role="alert"]').textContent).toContain('「not-a-color」不是颜色');
    expect(hexInput().getAttribute('aria-invalid')).toBe('true');
    expect(getAccentState().value).toBe('#000000');
    // 3 位简写在提交时认
    await typeInto(hexInput(), '#e1a');
    await blur(hexInput());
    expect(getAccentState().value).toBe('#ee11aa');
    expect(accentSection().querySelector('[role="alert"]')).toBeNull();
  });

  test('取色器：拖的时候一路换色，停下来才写一次账号', async () => {
    await bootDashboard('kai');
    await openAppearance();
    const picker = $(accentSection(), 'input[type="color"]', HTMLInputElement);
    for (const hex of ['#112233', '#334455', '#556677']) await typeInto(picker, hex);
    expect(getAccentState().value).toBe('#556677');
    await waitFor(async () => (await accountAccent('kai')) === '#556677', '最后一个颜色写进账号');
    expect(profileWrites.filter((w) => 'accent' in w).map((w) => w.accent)).toEqual(['#556677']);
  });

  test('恢复默认：回到靛蓝，写进账号；已经是默认时按钮不可点', async () => {
    await setAccountAccent('laptop-a', 'rose');
    await bootDashboard('laptop-a');
    await waitFor(() => getAccentState().value === 'rose', '用账号里的颜色');
    await openAppearance();
    const reset = must($$(accentSection(), 'button').find((b) => b.textContent === '恢复默认'), '恢复默认');
    expect(reset).toHaveProperty('disabled', false);
    await click(reset);
    expect(getAccentState().value).toBe('indigo');
    expect(reset).toHaveProperty('disabled', true);
    expect(tab('外观').style.borderBottomColor).toBe(rgb(getTheme(true).accent));
    await waitFor(async () => (await accountAccent('laptop-a')) === 'indigo', '默认也写进账号（别的设备不会再把旧色回填上来）');
  });
});

describe('刷新与跟账号走', () => {
  test('刷新后保持：登录页就是这个颜色（不等登录），登录按钮与「注册」链接', async () => {
    localStorage.setItem(ACCENT_STORAGE_KEY, 'rose');
    bootAccent();
    await act(async () => { root.render(<App />); });
    const R = getTheme(true, 'rose');
    const link = must($$(host, 'button').find((s) => s.textContent === '注册'), '「注册」链接');
    expect(getComputedStyle(link).color).toBe(rgb(R.accent));
    const submit = $(host, 'form button[type=submit]');
    expect(getComputedStyle(submit).backgroundColor).toBe(rgb(R.accentFill));
    expect(getComputedStyle(submit).color).toBe(rgb(R.onAccent));
  });

  test('账号里存了：换一台没选过的设备登录，用账号的并记到本机', async () => {
    await setAccountAccent('workbox-user', 'teal');
    await bootDashboard('workbox-user');
    await waitFor(() => getAccentState().value === 'teal', '用账号里的颜色');
    expect(getAccentState().source).toBe('account');
    expect(localStorage.getItem(ACCENT_STORAGE_KEY)).toBe('teal');
    expect(getComputedStyle(unreadBadge()).backgroundColor).toBe(rgb(getTheme(true, 'teal').accentFill));
    // 用账号的值，不往回写强调色（界面语言的回填与这里无关）
    expect(profileWrites.filter((w) => 'accent' in w)).toEqual([]);
  });

  test('账号里没有、本机选过：登录后回填进账号', async () => {
    await setAccountAccent('alice', null);
    localStorage.setItem(ACCENT_STORAGE_KEY, 'amber');
    bootAccent();
    await bootDashboard('alice');
    await waitFor(async () => (await accountAccent('alice')) === 'amber', '回填进账号');
    expect(getAccentState()).toMatchObject({ value: 'amber', source: 'account' });
  });

  test('手机版：「设置 → 外观」里换强调色，写进账号', async () => {
    await setAccountAccent('bob', null);
    localStorage.setItem('token', await tokenOf('bob'));
    await act(async () => { root.render(<MobileApp />); });
    const avatar = await waitFor(() => host.querySelector('button[aria-label="设置"]'), '顶栏的头像');
    await click(avatar);
    await act(() => vi.dynamicImportSettled());
    await click([...document.querySelectorAll('[role=tab]')].find(tab => tab.textContent === '外观')!);
    const section = $(document.body, '[data-testid="accent-setting"]');
    await click($(section, '[role="radio"][data-accent="green"]'));
    expect(getAccentState().value).toBe('green');
    await waitFor(async () => (await accountAccent('bob')) === 'green', '写进账号');
  });
});

describe('旧 relay 与本机存储不可用', () => {
  test('旧 relay（/api/me 没有 accent）：只记在本机、不往账号里写，并说明原因', async () => {
    legacyRelay = true;
    await bootDashboard('kai');
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    await openAppearance();
    await click(preset('sky'));
    expect(getAccentState().value).toBe('sky');
    expect(accentSection().textContent).toContain('只记在这台设备上');
    expect(localStorage.getItem(ACCENT_STORAGE_KEY)).toBe('sky');
    expect(profileWrites.filter((w) => 'accent' in w)).toEqual([]);
  });

  test('localStorage 读写都抛错：照常换色、不崩，重新打开回到默认', async () => {
    const desc = Object.getOwnPropertyDescriptor(window, 'localStorage');
    Object.defineProperty(window, 'localStorage', { configurable: true, get() { throw new window.DOMException('blocked', 'SecurityError'); } });
    try {
      expect(bootAccent().value).toBe('indigo');
      function Harness() {
        return (
          <ThemeContext.Provider value={getTheme(true, getAccentState().value)}>
            <AccentSetting token="t" profile={{ username: 'kai' }} onProfileSaved={() => {}} />
          </ThemeContext.Provider>
        );
      }
      await act(async () => { root.render(<Harness />); });
      await click($(host, '[role="radio"][data-accent="graphite"]'));
      expect(getAccentState().value).toBe('graphite');
      expect(host.textContent).toContain('只记在这台设备上');
      expect(bootAccent().value).toBe('indigo');
    } finally {
      Object.defineProperty(window, 'localStorage', must(desc, 'localStorage 的属性描述'));
    }
  });
});

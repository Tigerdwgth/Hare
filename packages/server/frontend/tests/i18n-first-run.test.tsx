// 第一次使用时选语言、随时切换、偏好跟着账号走（docs/i18n.md 第 3、4 节）。
//
// 被测的 App / MobileApp / Login / Dashboard / MobileShell / SettingsModal 全是真组件、真事件；
// /api/* 打到真的 relay HTTP 应用（packages/server/index.js + 临时 sql.js 库），语言偏好真的落库、换一张票读回来。
// 替身只有宿主 API：WebSocket（Dashboard 连 relay 的那条，见 tests/support/dashboard-harness.js）与布局。
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import App from '../src/App.jsx';
import MobileApp from '../src/mobile/MobileApp.jsx';
import Login from '../src/Login.jsx';
import { LOCALE_STORAGE_KEY, bootLocale, getLocaleState } from '../src/i18n';
import { installDashboardHost } from './support/dashboard-harness.js';
import { startProfileRelay } from './support/real-profile-relay.js';
import { $, $$, must } from './support/dom';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let relay: Awaited<ReturnType<typeof startProfileRelay>>;

/** 页面发出的 /api/profile 写入（断言「有没有往账号里写」） */
let profileWrites: unknown[] = [];
/** 模拟还不认语言偏好的旧 relay：把 /api/me 与 /api/profile 应答里的 language 字段去掉 */
let legacyRelay = false;

function relayFetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  if (url === '/api/profile' && init.method === 'PATCH') profileWrites.push(JSON.parse(init.body || 'null'));
  return relay.pageFetch(url, init, (u, body) => (body && legacyRelay && (u === '/api/me' || u === '/api/profile')
    ? Object.fromEntries(Object.entries(body).filter(([k]) => k !== 'language'))
    : body));
}

const tokenOf = (username: string) => relay.tokenOf(username);

async function accountLanguage(username: string): Promise<unknown> {
  return (await relay.request('GET', '/api/me', { token: await tokenOf(username) })).body?.language;
}

async function setAccountLanguage(username: string, language: string | null): Promise<void> {
  await relay.request('PATCH', '/api/profile', { token: await tokenOf(username), body: JSON.stringify({ language }) });
}

beforeAll(async () => {
  relay = await startProfileRelay({ users: ['alice', 'bob', 'kai', 'laptop-user'], password: 'secret123' });
});

afterAll(() => relay?.close());

let host: HTMLDivElement;
let root: Root;
let restoreHost: () => void;

/** 模拟「这个浏览器第一次打开」或「这台设备上选过 stored」，再按浏览器语言 languages 启动 i18n */
function freshBrowser({ languages, stored = null, token = null }: { languages: string[]; stored?: string | null; token?: string | null }) {
  localStorage.clear();
  if (stored) localStorage.setItem(LOCALE_STORAGE_KEY, stored);
  if (token) localStorage.setItem('token', token);
  Object.defineProperty(window.navigator, 'languages', { value: languages, configurable: true });
  bootLocale();
}

async function mount(node: React.ReactNode) {
  await act(async () => { root.render(node); });
}

async function remount(node: React.ReactNode) {
  await act(async () => { root.unmount(); });
  root = createRoot(host);
  bootLocale();
  await mount(node);
}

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

async function click(el: Element) {
  await act(async () => { (el as HTMLElement).click(); });
}

const chooser = () => host.querySelector('[data-testid="first-run-language"]') ?? document.querySelector('[data-testid="first-run-language"]');
const choiceButton = (locale: string) => must(document.querySelector<HTMLButtonElement>(`[data-testid="first-run-language"] button[data-locale="${locale}"]`), `选 ${locale} 的按钮`);
const usernameInput = () => host.querySelector('input[name="username"]');

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  profileWrites = [];
  legacyRelay = false;
  restoreHost = installDashboardHost({ fetchImpl: relayFetch });
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  restoreHost();
  // 回到测试默认（setup-jsdom.js）：这台设备选过简体中文
  localStorage.clear();
  Object.defineProperty(window.navigator, 'languages', { value: ['zh-CN', 'zh'], configurable: true });
  localStorage.setItem(LOCALE_STORAGE_KEY, 'zh-CN');
  bootLocale();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
});

describe('登录页：第一次打开先选语言', () => {
  for (const [name, Root] of [['桌面版', App], ['手机版 /m', MobileApp]] as const) {
    test(`${name}：按浏览器语言预选 English；选简体中文后进登录表单、记住，下次不再问`, async () => {
      freshBrowser({ languages: ['en-US', 'en'] });
      await mount(<Root />);

      expect(chooser(), '第一次打开时出现语言选择').not.toBeNull();
      expect(usernameInput(), '选之前不出登录表单').toBeNull();
      expect(choiceButton('en').getAttribute('aria-pressed')).toBe('true');
      expect(choiceButton('zh-CN').getAttribute('aria-pressed')).toBe('false');
      // 两个选项各用自己的语言写；提示语是预选的那种语言
      expect(choiceButton('zh-CN').textContent).toBe('简体中文');
      expect(choiceButton('en').textContent).toContain('English');
      expect(must(chooser(), 'chooser').textContent).toContain('You can change it at any time in Settings.');
      expect(document.documentElement.lang).toBe('en');

      await click(choiceButton('zh-CN'));
      expect(chooser()).toBeNull();
      expect(usernameInput()).not.toBeNull();
      expect(host.textContent).toContain('用户名');
      expect(host.textContent).toContain('登录');
      expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('zh-CN');
      expect(document.documentElement.lang).toBe('zh-CN');

      await remount(<Root />);
      expect(chooser(), '选过之后不再打扰').toBeNull();
      expect(host.textContent).toContain('用户名');
    });
  }

  test('浏览器是中文时预选简体中文，提示语是中文；回车（焦点就在预选项上）即确认', async () => {
    freshBrowser({ languages: ['zh-CN', 'en'] });
    await mount(<App />);
    expect(choiceButton('zh-CN').getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(choiceButton('zh-CN'));
    expect(must(chooser(), 'chooser').textContent).toContain('以后可以在「设置」里随时更改。');
    await click(choiceButton('zh-CN'));
    expect(getLocaleState()).toMatchObject({ locale: 'zh-CN', source: 'device' });
  });

  test('登录页角落的切换：立即换语言，不刷新页面，按钮上写着另一种语言的名字', async () => {
    freshBrowser({ languages: ['zh-CN'], stored: 'zh-CN' });
    await mount(<App />);
    expect(chooser()).toBeNull();
    const toEnglish = must([...host.querySelectorAll('button')].find((b) => b.textContent === 'English'), '切到 English 的按钮');
    await click(toEnglish);
    expect(host.textContent).toContain('Username');
    expect(host.textContent).toContain('Sign in');
    expect(host.textContent).toContain('No account yet?');
    expect(document.documentElement.lang).toBe('en');
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en');
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === '简体中文')).toBe(true);
  });

  test('登录失败时服务端给的 code 按当前语言显示（真 relay 回 invalid_credentials）', async () => {
    freshBrowser({ languages: ['en'], stored: 'en' });
    await mount(<App />);
    const input = (name: string) => must(host.querySelector<HTMLInputElement>(`input[name="${name}"]`), name);
    const setValue = (el: HTMLInputElement, value: string) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    await act(async () => { setValue(input('username'), 'alice'); setValue(input('password'), 'wrong-password'); });
    await act(async () => { must(host.querySelector('form'), 'form').requestSubmit(); });
    await waitFor(() => host.textContent?.includes('Wrong username or password'), '英文的登录失败提示');
    expect(host.textContent).not.toContain('Invalid credentials');
  });

  test('localStorage 不可用：照样出选择，选了就生效（只是记不住）', async () => {
    freshBrowser({ languages: ['en'] });
    const original = Object.getOwnPropertyDescriptor(window, 'localStorage');
    const broken = { getItem() { throw new Error('SecurityError'); }, setItem() { throw new Error('SecurityError'); }, removeItem() {}, clear() {} };
    Object.defineProperty(window, 'localStorage', { configurable: true, get: () => broken });
    try {
      bootLocale();
      // 只挂登录页：App 本身读登录票的 localStorage.getItem('token') 不在 i18n 的范围里（见 docs/roadmap.md）
      await mount(<Login onLogin={() => {}} onRegister={() => {}} isDark onToggleTheme={() => {}} />);
      expect(chooser()).not.toBeNull();
      await click(choiceButton('en'));
      expect(usernameInput()).not.toBeNull();
      expect(host.textContent).toContain('Username');
    } finally {
      if (original) Object.defineProperty(window, 'localStorage', original);
    }
  });
});

describe('登录之后：偏好跟着账号走', () => {
  test('账号里存过 English、这台设备是第一次用：直接用账号的，不问，也记到这台设备上', async () => {
    await setAccountLanguage('alice', 'en');
    freshBrowser({ languages: ['zh-CN'], token: await tokenOf('alice') });
    await mount(<App />);
    await waitFor(() => getLocaleState().source === 'account', '用上账号里的语言');
    expect(getLocaleState().locale).toBe('en');
    expect(document.documentElement.lang).toBe('en');
    expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('en');
    expect(chooser()).toBeNull();
    expect(profileWrites).toEqual([]);
  });

  test('老用户：账号里没存过、这台设备上选过 English → 回填进账号，换设备也是 English', async () => {
    await setAccountLanguage('bob', null);
    freshBrowser({ languages: ['zh-CN'], stored: 'en', token: await tokenOf('bob') });
    await mount(<App />);
    await waitFor(async () => (await accountLanguage('bob')) === 'en', '回填进账号');
    expect(profileWrites).toEqual([{ language: 'en' }]);
    expect(chooser()).toBeNull();
    expect(getLocaleState()).toMatchObject({ locale: 'en', source: 'account', pendingPush: false });
  });

  for (const [name, Root] of [['桌面版', App], ['手机版 /m', MobileApp]] as const) {
    test(`${name}：账号和设备都没有 → 登录后问一次；选完写进账号，再打开不问`, async () => {
      await setAccountLanguage('kai', null);
      freshBrowser({ languages: ['en-GB'], token: await tokenOf('kai') });
      await mount(<Root />);
      const dialog = await waitFor(() => document.querySelector('[role="dialog"][data-testid="first-run-language"]'), '登录后的语言选择');
      expect(choiceButton('en').getAttribute('aria-pressed'), '按浏览器语言预选').toBe('true');
      expect(dialog.textContent).toContain('Choose your language');

      await click(choiceButton('zh-CN'));
      expect(chooser()).toBeNull();
      await waitFor(async () => (await accountLanguage('kai')) === 'zh-CN', '选择写进账号');
      expect(document.documentElement.lang).toBe('zh-CN');

      await remount(<Root />);
      await waitFor(() => getLocaleState().source === 'account', '再次打开时用账号里的');
      expect(chooser()).toBeNull();
    });
  }

  test('弹出的选择框按 Esc / 点遮罩 = 确认预选的那个，不让人卡住', async () => {
    await setAccountLanguage('kai', null);
    freshBrowser({ languages: ['en-US'], token: await tokenOf('kai') });
    await mount(<App />);
    await waitFor(() => chooser(), '登录后的语言选择');
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(chooser()).toBeNull();
    await waitFor(async () => (await accountLanguage('kai')) === 'en', 'Esc 确认了预选的 English');
  });

  test('选择框开着时 Tab 走不到后面的页面；预选的那个有焦点；关掉后焦点回到原处', async () => {
    await setAccountLanguage('kai', null);
    freshBrowser({ languages: ['en-US'], token: await tokenOf('kai') });
    const opener = document.createElement('button');
    document.body.append(opener);
    opener.focus();
    // jsdom 没有布局：Tab 只在看得见的控件里走，这里当它们都看得见
    const rects = vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
    try {
      await mount(<App />);
      await waitFor(() => chooser(), '登录后的语言选择');
      expect(document.activeElement).toBe(choiceButton('en'));
      const tab = (init: KeyboardEventInit = {}) => {
        const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true, ...init });
        act(() => { document.activeElement!.dispatchEvent(event); });
      };
      tab();   // en 是最后一个，绕回第一个
      expect(document.activeElement).toBe(choiceButton('zh-CN'));
      tab({ shiftKey: true });
      expect(document.activeElement).toBe(choiceButton('en'));
      await click(choiceButton('en'));
      expect(chooser()).toBeNull();
      expect(document.activeElement).toBe(opener);
    } finally { rects.mockRestore(); opener.remove(); }
  });

  test('在登录页上明确选过的语言，登录后写进账号（不会被账号里的旧值盖回去）', async () => {
    await setAccountLanguage('laptop-user', 'zh-CN');
    freshBrowser({ languages: ['zh-CN'], stored: 'zh-CN' });
    await mount(<App />);
    const toEnglish = must([...host.querySelectorAll('button')].find((b) => b.textContent === 'English'), 'English');
    await click(toEnglish);
    // 登录（与 App 的 handleLogin 同一条路：写 token、换成主界面）
    const token = await tokenOf('laptop-user');
    localStorage.setItem('token', token);
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await mount(<App />);
    await waitFor(async () => (await accountLanguage('laptop-user')) === 'en', '登录前的选择写进账号');
    expect(getLocaleState().locale).toBe('en');
  });

  test('旧 relay（资料里没有 language 字段）：不往账号里写，设备上选过就照用', async () => {
    legacyRelay = true;
    freshBrowser({ languages: ['zh-CN'], stored: 'en', token: await tokenOf('alice') });
    await mount(<App />);
    await waitFor(() => host.querySelector('button[aria-label]'), '主界面挂好');
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    expect(profileWrites).toEqual([]);
    expect(chooser()).toBeNull();
    expect(getLocaleState()).toMatchObject({ locale: 'en', source: 'device' });
  });
});

describe('设置里随时切换', () => {
  /** 侧栏的 ⚙：中文界面里叫「设置」，英文界面里叫 Settings */
  const settingsButton = () => must(host.querySelector('button[aria-label="设置"], button[aria-label="Settings"]'), '侧栏的设置按钮');
  /** 设置面板的页签（按页签上的文字找） */
  const settingsTab = (dialog: Element, name: string) => must($$(dialog, '[role="tab"]').find((b) => b.textContent === name), `「${name}」页签`);

  test('桌面版「设置 → 外观 → 界面语言」：立即变英文、写进账号；再切回中文也一样', async () => {
    await setAccountLanguage('alice', 'zh-CN');
    freshBrowser({ languages: ['zh-CN'], stored: 'zh-CN', token: await tokenOf('alice') });
    await mount(<App />);
    await waitFor(() => getLocaleState().source === 'account', '账号偏好已对过');
    await click(settingsButton());
    const dialog = await waitFor(() => document.querySelector('[role="dialog"]'), '设置面板');
    expect(dialog.getAttribute('aria-label')).toBe('设置');
    await click(settingsTab(dialog, '外观'));
    const radio = (locale: string) => must(dialog.querySelector<HTMLButtonElement>(`[role="radio"][data-locale="${locale}"]`), locale);
    expect(radio('zh-CN').getAttribute('aria-checked')).toBe('true');

    await click(radio('en'));
    expect(dialog.getAttribute('aria-label')).toBe('Settings');
    expect($$(dialog, '[role="tab"]').map((b) => b.textContent)).toEqual(['Account', 'Appearance', 'Notifications', 'Machine load', 'Phone']);
    expect(radio('en').getAttribute('aria-checked')).toBe('true');
    expect(document.documentElement.lang).toBe('en');
    await waitFor(() => dialog.textContent?.includes('Saved to your account'), '保存到账号的说明');
    expect(await accountLanguage('alice')).toBe('en');
    // 账号页签也已经是英文
    await click(settingsTab(dialog, 'Account'));
    expect(dialog.textContent).toContain('Signed in as alice');
    expect(dialog.textContent).toContain('Change password');
    await click(settingsTab(dialog, 'Appearance'));

    await click(radio('zh-CN'));
    expect(dialog.getAttribute('aria-label')).toBe('设置');
    await waitFor(async () => (await accountLanguage('alice')) === 'zh-CN', '切回中文也写进账号');
  });

  test('手机版「设置 → 外观」里的界面语言切换', async () => {
    await setAccountLanguage('bob', 'zh-CN');
    freshBrowser({ languages: ['zh-CN'], stored: 'zh-CN', token: await tokenOf('bob') });
    await mount(<MobileApp />);
    await waitFor(() => getLocaleState().source === 'account', '账号偏好已对过');
    const avatar = await waitFor(() => host.querySelector('button[aria-label="设置"]'), '顶栏的头像');
    await click(avatar);
    const dialog = await waitFor(() => document.querySelector('[role="dialog"]:has([role=tablist])'), '设置');
    await click(settingsTab(dialog, '外观'));
    const setting = await waitFor(() => document.querySelector('[data-testid="language-setting"]'), '界面语言');
    await click(must(setting.querySelector('[data-locale="en"]'), 'English'));
    expect(document.body.textContent).toContain('Settings');
    expect(document.body.textContent).toContain('Signed in as bob');
    await waitFor(async () => (await accountLanguage('bob')) === 'en', '写进账号');
  });

  test('旧 relay：设置里切换只记在设备上，并说明原因', async () => {
    legacyRelay = true;
    freshBrowser({ languages: ['zh-CN'], stored: 'zh-CN', token: await tokenOf('kai') });
    await mount(<App />);
    await waitFor(() => host.querySelector('button[aria-label="设置"]'), '主界面挂好');
    // /api/me 回来之后再开设置（之前的资料只有用户名，判断不了 relay 认不认）
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    await click(settingsButton());
    const dialog = await waitFor(() => document.querySelector('[role="dialog"]'), '设置面板');
    await click(settingsTab(dialog, '外观'));
    await click($(dialog, '[role="radio"][data-locale="en"]'));
    expect(dialog.textContent).toContain('remembered on this device only');
    expect(profileWrites).toEqual([]);
  });
});

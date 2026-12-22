// 登录页遇到登录限速（relay 的 login-guard.mts）：连续输错到次数后 relay 回 429 login_locked，页面按当前语言说「几秒后再试」。
// 被测的 Login 是真组件、真事件；/api/login 打到真的 relay HTTP 应用（tests/support/real-profile-relay.js：packages/server/index.js
// + 临时 sql.js 库 + 真 bcrypt）。替身只有宿主 API（dashboard-harness 的 fetch 转发与布局）。
import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import Login from '../src/Login.jsx';
import { LOCALE_STORAGE_KEY, bootLocale } from '../src/i18n';
import { installDashboardHost } from './support/dashboard-harness.js';
import { startProfileRelay } from './support/real-profile-relay.js';
import { must } from './support/dom';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let relay: Awaited<ReturnType<typeof startProfileRelay>>;
let host: HTMLDivElement;
let root: Root;
let restoreHost: () => void;

beforeAll(async () => {
  relay = await startProfileRelay({ users: ['alice', 'bob'], password: 'secret123' });
});
afterAll(() => relay?.close());

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  restoreHost = installDashboardHost({ fetchImpl: (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => relay.pageFetch(url, init) });
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  restoreHost();
  localStorage.removeItem(LOCALE_STORAGE_KEY);
  bootLocale();
});

function setInput(name: string, value: string) {
  const input = must(host.querySelector<HTMLInputElement>(`input[name="${name}"]`), name);
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

/** 填表、提交，等页面把这次的结果（错误提示）画出来。 */
async function submit(username: string, password: string): Promise<string> {
  await act(async () => { setInput('username', username); setInput('password', password); });
  const button = must(host.querySelector<HTMLButtonElement>('button.auth-submit'), '登录按钮');
  await act(async () => { button.click(); });
  const until = Date.now() + 10_000;
  while (button.disabled || host.querySelector<HTMLButtonElement>('button.auth-submit')?.disabled) {
    if (Date.now() > until) throw new Error('登录请求一直没回来');
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  }
  return host.textContent ?? '';
}

describe('登录限速的提示', () => {
  for (const [locale, user, wrong, locked] of [
    ['zh-CN', 'alice', '用户名或密码错误', /登录失败次数过多，请 \d+ 秒后再试/],
    ['en', 'bob', 'Wrong username or password', /Too many failed sign-in attempts\. Try again in \d+ seconds/],
  ] as const) {
    test(`${locale}：输错 5 次各提示密码错，第 6 次提示几秒后再试`, async () => {
      localStorage.setItem(LOCALE_STORAGE_KEY, locale);
      bootLocale();
      await act(async () => { root.render(<Login onLogin={() => {}} onRegister={() => {}} isDark={false} onToggleTheme={() => {}} />); });
      for (let i = 0; i < 5; i++) {
        const text = await submit(user, `wrong-${i}`);
        expect(text).toContain(wrong);
      }
      expect(await submit(user, 'secret123')).toMatch(locked);
    }, 30_000);
  }
});

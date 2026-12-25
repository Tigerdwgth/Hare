// 「退出登录」在桌面版和手机版两个入口上的整条接线：确认 → 关掉这台设备的推送 → 回到登录页。
// 两个入口都是真组件；替身是宿主 API：WebSocket、fetch，以及 jsdom 没有的 Service Worker 与推送订阅。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import App from '../src/App.jsx';
import MobileApp from '../src/mobile/MobileApp.jsx';
import { readSessionToken } from '../src/session-ticket';
import { SIGN_OUT_PUSH_TIMEOUT_MS } from '../src/signed-in-session';
import { FakeWebSocket, confirmDialogButton, installDashboardHost } from './support/dashboard-harness.js';
import { openSettings } from './support/settings';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ENDPOINT = 'https://push.example.com/device-1';
let host: HTMLDivElement, root: Root, restore: () => void;
let removed: unknown[], unsubscribed: number, answerRemoval: () => Promise<Response>;

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  localStorage.clear();
  localStorage.setItem('token', 'tok-alice');
  removed = []; unsubscribed = 0;
  answerRemoval = async () => Response.json({ devices: [] });
  restore = installDashboardHost({
    fetchImpl: async (url: string, init?: RequestInit) => {
      if (url !== '/api/notify/devices') return new Response('{}', { status: 404 });
      removed.push([init!.method, (init!.headers as Record<string, string>).Authorization, JSON.parse(init!.body as string)]);
      return answerRemoval();
    },
  });
  const subscription = { endpoint: ENDPOINT, unsubscribe: async () => { unsubscribed += 1; return true; } };
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: {
    getRegistration: async () => ({ pushManager: { getSubscription: async () => subscription } }),
    addEventListener() {}, removeEventListener() {},
  } });
  Object.defineProperty(window, 'PushManager', { configurable: true, value: class {} });
});
afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  host.remove();
  restore();
  delete (navigator as { serviceWorker?: unknown }).serviceWorker;
  delete (window as { PushManager?: unknown }).PushManager;
});

const click = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const button = (label: string) => [...document.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === label || b.textContent === label)!;
const loginShown = () => host.querySelector('input[type="password"]') !== null;

describe.each([
  ['桌面版', App as ComponentType, async () => { await openSettings(host); }],
  ['手机版', MobileApp as ComponentType, async () => { await click(button('个人信息')); await act(() => vi.dynamicImportSettled()); }],
])('%s', (_name, Entry, reach) => {
  async function signOut() {
    await act(async () => root.render(<Entry />));
    await act(async () => (FakeWebSocket.instances.at(-1) as FakeWebSocket).open());
    await reach();
    for (const at of [localStorage, sessionStorage]) at.setItem('hare:drafts', '[]');
    await click(button('退出登录'));
    expect(readSessionToken()).toBe('tok-alice');   // 先问一句
    await click(confirmDialogButton('confirm'));
  }

  test('推送关掉之后回到登录页，没写完的话不留在浏览器里', async () => {
    await signOut();
    await vi.waitFor(() => expect(loginShown()).toBe(true));
    expect([localStorage, sessionStorage].map(at => at.getItem('hare:drafts'))).toEqual([null, null]);
    await vi.waitFor(() => expect(loginShown()).toBe(true));
    expect(readSessionToken()).toBeNull();
    expect(removed).toEqual([['DELETE', 'Bearer tok-alice', { endpoint: ENDPOINT }]]);
    expect(unsubscribed).toBe(1);
    expect(host.textContent).not.toContain('推送');
  });

  test('服务器没有回应：等几秒照样退出，登录页写明推送没关成', async () => {
    answerRemoval = () => new Promise(() => {});
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await signOut();
    await act(async () => { await vi.advanceTimersByTimeAsync(SIGN_OUT_PUSH_TIMEOUT_MS - 1); });
    expect(loginShown()).toBe(false);
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(loginShown()).toBe(true);
    expect(host.textContent).toContain('退出时没来得及关掉这台设备的推送');
  });
});

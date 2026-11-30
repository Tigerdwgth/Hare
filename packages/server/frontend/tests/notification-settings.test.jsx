// 通知设置（NotificationSettings + notify-client）的真实接线：真组件、真事件；只替换 fetch（宿主 API）。
// Web Push 订阅本身（Service Worker、PushManager）jsdom 里没有，这一段只测「不支持时说清楚为什么」，
// 订阅链路由服务端 tests/notify.test.js（真加密真验签）与真机走查覆盖。
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import NotificationSettings from '../src/NotificationSettings.jsx';
import { pushSupport, vapidKeyBytes, pushBase, PUSH_UNSUPPORTED } from '../src/notify-client.js';
import { ThemeContext, DARK } from '../src/theme.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let origFetch;
let requests;
let settings;
let testResult;

const base = () => ({ vapidPublicKey: 'BEl6', kinds: { permission: true, done: true, ask: true }, feishu: null, devices: [] });

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  requests = [];
  settings = base();
  testResult = { ok: true };
  origFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    const body = JSON.parse(options.body || 'null');
    requests.push({ url, method: options.method, body, auth: options.headers?.Authorization });
    if (url === '/api/notify/feishu' && options.method === 'PUT') settings = { ...settings, feishu: { webhookTail: body.webhook.slice(-6), signed: !!body.secret, origin: body.origin } };
    if (url === '/api/notify/feishu' && options.method === 'DELETE') settings = { ...settings, feishu: null };
    if (url === '/api/notify/kinds') settings = { ...settings, kinds: { ...settings.kinds, ...body.kinds } };
    const out = url === '/api/notify/test' ? { results: [{ channel: 'feishu', ...testResult }], ...settings } : settings;
    return { ok: true, status: 200, json: async () => out };
  };
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  globalThis.fetch = origFetch;
});

const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
const button = (text) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === text);
async function click(el) { await act(async () => { el.click(); }); await flush(); }
function typeInto(input, value) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  act(() => { setter.call(input, value); input.dispatchEvent(new window.Event('input', { bubbles: true })); });
}

async function render() {
  act(() => root.render(<ThemeContext.Provider value={DARK}><NotificationSettings token="tok" /></ThemeContext.Provider>));
  await flush();
}

describe('飞书机器人', () => {
  test('填 webhook + 密钥保存（带上页面 origin）→ 显示已配置 → 测试失败时把飞书的错误说出来 → 移除', async () => {
    await render();
    expect(requests[0]).toMatchObject({ url: '/api/notify', method: 'GET', auth: 'Bearer tok' });
    typeInto(host.querySelector('[aria-label="飞书 webhook"]'), ' https://open.feishu.cn/open-apis/bot/v2/hook/abc-123456 ');
    typeInto(host.querySelector('[aria-label="飞书签名密钥"]'), 'sec');
    await click(button('保存'));
    expect(requests.at(-1)).toEqual({
      url: '/api/notify/feishu', method: 'PUT', auth: 'Bearer tok',
      body: { webhook: 'https://open.feishu.cn/open-apis/bot/v2/hook/abc-123456', secret: 'sec', origin: window.location.origin },
    });
    expect(host.textContent).toContain('已配置（…123456，带签名）');

    testResult = { ok: false, error: '飞书返回 19021：sign match fail' };
    await click(button('发一条试试'));
    expect(requests.at(-1)).toMatchObject({ url: '/api/notify/test', method: 'POST', body: { channel: 'feishu' } });
    expect(host.querySelector('[role="alert"]').textContent).toBe('飞书返回 19021：sign match fail');

    testResult = { ok: true };
    await click(button('发一条试试'));
    expect(host.querySelector('[role="status"]').textContent).toBe('已发到飞书群');

    await click(button('移除'));
    expect(requests.at(-1)).toMatchObject({ url: '/api/notify/feishu', method: 'DELETE' });
    expect(host.querySelector('[aria-label="飞书 webhook"]')).toBeTruthy();
  });
});

test('推哪几种：取消勾选只提交那一项', async () => {
  await render();
  const boxes = host.querySelectorAll('input[type="checkbox"]');
  expect(Array.from(boxes).map(b => b.checked)).toEqual([true, true, true]);
  await click(boxes[1]);
  expect(requests.at(-1)).toMatchObject({ url: '/api/notify/kinds', method: 'PUT', body: { kinds: { done: false } } });
  expect(host.querySelectorAll('input[type="checkbox"]')[1].checked).toBe(false);
});

test('这台设备开不了推送时说清楚原因（jsdom 没有 Service Worker）', async () => {
  await render();
  const why = PUSH_UNSUPPORTED[pushSupport().reason];
  expect(host.textContent).toContain(why);
  expect(button('开启')).toBeUndefined();
});

describe('pushSupport / vapidKeyBytes / pushBase', () => {
  const win = ({ secure = true, ua = 'Mozilla/5.0 (Linux; Android 14)', standalone = false, api = true } = {}) => ({
    isSecureContext: secure,
    navigator: { userAgent: ua, platform: 'Linux', maxTouchPoints: 5, standalone, ...(api ? { serviceWorker: {} } : {}) },
    matchMedia: () => ({ matches: standalone }),
    ...(api ? { PushManager: function PushManager() {} } : {}),
  });
  test('http 页面 → insecure；iPhone 在 Safari 里（没加到主屏幕）→ iosBrowser；主屏幕打开 → ok', () => {
    expect(pushSupport(win({ secure: false }))).toEqual({ ok: false, reason: 'insecure' });
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)';
    expect(pushSupport(win({ ua: iphone, api: false }))).toEqual({ ok: false, reason: 'iosBrowser' });
    expect(pushSupport(win({ ua: iphone, standalone: true }))).toEqual({ ok: true });
    expect(pushSupport(win({ api: false }))).toEqual({ ok: false, reason: 'noApi' });
    expect(pushSupport(win())).toEqual({ ok: true });
  });
  test('VAPID 公钥 base64url → 65 字节未压缩 P-256 点', () => {
    const bytes = Uint8Array.from({ length: 65 }, (_, i) => (i * 37 + 4) % 256);
    const b64url = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(Array.from(vapidKeyBytes(b64url))).toEqual(Array.from(bytes));
  });
  test('点通知打开的入口：手机版 /m，桌面版 /', () => {
    expect(pushBase({ origin: 'https://h.ts.net', pathname: '/m' })).toBe('https://h.ts.net/m');
    expect(pushBase({ origin: 'https://h.ts.net', pathname: '/' })).toBe('https://h.ts.net/');
  });
});

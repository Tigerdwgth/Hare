// 「设置 → 手机」的二维码：从 Dashboard 打开设置，核对地址从哪来、图里编的是什么、没有票。
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import qrcode from 'qrcode';
import App from '../src/App.jsx';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const page = (globalThis as unknown as { jsdom: { reconfigure(options: { url: string }): void } }).jsdom;

let host: HTMLDivElement, root: Root, restore: () => void, homeUrl: string;

beforeEach(() => {
  homeUrl = location.href;
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  restore = installDashboardHost();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restore();
  localStorage.clear();
  page.reconfigure({ url: homeUrl });
});

const click = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const panel = () => document.querySelector<HTMLElement>('section[aria-label="手机"]')!;
const image = () => panel().querySelector('img');

async function openPhoneTab(url: string, publicHttpsOrigin: string | null) {
  page.reconfigure({ url });
  localStorage.clear();
  localStorage.setItem('token', 'secret-ticket');
  await act(async () => root.render(<App />));
  const socket = FakeWebSocket.instances.at(-1) as FakeWebSocket;
  await act(async () => {
    socket.open();
    socket.emit({ type: 'whoami', role: 'user', username: 'alice', publicHttpsOrigin });
  });
  await click(document.querySelector('button[aria-label="设置"]')!);
  await act(() => vi.dynamicImportSettled());
  await click([...document.querySelectorAll('[role="tab"]')].find(tab => tab.textContent === '手机')!);
}
async function expectCode(address: string) {
  await vi.waitFor(async () => { await act(async () => {}); expect(image()).not.toBeNull(); });
  expect(panel().querySelector('code')!.textContent).toBe(address);
  expect(image()!.alt).toContain(address);
  expect(decodeURIComponent(image()!.src.split(',')[1])).toBe(await qrcode.toString(address, { type: 'svg', margin: 4 }));
  expect(panel().innerHTML).not.toContain('secret-ticket');
}

test('没配 https 入口：用这一页的来源，不带路径和查询串；可以复制', async () => {
  await openPhoneTab('http://192.0.2.10:3000/?open=workbox%3A%3Anotes#x', null);
  await expectCode('http://192.0.2.10:3000/m');
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  await click([...panel().querySelectorAll('button')].find(b => b.textContent === '复制')!);
  delete (navigator as { clipboard?: unknown }).clipboard;
  expect(writeText).toHaveBeenCalledWith('http://192.0.2.10:3000/m');
  expect(panel().querySelector('[role="status"]')!.textContent).toBe('已复制');
});

test('relay 配了 https 入口就用它，哪怕这一页是用本机地址打开的', async () => {
  await openPhoneTab('http://localhost:3000/', 'https://hare.example.com');
  await expectCode('https://hare.example.com/m');
});

test.each(['http://localhost:3000/', 'http://127.0.0.1:3000/', 'http://[::1]:3000/'])('%s：手机访问不到，说明换个地址，不给码', async url => {
  await openPhoneTab(url, null);
  expect(panel().textContent).toContain('手机访问不到');
  expect(image()).toBeNull();
  expect(panel().querySelector('code')).toBeNull();
});

test('二维码画不出来（换了版本，旧页面的那一块已经删了）：说出来，地址照样能用', async () => {
  const draw = vi.spyOn(qrcode, 'toString').mockRejectedValue(new Error('Failed to fetch dynamically imported module'));
  await openPhoneTab('http://192.0.2.10:3000/', null);
  await vi.waitFor(async () => { await act(async () => {}); expect(panel().querySelector('[role="alert"]')).not.toBeNull(); });
  draw.mockRestore();
  expect(panel().querySelector('[role="alert"]')!.textContent).toContain('页面');
  expect(panel().querySelector('code')!.textContent).toBe('http://192.0.2.10:3000/m');
});

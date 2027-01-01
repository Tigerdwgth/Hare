// 从别的 app 分享进来（src/native/share.ts、MobileShareSheet）：挂真的 MobileApp，app 那一头按契约核对每条消息。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import MobileApp from '../src/mobile/MobileApp.jsx';
import { depth } from '../src/back-stack';
import { MOBILE_OPEN_KEY } from '../src/machine-prefs.js';
import { nativeApp } from '../src/native/app';
import { MAX_UPLOAD_BYTES } from '../src/upload-transport';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';
import { StandInApp, openInApp, ticketFor } from './support/native-bridge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement, root: Root, restore: () => void, app: StandInApp, bridge: Awaited<ReturnType<typeof openInApp>>;

beforeEach(async () => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  localStorage.clear();
  restore = installDashboardHost();
  app = new StandInApp('android');
  app.ticket = { token: ticketFor('alice'), username: 'alice' };
  bridge = await openInApp(app);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  bridge.remove();
  restore();
  expect(app.problems).toEqual([]);
});

const settle = (ms = 20) => act(() => new Promise<void>(resolve => { setTimeout(resolve, ms); }));
const socket = () => FakeWebSocket.instances.at(-1) as FakeWebSocket & { sent: { type: string; [field: string]: string }[] };
const click = async (el: Element) => { await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); }); };
const rows = () => [...document.querySelectorAll<HTMLButtonElement>('[data-share-session]')];
const sheet = () => document.querySelector('[role="dialog"][aria-label="发到哪个会话？"]');
const composer = (index = 0) => document.querySelectorAll<HTMLTextAreaElement>('[data-terminal-composer]')[index];
const until = (check: () => void) => vi.waitFor(async () => { await settle(0); check(); }, { timeout: 5000 });
const receive = (text: string) => act(async () => bridge.emit(text));

async function boot() {
  await act(async () => root.render(<MobileApp />));
  await connect();
}
async function connect() {
  await act(async () => {
    socket().open();
    socket().emit({ type: 'whoami', role: 'user', username: 'alice' });
    socket().emit({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/work' }] });
    socket().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [
      { sessionId: 'notes', cwd: '/work/notes', tool: 'claude', mtime: new Date(1000).toISOString() },
      { sessionId: 'site', cwd: '/work/site', tool: 'claude', mtime: new Date(2000).toISOString() },
    ] });
  });
  await settle();
}
/** 发往会话的按键，解码后连起来 */
const typed = () => socket().sent.filter(m => m.type === 'terminal_input').map(m => new TextDecoder().decode(Uint8Array.from(atob(m.data), c => c.charCodeAt(0)))).join('');

test('冷启动时就分享：登录进来、有了会话才挑；文字进输入框，文件上传后挂在它上面，什么都不发，等用户自己发', async () => {
  const photo = Uint8Array.from({ length: 2500 }, (_, i) => i % 256);
  app.chunkBytes = 1000;   // 真 app 一块 1 MiB；这里让一个文件也要分三次
  await receive(app.share('share-1', [
    { kind: 'text', name: 'note.txt', mime: 'text/plain', text: '看看这个\nhttps://example.com' },
    { kind: 'file', name: 'photo.jpg', mime: 'image/jpeg', bytes: photo },
  ]));
  await act(async () => root.render(<MobileApp />));
  await until(() => expect(sheet()?.textContent).toContain('连接中'));   // 不说成「没有会话」
  await connect();
  await until(() => expect(rows()).toHaveLength(2));
  expect(rows()[0].textContent).toContain('site');   // 最近动过的在前
  expect(sheet()!.textContent).toContain('photo.jpg');
  expect(app.payloads('share.read')).toEqual([]);     // 挑好之前不读

  await click(rows()[1]);
  await until(() => expect(composer()?.value).toBe('看看这个\nhttps://example.com'));
  expect(sheet()).toBeNull();
  expect(app.payloads('share.read').map(p => p.offset)).toEqual([0, 1000, 2000]);
  expect(app.pendingShares()).toEqual([]);
  await until(() => expect(socket().sent.some(m => m.type === 'upload_file')).toBe(true));
  const upload = socket().sent.find(m => m.type === 'upload_file')!;
  expect(upload).toMatchObject({ machineId: 'workbox', sessionId: 'notes', name: 'photo.jpg' });
  expect(Uint8Array.from(atob(upload.data), c => c.charCodeAt(0))).toEqual(photo);
  act(() => socket().emit({ type: 'file_uploaded', uploadId: upload.uploadId, path: '/tmp/up load/photo.jpg' }));
  await until(() => expect(document.querySelector('[role=listitem][data-status=ready]')?.textContent).toContain('photo.jpg'));
  expect([typed(), composer().value]).toEqual(['', '看看这个\nhttps://example.com']);
});

test('分享给开着的会话：接在草稿的光标处；断线时等连上再放', async () => {
  localStorage.setItem(MOBILE_OPEN_KEY, JSON.stringify([{ machineId: 'workbox', sessionId: 'notes' }]));
  await boot();
  await until(() => expect(composer()).toBeTruthy());
  await act(async () => { composer().value = '修一下 '; composer().dispatchEvent(new Event('input', { bubbles: true })); composer().setSelectionRange(4, 4); });
  await receive(app.share('share-2', [{ kind: 'text', name: 'a.txt', mime: 'text/plain', text: 'issue 12' }]));
  await until(() => expect(rows()).toHaveLength(2));
  await act(async () => { (socket() as unknown as WebSocket).onclose!({ code: 1006, reason: '' } as CloseEvent); });
  await click(rows().find(row => row.textContent!.includes('notes'))!);
  await settle();
  expect(composer().value).toBe('修一下 ');
  await until(() => expect(FakeWebSocket.instances).toHaveLength(2));
  await connect();
  await until(() => expect(composer().value).toBe('修一下 issue 12'));
  await settle(100);
  expect(composer().value).toBe('修一下 issue 12');
  expect(typed()).toBe('');
});

test('关掉面板（按钮或返回键）：内容不要了，告诉 app 删掉；排着队的下一次分享接着问', async () => {
  await boot();
  await receive(app.share('share-3', [{ kind: 'text', name: 'a.txt', mime: 'text/plain', text: 'one' }]));
  const second = app.share('share-4', [{ kind: 'text', name: 'b.txt', mime: 'text/plain', text: 'two' }]);
  await receive(second);
  await receive(second);   // 重新 hello 之后 app 会再发一遍
  await until(() => expect(sheet()?.textContent).toContain('one'));
  await receive(app.event('back'));
  await until(() => expect(sheet()?.textContent).toContain('two'));
  expect(app.pendingShares()).toEqual(['share-4']);
  await click(document.querySelector('[role="dialog"] button[aria-label="关闭"]')!);
  await settle();
  expect(sheet()).toBeNull();
  expect(depth()).toBe(0);
  expect(app.payloads('share.done')).toEqual([{ id: 'share-3' }, { id: 'share-4' }]);
});

test('超过上传上限的文件不读，写明原因；只剩它时不用挑会话', async () => {
  await boot();
  const big = { length: MAX_UPLOAD_BYTES + 1 } as Uint8Array;   // 只报大小，读到它就会出错
  await receive(app.share('share-5', [{ kind: 'file', name: 'video.mp4', mime: 'video/mp4', bytes: big }]));
  await until(() => expect(sheet()?.textContent).toContain('20'));
  expect(rows()).toHaveLength(0);
  await click(document.querySelector('[role="dialog"] button[aria-label="关闭"]')!);
  await receive(app.share('share-6', [
    { kind: 'file', name: 'video.mp4', mime: 'video/mp4', bytes: big }, { kind: 'text', name: 'a.txt', mime: 'text/plain', text: 'only this' },
  ]));
  await until(() => expect(rows()).toHaveLength(2));
  await click(rows()[0]);
  await until(() => expect(composer()?.value).toBe('only this'));
  expect(app.payloads('share.read')).toEqual([]);
});

test('读不出来：说明原因，还能再选；内容没丢', async () => {
  await boot();
  app.refuse = 'share.read';
  await receive(app.share('share-7', [{ kind: 'file', name: 'a.txt', mime: 'text/plain', bytes: new Uint8Array([104, 105]) }]));
  await until(() => expect(rows()).toHaveLength(2));
  await click(rows()[0]);
  await until(() => expect(sheet()!.querySelector('[role="alert"]')?.textContent).toContain('没读到分享的内容'));
  expect(app.pendingShares()).toEqual(['share-7']);
  app.refuse = null;
  await click(rows()[0]);
  await until(() => expect(sheet()).toBeNull());
  expect(app.pendingShares()).toEqual([]);
});

describe('没放进终端的内容只属于当时的登录和那个标签', () => {
  /** 断着线把 text 分享给 notes：它等着终端连上 */
  async function shareOffline(id: string, text: string) {
    await receive(app.share(id, [{ kind: 'text', name: 'a.txt', mime: 'text/plain', text }]));
    await until(() => expect(rows()).toHaveLength(2));
    await act(async () => { (socket() as unknown as WebSocket).onclose!({ code: 1006, reason: '' } as CloseEvent); });
    await click(rows().find(row => row.textContent!.includes('notes'))!);
    await until(() => expect(app.pendingShares()).toEqual([]));
  }
  const reconnect = async (sockets: number) => {
    await until(() => expect(FakeWebSocket.instances).toHaveLength(sockets));
    await connect();
  };
  const button = (label: string) => [...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent) === label)!;
  /** 登录被撤销，页面不重新加载，换一个人登录 */
  async function switchTo(username: string) {
    const { tickets } = nativeApp!;
    await act(async () => { await tickets.signOut(tickets.loginId()); });
    expect(document.querySelector('input[type="password"]')).not.toBeNull();
    localStorage.clear();
    await act(async () => { await tickets.signIn(ticketFor(username)); });
    await connect();
  }

  test('换了人登录，打开同一个会话：看不到上一个人分享的', async () => {
    await boot();
    await shareOffline('share-8', 'for alice only');
    await switchTo('bob');
    await click(button('notes'));
    await until(() => expect(composer()).toBeTruthy());
    await settle(100);
    expect(composer().value).toBe('');
  });

  test('读到一半退出登录：不算交出去，下一次登录接着问', async () => {
    await boot();
    let release = () => {};
    const { request } = nativeApp!;
    nativeApp!.request = (async (type, payload) => {
      const result = await request(type, payload);
      if (type === 'share.read') await new Promise<void>(resolve => { release = resolve; });
      return result;
    }) as typeof request;
    await receive(app.share('share-9', [{ kind: 'file', name: 'a.txt', mime: 'text/plain', bytes: new Uint8Array([104, 105]) }]));
    await until(() => expect(rows()).toHaveLength(2));
    await click(rows()[0]);
    await until(() => expect(app.payloads('share.read')).toHaveLength(1));
    await switchTo('alice');
    await act(async () => { release(); });
    await settle();
    expect(app.pendingShares()).toEqual(['share-9']);
    await until(() => expect(rows()).toHaveLength(2));
    expect(rows()[0].disabled).toBe(false);
    await receive(app.event('back'));
    await until(() => expect(app.pendingShares()).toEqual([]));
  });

  test('没连上就把标签关了：以后再打开这个会话也不会冒出来', async () => {
    localStorage.setItem(MOBILE_OPEN_KEY, JSON.stringify([{ machineId: 'workbox', sessionId: 'site' }]));
    await boot();
    await shareOffline('share-10', 'changed my mind');
    await click(button('会话列表'));
    await click(button('notes').closest('.mobile-session-row')!.querySelector('[aria-label="关闭标签"]')!);
    await reconnect(2);
    await click(button('notes'));
    await settle(100);
    expect([...document.querySelectorAll<HTMLTextAreaElement>('[data-terminal-composer]')].map(el => el.value).join('')).toBe('');
  });
});

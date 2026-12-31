// 页面开在 Hare app 里：握手、登录票、外观、剪贴板、返回、换网。挂真的 MobileApp；
// app 那一头按 packages/mobile-contract 的契约核对每条消息（tests/support/native-bridge.ts）。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, type ContextType, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import MobileApp from '../src/mobile/MobileApp.jsx';
import { closeTop, depth, useBackLayer } from '../src/back-stack';
import { copyTextToClipboard, systemClipboard } from '../src/clipboard.js';
import { Docs } from '../src/docs/FolderDocsProvider';
import ExternalPage from '../src/docs/ExternalPage';
import { FolderDocumentHeader } from '../src/docs/FolderDocumentHeader';
import FeishuEmbed from '../src/FeishuEmbed';
import { feishuRequest } from '../src/feishu-client';
import { chooseLocale } from '../src/i18n';
import { MOBILE_OPEN_KEY } from '../src/machine-prefs.js';
import { HIDDEN_PAUSE_MS } from '../src/native/power';
import { HANDSHAKE_TIMEOUT_MS, startNative } from '../src/native/start';
import type { Request } from '../src/native/host';
import { createAppTickets } from '../src/native/ticket';
import { LOGIN_ID, readLoginId, readSessionToken, signIn, ticketKey } from '../src/session-ticket';
import { DARK, LIGHT } from '../src/theme.js';
import { FakeWebSocket, confirmDialogButton, installDashboardHost } from './support/dashboard-harness.js';
import { $, $$, must } from './support/dom';
import { StandInApp, installBridge, openInApp, ticketFor } from './support/native-bridge';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement, root: Root, restore: () => void, bridge: ReturnType<typeof installBridge> | undefined;
let requests: [string, string | undefined][], answers: Record<string, () => Response>;

beforeEach(() => {
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  localStorage.clear();
  sessionStorage.clear();
  requests = [];
  answers = {};
  restore = installDashboardHost({
    fetchImpl: async (url: string, init?: RequestInit) => {
      requests.push([url, (init?.headers as Record<string, string> | undefined)?.Authorization]);
      return answers[url]?.() ?? Response.json({}, { status: 404 });
    },
  });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  bridge?.remove();
  bridge = undefined;
  restore();
  act(() => chooseLocale('zh-CN'));
  vi.useRealTimers();
});

const settle = () => act(() => new Promise<void>(resolve => { setTimeout(resolve, 20); }));
const show = async (page: ReactElement) => { await act(async () => root.render(page)); await settle(); };
const click = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const button = (label: string) => [...document.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent) === label)!;
const loginShown = () => host.querySelector('input[type="password"]') !== null;
const stored = () => JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]);
/** 每一处网页存储里都没有票 */
const expectNothingStored = (...tickets: string[]) => { for (const ticket of tickets) expect(stored()).not.toContain(ticket); };
const socketTicket = () => new URL((FakeWebSocket.instances.at(-1) as FakeWebSocket).url).searchParams.get('token');

async function boot(app: StandInApp) {
  bridge = await openInApp(app);
  await show(<MobileApp />);
}
function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
async function signInAs(username: string) {
  await act(async () => {
    type(host.querySelector('input[name="username"]')!, username);
    type(host.querySelector('input[name="password"]')!, 'password');
  });
  await act(async () => { host.querySelector('form')!.requestSubmit(); });
  await settle();
}

describe.each(['android', 'ios'] as const)('登录票（%s）', platform => {
  test('登录写进 app，网页存储里没有；重新打开直接进去；续期、退出都让 app 知道', async () => {
    const app = new StandInApp(platform);
    const first = ticketFor('张三 alice', 'first'), renewed = ticketFor('张三 alice', 'renewed'), later = ticketFor('张三 alice', 'later');
    answers['/api/login'] = () => Response.json({ token: first });
    await boot(app);
    expect(loginShown()).toBe(true);
    await signInAs('张三 alice');
    expect(loginShown()).toBe(false);
    expect(app.ticket).toEqual({ token: first, username: '张三 alice' });
    expect(socketTicket()).toBe(first);
    const loginId = readLoginId();

    // 重新加载：页面内存没了，票从 hello 里来，启动时续期换一张
    act(() => root.unmount());
    root = createRoot(host);
    bridge!.remove();
    answers['/api/session/refresh'] = () => Response.json({ token: renewed });
    requests = [];
    await boot(app);
    expect(loginShown()).toBe(false);
    expect(requests).toContainEqual(['/api/session/refresh', `Bearer ${first}`]);
    expect(app.ticket).toEqual({ token: renewed, username: '张三 alice' });
    expect(readSessionToken()).toBe(renewed);
    expect(readLoginId()).toBe(loginId);   // 换票、重新加载都还是这次登录

    // 飞书请求用的是最新那张
    answers['/api/feishu'] = () => Response.json({});
    await feishuRequest();
    expect(requests).toContainEqual(['/api/feishu', `Bearer ${renewed}`]);

    // 掉线重连时换到的票也一样
    answers['/api/session/refresh'] = () => Response.json({ token: later });
    act(() => { (FakeWebSocket.instances.at(-1) as unknown as WebSocket).onclose!({ code: 4001, reason: '' } as CloseEvent); });
    await settle();
    expect(app.ticket!.token).toBe(later);

    await click(button('设置'));
    await act(() => vi.dynamicImportSettled());
    await click(button('退出登录'));
    await click(confirmDialogButton('confirm'));
    await settle();
    expect(loginShown()).toBe(true);
    expect(app.ticket).toBeNull();
    expect(app.payloads('ticket.clear')).toEqual([{ token: later }]);
    expectNothingStored(first, renewed, later);
    expect(app.problems).toEqual([]);
  });
});

test('登录被撤销（续期回 401）：app 里那张也删掉', async () => {
  const app = new StandInApp('android');
  app.ticket = { token: ticketFor('alice'), username: 'alice' };
  answers['/api/session/refresh'] = () => Response.json({ error: 'Invalid token' }, { status: 401 });
  await boot(app);
  expect(loginShown()).toBe(true);
  expect(app.ticket).toBeNull();
});

test('app 没删掉旧票：说出来；再登录成功，这句话就不留着', async () => {
  const app = new StandInApp('android');
  app.ticket = { token: ticketFor('alice'), username: 'alice' };
  app.refuse = 'ticket.clear';
  answers['/api/session/refresh'] = () => Response.json({ error: 'Invalid token' }, { status: 401 });
  await boot(app);
  expect(loginShown()).toBe(true);
  expect(host.querySelector('[role="alert"]')!.textContent).toContain('没删掉');

  const next = ticketFor('alice', 'next');
  answers['/api/login'] = () => Response.json({ token: next });
  answers['/api/session/refresh'] = () => Response.json({}, { status: 503 });   // 续期成功也会清掉它，这里不让它帮忙
  await signInAs('alice');
  expect(loginShown()).toBe(false);
  expect(app.ticket!.token).toBe(next);
  expect(host.textContent).not.toContain('没删掉');
});

test('app 存不进去：说明下次要重新登录，这次照常用，不改存进网页', async () => {
  const app = new StandInApp('android');
  app.refuse = 'ticket.set';
  const ticket = ticketFor('alice');
  answers['/api/login'] = () => Response.json({ token: ticket });
  await boot(app);
  await signInAs('alice');
  expect(loginShown()).toBe(false);
  expect(host.querySelector('[role="alert"]')!.textContent).toContain('下次打开要重新登录');
  expectNothingStored(ticket);
});

test('续期的票没存进去就退出：app 还留着的上一张也清掉', async () => {
  const app = new StandInApp('ios');
  const old = ticketFor('alice', 'old'), fresh = ticketFor('alice', 'fresh');
  app.ticket = { token: old, username: 'alice' };
  bridge = await openInApp(app);
  const { tickets } = (await import('../src/native/app')).nativeApp!;
  app.refuse = 'ticket.set';
  await expect(tickets.renew(tickets.loginId()!, fresh)).rejects.toThrow('下次打开要重新登录');
  await tickets.signOut(tickets.loginId());
  expect(app.ticket).toBeNull();
});

test('app 从没存下过票（现在的 app 一律答「不认识」）：退出后不说 app 里还留着', async () => {
  const app = new StandInApp('android');
  app.capabilities = [];
  answers['/api/login'] = () => Response.json({ token: ticketFor('alice') });
  await boot(app);
  await signInAs('alice');
  expect(host.querySelector('[role="alert"]')!.textContent).toContain('下次打开要重新登录');
  await openSettings();
  await click(button('退出登录'));
  await click(confirmDialogButton('confirm'));
  await settle();
  expect(loginShown()).toBe(true);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

test('退出时票还在往 app 里写：之后没写成也不再提，写成了就删掉', async () => {
  const replies: (() => void)[] = [];
  const app = new StandInApp('ios');
  const request = ((type: string, payload: object) => new Promise((resolve, reject) => {
    replies.push(() => {
      const reply = JSON.parse(app.answer(JSON.stringify({ v: 1, id: '1', type, payload })));
      if (reply.ok) resolve(reply.result);
      else reject(new Error(reply.error.code));
    });
  })) as Request;
  const tickets = createAppTickets(request, null);
  const answerAll = () => { for (const reply of replies.splice(0)) reply(); };

  const { capabilities } = app;
  app.capabilities = [];   // 写和删都答「不认识」
  const lost = Promise.all([tickets.signIn(ticketFor('alice', 'lost')), tickets.signOut(tickets.loginId())]);
  answerAll();
  await expect(lost).resolves.toBeTruthy();

  app.capabilities = capabilities;
  const kept = Promise.all([tickets.signIn(ticketFor('alice', 'kept')), tickets.signOut(tickets.loginId())]);
  answerAll();
  await kept;
  expect(app.payloads('ticket.set')).toHaveLength(2);
  expect(app.ticket).toBeNull();
  expect(app.problems).toEqual([]);
});

test('接桥之前的 app 在网页里存过票：打开就清掉，要重新登录', async () => {
  signIn('left-behind');
  expect(localStorage.getItem(ticketKey(readLoginId()!))).toBe('left-behind');
  await boot(new StandInApp('ios'));
  expect(loginShown()).toBe(true);
  expectNothingStored('left-behind');
  expect(localStorage.getItem(LOGIN_ID)).toBeNull();
});

describe('握手不成', () => {
  test('3 秒没应答：显示出错页，不进登录页，也不用网页里的票', async () => {
    vi.useFakeTimers();
    signIn('browser-ticket');
    window.hareNative = { onmessage: null, postMessage() {} };
    let failure: ReactElement | null | undefined;
    void startNative().then(result => { failure = result; });
    await vi.advanceTimersByTimeAsync(HANDSHAKE_TIMEOUT_MS - 1);
    expect(failure).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    delete window.hareNative;
    vi.useRealTimers();
    await show(failure!);
    expect(host.textContent).toContain('Hare app 没有应答');
    expect(button('重试')).toBeTruthy();
    expect(loginShown()).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(0);
  });

  test('app 当场拒绝（来源不对）：同一张出错页', async () => {
    window.webkit = { messageHandlers: { hareNative: { postMessage: () => Promise.reject(new Error('forbidden')) } } };
    await show((await startNative())!);
    delete window.webkit;
    expect(host.textContent).toContain('forbidden');
  });
});

test('外观：登录页就报，换深浅、换语言再报', async () => {
  const app = new StandInApp('android');
  await boot(app);
  expect(app.payloads('appearance').at(-1)).toEqual({ theme: 'dark', language: 'zh-CN', background: DARK.bgBase });
  await click([...host.querySelectorAll('.auth-tools button')].at(-1)!);
  await settle();
  expect(app.payloads('appearance').at(-1)).toEqual({ theme: 'light', language: 'zh-CN', background: LIGHT.bgBase });
  expect(host.querySelector('[data-status-bar]')).toBeNull();   // 状态栏的字色由 app 换，不用垫深底
  act(() => chooseLocale('en'));
  await settle();
  expect(app.payloads('appearance').at(-1)).toMatchObject({ theme: 'light', language: 'en' });
  expect(app.problems).toEqual([]);
});

test('剪贴板经 app 读写；app 不会时走浏览器原来的办法', async () => {
  const app = new StandInApp('ios');
  bridge = await openInApp(app);
  const copied = vi.fn();
  copyTextToClipboard('npm test', { onSuccess: copied });
  await vi.waitFor(() => expect(copied).toHaveBeenCalledOnce());
  expect(app.clipboard).toBe('npm test');
  expect(await systemClipboard().readText!()).toBe('npm test');
  app.capabilities = [];
  const failed = vi.fn();
  copyTextToClipboard('by hand', { onFailure: failed });   // jsdom 的 execCommand 不会复制
  await vi.waitFor(() => expect(failed).toHaveBeenCalledWith('by hand'));
});

test('app 没报会处理剪贴板：当场走浏览器原来的办法，不先问 app 一趟', async () => {
  const app = new StandInApp('android');
  app.capabilities = ['clipboard.read'];
  bridge = await openInApp(app);
  const execCommand = vi.fn(() => true);   // jsdom 没有它
  Object.assign(document, { execCommand });
  const copied = vi.fn();
  copyTextToClipboard('npm test', { onSuccess: copied });
  expect(execCommand).toHaveBeenCalledWith('copy');   // 只在点按的那一刻有效
  expect(copied).toHaveBeenCalledOnce();
  delete (document as { execCommand?: unknown }).execCommand;
  expect(app.payloads('clipboard.write')).toEqual([]);
  app.clipboard = 'from the app';
  expect(await systemClipboard().readText!()).toBe('from the app');
  bridge.remove();

  // https 页面上浏览器自己的剪贴板还在
  const writeText = vi.fn(async () => {}), readText = vi.fn(async () => 'from the browser');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText, readText } });
  app.capabilities = [];
  bridge = await openInApp(app);
  copyTextToClipboard('npm test');
  const read = await systemClipboard().readText!();
  delete (navigator as { clipboard?: unknown }).clipboard;
  expect(writeText).toHaveBeenCalledWith('npm test');
  expect(read).toBe('from the browser');
});

function Layer({ open, onClose }: { open: boolean; onClose: () => void }) {
  useBackLayer(open, onClose);
  return null;
}

test('返回：层数一变就报，一次换一层只报一回；app 按返回关掉最上面一层', async () => {
  const app = new StandInApp('android');
  bridge = await openInApp(app);
  await settle();
  expect(app.payloads('back.state')).toEqual([{ depth: 0 }]);
  const closed: string[] = [];
  const layers = (...open: string[]) => show(<>{open.map(name => <Layer key={name} open onClose={() => { closed.push(name); }} />)}</>);
  await layers('drawer');
  await layers('sheet');   // 换一层：撤一个登记一个
  await layers('sheet', 'confirm');
  expect(app.payloads('back.state')).toEqual([{ depth: 0 }, { depth: 1 }, { depth: 2 }]);
  bridge.emit(app.event('back'));
  expect(closed).toEqual(['confirm']);
  await layers();
  expect(depth()).toBe(0);
  expect(closeTop()).toBe(false);
  expect(app.payloads('back.state').at(-1)).toEqual({ depth: 0 });
});

test('换网：立刻换掉正在等退避的连接', async () => {
  const app = new StandInApp('android');
  app.ticket = { token: ticketFor('alice'), username: 'alice' };
  await boot(app);
  const socket = FakeWebSocket.instances.at(-1) as unknown as WebSocket & { open(): void };
  act(() => socket.open());
  act(() => { socket.onclose!({ code: 1006, reason: '' } as CloseEvent); });
  expect(FakeWebSocket.instances).toHaveLength(1);
  act(() => bridge!.emit(app.event('network')));
  expect(FakeWebSocket.instances).toHaveLength(2);
});

const connect = async (whoami: object = {}) => {
  const socket = FakeWebSocket.instances.at(-1) as FakeWebSocket;
  await act(async () => {
    socket.open();
    socket.emit({ type: 'whoami', role: 'user', username: 'alice', features: ['show/1'], ...whoami });
    socket.emit({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/work' }] });
    socket.emit({ type: 'active_sessions', machineId: 'workbox', sessions: ['notes', 'site'].map(sessionId => ({ sessionId, cwd: `/work/${sessionId}`, tool: 'claude', mtime: new Date().toISOString() })) });
  });
  await settle();
  return socket;
};
const signedIn = (platform: 'android' | 'ios' = 'android') => {
  const app = new StandInApp(platform);
  app.ticket = { token: ticketFor('alice'), username: 'alice' };
  return app;
};

test('正在看哪个会话：换标签、打开抽屉、切到后台、退出登录都告诉 app', async () => {
  const app = signedIn();
  localStorage.setItem(MOBILE_OPEN_KEY, JSON.stringify([{ machineId: 'workbox', sessionId: 'notes' }]));
  await boot(app);
  await connect();
  const seen = () => app.payloads('session.visible').at(-1);
  expect(seen()).toEqual({ machineId: 'workbox', sessionId: 'notes' });
  await click(button('会话列表'));
  expect(seen()).toBeNull();
  await click(button('site'));
  expect(seen()).toEqual({ machineId: 'workbox', sessionId: 'site' });
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(seen()).toBeNull();
  visibility.mockRestore();
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(seen()).toEqual({ machineId: 'workbox', sessionId: 'site' });
  act(() => root.unmount());
  root = createRoot(host);
  await settle();
  expect(seen()).toBeNull();
  expect(app.problems).toEqual([]);
});

test('服务器信息：relay 带了编号才报；没有入口清单就是空的', async () => {
  const app = signedIn();
  await boot(app);
  const socket = await connect();
  expect(app.payloads('server.info')).toEqual([]);
  act(() => socket.emit({ type: 'whoami', role: 'user', username: 'alice', features: ['show/1'], serverId: 'Zm9vYmFyYmF6cXV4' }));
  act(() => socket.emit({ type: 'whoami', role: 'user', username: 'alice', features: ['show/1'], serverId: 'Zm9vYmFyYmF6cXV4', entries: ['https://hare.example.com'] }));
  await settle();
  expect(app.payloads('server.info')).toEqual([
    { serverId: 'Zm9vYmFyYmF6cXV4', username: 'alice', features: ['show/1'], entries: [] },
    { serverId: 'Zm9vYmFyYmF6cXV4', username: 'alice', features: ['show/1'], entries: ['https://hare.example.com'] },
  ]);
  expect(app.problems).toEqual([]);
});

async function openSettings() {
  await click(button('设置'));
  await act(() => vi.dynamicImportSettled());
  await settle();
}

test('设置里的「切换服务器」：app 会处理才有', async () => {
  const app = signedIn('ios');
  await boot(app);
  await openSettings();
  await click(button('切换服务器'));
  expect(app.payloads('servers.open')).toEqual([{}]);

  act(() => root.unmount());
  root = createRoot(host);
  bridge!.remove();
  await boot(Object.assign(signedIn('ios'), { capabilities: ['ticket.set', 'ticket.clear'] }));
  await openSettings();
  expect(button('退出登录')).toBeTruthy();
  expect(button('切换服务器')).toBeUndefined();
});

describe('通知设置：不提网页推送和「添加到主屏幕」', () => {
  const settings = { vapidPublicKey: 'BEl6', kinds: { permission: true, done: true, ask: true }, feishu: null, devices: [{ endpoint: 'https://push.example.com/1' }] };
  const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15';
  beforeEach(() => {
    answers['/api/notify'] = () => Response.json(settings);
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(iphone);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  test('app 有自己的通知设置：按钮打开它', async () => {
    const app = signedIn('ios');
    await boot(app);
    await openSettings();
    await click(button('通知'));
    await click(button('打开 app 的通知设置'));
    expect(app.payloads('notifications.open')).toEqual([{}]);
    expect(document.body.textContent).not.toMatch(/主屏幕|https 地址|已开启的设备/);
    expect(document.body.textContent).toContain('飞书群机器人');
  });

  test('app 还不会发通知：不提这台设备；有别的地方能收到时才有「推哪几种」', async () => {
    const app = signedIn('ios');
    app.capabilities = app.capabilities.filter(type => type !== 'notifications.open');
    const feishu = { webhookTail: 'c-1234', signed: false, origin: location.origin };
    const nowhere = { ...settings, devices: [] };
    answers['/api/notify'] = () => Response.json(nowhere);
    answers['/api/notify/feishu'] = () => Response.json({ ...nowhere, feishu });
    await boot(app);
    await openSettings();
    await click(button('通知'));
    expect(document.body.textContent).not.toMatch(/系统通知|推哪几种|主屏幕|https 地址/);
    expect(button('打开 app 的通知设置')).toBeUndefined();
    expect(host.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);

    await act(async () => { type(host.querySelector('[aria-label="飞书 webhook"]')!, 'https://open.feishu.cn/open-apis/bot/v2/hook/abc-1234'); });
    await click($$(host, 'button').findLast(b => b.textContent === '保存')!);   // 「账号」页里也有一个
    await settle();
    expect(document.body.textContent).toContain('推哪几种');
    expect(host.querySelectorAll('input[type="checkbox"]')).toHaveLength(3);
  });

  test('app 还不会发通知，别的设备开着网页推送：「推哪几种」还在', async () => {
    const app = signedIn('ios');
    app.capabilities = app.capabilities.filter(type => type !== 'notifications.open');
    await boot(app);
    await openSettings();
    await click(button('通知'));
    expect(document.body.textContent).not.toMatch(/系统通知/);
    expect(host.querySelectorAll('input[type="checkbox"]')).toHaveLength(3);
  });
});

// App Store 要求能建账号的 app 也能在里面注销（docs/mobile-apps.md 第 7 节），所以只有 iOS 版不给
describe.each([['ios', false], ['android', true]] as const)('建账号的入口（%s）', (platform, given) => {
  test('登录页的「注册」', async () => {
    await boot(new StandInApp(platform));
    expect(loginShown()).toBe(true);
    expect(!!button('注册')).toBe(given);
    expect(host.textContent!.includes('请服务器的管理员添加')).toBe(!given);
  });

  test('管理员设置里的「添加用户」，和会跳到登录页的「新标签页」', async () => {
    await boot(signedIn(platform));
    const socket = await connect({ role: 'admin' });
    await openSettings();
    await click(button('管理'));
    expect(button('管理开发机')).toBeTruthy();
    expect(!!button('添加用户')).toBe(given);
    await click(button('关闭'));

    await click(button('会话操作'));
    await click($$(host, 'button').find(b => b.textContent!.includes('项目文档'))!);
    const sent = (type: string) => vi.waitFor(() => must(socket.sent.findLast((m: { type: string }) => m.type === type), type));
    const list = await sent('list_project_docs');
    await act(async () => socket.emit({ ...list, type: 'project_docs', root: list.cwd, git: true, capsHit: [], limits: {},
      docs: [{ path: 'README.md', kind: 'md', group: 'core', pinned: false, size: 9, mtime: 1, git: 'clean' }] }));
    await click(await vi.waitFor(() => $(host, '[data-doc-path="README.md"]')));
    const { target, requestId } = await sent('show_open');
    await act(async () => socket.emit({ type: 'show_result', requestId, presentationId: null, item: { target, title: 'README.md', kind: 'md', at: 1, pinned: false } }));
    const link = host.querySelector('.show-header a');
    expect($(host, '.show-header strong').textContent).toBe('README.md');
    expect(link?.getAttribute('href')?.startsWith('/?machine=workbox') ?? false).toBe(given);
  });

  test('项目页里也一样；别的网站照常能开', async () => {
    bridge = await openInApp(new StandInApp(platform));
    const header = (url: string) => <FolderDocumentHeader name="README.md" url={url} externalLabel="新标签页" onBack={() => {}} />;
    await show(header('/?machine=workbox&document=%2Fwork%2FREADME.md'));
    expect(!!host.querySelector('a')).toBe(given);
    await show(header('https://example.com/report'));
    expect($(host, 'a').getAttribute('href')).toBe('https://example.com/report');
    // 网页类的文档带着完整地址来
    await show(header(location.origin + '/'));
    expect(!!host.querySelector('a')).toBe(given);
    await show(header(location.origin + '/preview/token/index.html'));
    expect($(host, 'a').getAttribute('href')).toBe(location.origin + '/preview/token/index.html');
    await show(<ExternalPage url={location.origin + '/'} title="Hare" token="tok" />);
    expect(host.textContent).toContain('无法在面板中嵌入 Hare 自身页面');
    expect(!!host.querySelector('a')).toBe(given);
  });

  test('明文 http 上的飞书文档：「改用 HTTPS 打开」', async () => {
    bridge = await openInApp(new StandInApp(platform));
    const insecure = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    Object.defineProperty(window, 'isSecureContext', { configurable: true, value: false });
    await show(<Docs.Provider value={{ publicHttpsOrigin: 'https://hare.example.com' } as ContextType<typeof Docs>}>
      <FeishuEmbed session={{ machineId: 'workbox', sessionId: 'notes' }} name="plan" url="https://example.feishu.cn/docx/NodeExampleToken12345" token="tok" onBack={() => {}} />
    </Docs.Provider>);
    if (insecure) Object.defineProperty(window, 'isSecureContext', insecure);
    else delete (window as { isSecureContext?: boolean }).isSecureContext;
    const links = [...host.querySelectorAll('.feishu-embed-error a')].map(a => a.textContent);
    expect(links).toEqual(given ? ['改用 HTTPS 打开', '打开飞书文档'] : ['打开飞书文档']);
  });
});

test('切到后台一分钟：断开 relay；回到前台马上连上，会话和终端接着用', async () => {
  const app = signedIn();
  await boot(app);
  await connect();
  let visibility = 'visible';
  const spy = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility as DocumentVisibilityState);
  const see = (state: string) => act(async () => { visibility = state; document.dispatchEvent(new Event('visibilitychange')); });
  vi.useFakeTimers();
  await see('hidden');
  await act(async () => { await vi.advanceTimersByTimeAsync(HIDDEN_PAUSE_MS); });
  const old = FakeWebSocket.instances.at(-1) as FakeWebSocket;
  expect(old.readyState).toBe(FakeWebSocket.CLOSED);
  await act(async () => { await vi.advanceTimersByTimeAsync(3600_000); });
  expect(FakeWebSocket.instances).toHaveLength(1);
  await see('visible');
  vi.useRealTimers();
  expect(FakeWebSocket.instances).toHaveLength(2);
  spy.mockRestore();
  await connect();
  expect(button('notes')).toBeTruthy();
  expect(document.querySelector('.reconnect-banner')).toBeNull();
});

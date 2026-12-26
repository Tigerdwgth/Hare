// 续期在桌面版 / 手机版两个入口上的整条接线：App → useSessionRefresh → localStorage →
// Dashboard / MobileShell → WebSocket 重连。
//
// 这里要证明的是「换票之后、断线重连之后，连接用的是最新那张票」——
// 连接的 effect 只在登录态变化时重建，如果重连处闭包住了首次渲染的 token，
// 续期成功的设备掉一次线就会拿着旧票被 relay 以 4001 踢出登录。
//
// 替身只有宿主 API：WebSocket 构造器（jsdom 的会真去连网）和 fetch（按脚本回应），
// App / MobileApp / Dashboard / MobileShell / useRelay 全是真组件。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App.jsx';
import MobileApp from '../src/mobile/MobileApp.jsx';

import { LOGIN_ID, readLoginId, readSessionToken, ticketKey } from '../src/session-ticket';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

class FakeWebSocket extends window.EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    super();
    this.url = url;
    this.readyState = FakeWebSocket.OPEN;
    FakeWebSocket.instances.push(this);
  }

  send() {}

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code: 1000, reason: '' });
  }
}

/** /api/session/refresh 按脚本回应；其余接口（/api/me 等）一律 404，这些测试不关心。 */
function installFetch(steps) {
  const refreshAuths = [];
  globalThis.fetch = async (url, init) => {
    if (url !== '/api/session/refresh') return { ok: false, status: 404, json: async () => ({}) };
    refreshAuths.push(init.headers.Authorization);
    const step = steps[Math.min(refreshAuths.length - 1, steps.length - 1)];
    if (step === 'offline') throw new TypeError('Failed to fetch');
    if (step === '401') return { ok: false, status: 401, json: async () => ({ error: 'Invalid token' }) };
    return { ok: true, status: 200, json: async () => ({ token: step, username: 'u' }) };
  };
  return refreshAuths;
}

let host;
let root;
let origWebSocket;
let origFetch;

const tokenOf = (ws) => new URL(ws.url).searchParams.get('token');
const urls = () => FakeWebSocket.instances.map(tokenOf);
const loginFormShown = () => Boolean(host.querySelector('input[type="password"]'));

/** 推进假时钟并让 fetch / Promise 链跑完。 */
const advance = async (ms) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  localStorage.clear();
  localStorage.setItem('token', 'tok0');
  FakeWebSocket.instances = [];
  origWebSocket = globalThis.WebSocket;
  origFetch = globalThis.fetch;
  globalThis.WebSocket = FakeWebSocket;
  window.WebSocket = FakeWebSocket;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  globalThis.WebSocket = origWebSocket;
  window.WebSocket = origWebSocket;
  globalThis.fetch = origFetch;
  vi.useRealTimers();
});

describe.each([
  ['桌面版 App', App],
  ['手机版 MobileApp', MobileApp],
])('%s', (_name, Entry) => {
  const mount = async () => {
    await act(async () => { root.render(<Entry />); });
    await advance(0);
  };

  test('启动续期：新票写进 localStorage，连接不因换票而重建', async () => {
    const auths = installFetch(['tok1']);
    await mount();
    expect(auths).toEqual(['Bearer tok0']);
    expect(readSessionToken()).toBe('tok1');
    expect(urls()).toEqual(['tok0']);            // 只有首次那一条连接
  });

  test('换票之后掉线重连，用的是最新票而不是首次渲染时的旧票', async () => {
    installFetch(['tok1']);
    await mount();
    act(() => { FakeWebSocket.instances[0].onclose({ code: 1006, reason: '' }); });
    await advance(1000);
    expect(urls()).toEqual(['tok0', 'tok1']);
  });

  test('4001：续期换到新票 → 用新票重连，不登出', async () => {
    installFetch(['tok1', 'tok2']);
    await mount();
    act(() => { FakeWebSocket.instances[0].onclose({ code: 4001, reason: 'Unauthorized' }); });
    await advance(1000);
    expect(urls()).toEqual(['tok0', 'tok2']);
    expect(readSessionToken()).toBe('tok2');
    expect(loginFormShown()).toBe(false);
  });

  test('4001：续期被 401 拒绝 → 退出登录，清掉票，不再重连', async () => {
    installFetch(['tok1', '401']);
    await mount();
    act(() => { FakeWebSocket.instances[0].onclose({ code: 4001, reason: 'Unauthorized' }); });
    await advance(0);                            // 续期结果落地 → 登出 → 组件卸载（真实浏览器里是几毫秒内的事）
    await advance(60_000);
    expect(readSessionToken()).toBeNull();
    expect(loginFormShown()).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  test('握手被拒（新 relay 回 HTTP 401，浏览器只看到没连上就 1006）：续期换到新票 → 用新票重连', async () => {
    installFetch(['tok1', 'tok2']);
    await mount();
    act(() => { FakeWebSocket.instances[0].onclose({ code: 1006, reason: '' }); });
    await advance(1000);
    expect(urls()).toEqual(['tok0', 'tok2']);
    expect(loginFormShown()).toBe(false);
  });

  test('握手被拒、续期也被 401（票已被撤销）→ 退出登录，不再重连', async () => {
    installFetch(['tok1', '401']);
    await mount();
    act(() => { FakeWebSocket.instances[0].onclose({ code: 1006, reason: '' }); });
    await advance(0);
    await advance(60_000);
    expect(readSessionToken()).toBeNull();
    expect(loginFormShown()).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  test('连上过再断（1006）：不去续期，直接重连', async () => {
    const auths = installFetch(['tok1']);
    await mount();
    act(() => { FakeWebSocket.instances[0].onopen?.(); });
    act(() => { FakeWebSocket.instances[0].onclose({ code: 1006, reason: '' }); });
    await advance(1000);
    expect(auths).toHaveLength(1);              // 只有启动那一次续期
    expect(urls()).toEqual(['tok0', 'tok1']);
  });

  test('4001：续期时断网 → 不登出，按退避重连，票原样保留', async () => {
    installFetch(['tok1', 'offline']);
    await mount();
    act(() => { FakeWebSocket.instances[0].onclose({ code: 4001, reason: 'Unauthorized' }); });
    await advance(1000);
    expect(loginFormShown()).toBe(false);
    expect(readSessionToken()).toBe('tok1');
    expect(urls()).toEqual(['tok0', 'tok1']);
  });

  test('启动续期被 401（票已被撤销）→ 直接退出登录', async () => {
    installFetch(['401']);
    await mount();
    expect(readSessionToken()).toBeNull();
    expect(loginFormShown()).toBe(true);
  });

  test('启动续期断网 → 不登出，仍用现有票连接', async () => {
    installFetch(['offline']);
    await mount();
    expect(readSessionToken()).toBe('tok0');
    expect(loginFormShown()).toBe(false);
    expect(urls()).toEqual(['tok0']);
  });

  test('another page signing out unmounts the workspace while renewal is pending', async () => {
    let finish;
    globalThis.fetch = async url => url === '/api/session/refresh'
      ? new Promise(resolve => { finish = resolve; })
      : Response.json({ username: 'alice' });
    await mount();
    const previous = readLoginId();
    localStorage.removeItem(ticketKey(previous));
    localStorage.setItem(LOGIN_ID, '');
    act(() => window.dispatchEvent(new StorageEvent('storage', {
      storageArea: localStorage, key: LOGIN_ID, oldValue: previous, newValue: '',
    })));
    expect(loginFormShown()).toBe(true);
    expect(FakeWebSocket.instances[0].readyState).toBe(FakeWebSocket.CLOSED);
    await act(async () => finish(Response.json({ token: 'unused' })));
    expect(readSessionToken()).toBeNull();
  });

  test('a pending renewal ignores a changed storage snapshot before storage events arrive', async () => {
    let finish;
    globalThis.fetch = async url => url === '/api/session/refresh'
      ? new Promise(resolve => { finish = resolve; })
      : Response.json({ username: 'alice' });
    await mount();
    localStorage.setItem(ticketKey('next-login'), 'current');
    localStorage.setItem(LOGIN_ID, 'next-login');
    await act(async () => finish(Response.json({ token: 'obsolete' })));
    expect(readSessionToken()).toBe('current');
  });

  test('含 + / = 特殊字符的 token 在 WS URL 中正确编码', async () => {
    const special = 'tok+a/b=c';
    localStorage.setItem('token', special);
    installFetch([special]);
    await mount();
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(FakeWebSocket.instances[0].url).toContain('token=tok%2Ba%2Fb%3Dc');
    expect(tokenOf(FakeWebSocket.instances[0])).toBe(special);
  });

  test('退避等待期间触发 online / visibilitychange 立即取消退避并重连', async () => {
    installFetch(['tok1']);
    await mount();
    // 连续断线推高退避延迟（1s → 2s → 4s）
    act(() => { FakeWebSocket.instances[0].onclose({ code: 1006, reason: '' }); });
    await advance(1000);
    act(() => { FakeWebSocket.instances[1].onclose({ code: 1006, reason: '' }); });
    await advance(2000);
    act(() => { FakeWebSocket.instances[2].onclose({ code: 1006, reason: '' }); });
    expect(FakeWebSocket.instances).toHaveLength(3);

    // 还没到 4s：触发 online 应立刻重连并重置退避
    await advance(100);
    expect(FakeWebSocket.instances).toHaveLength(3);
    await act(async () => { window.dispatchEvent(new Event('online')); });
    expect(FakeWebSocket.instances).toHaveLength(4);

    // 再次断开：切回前台（visibilitychange）同样立即重连
    act(() => { FakeWebSocket.instances[3].onclose({ code: 1006, reason: '' }); });
    await advance(100);
    expect(FakeWebSocket.instances).toHaveLength(4);
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(FakeWebSocket.instances).toHaveLength(5);
  });

  describe('重连之后的会话列表', () => {
    const rows = () => [...host.querySelectorAll('.sess-item, .mobile-session-row')].map(row => /(main|notes)/.exec(row.textContent)[1]).sort();
    const away = () => [...host.querySelectorAll('.away-machine')].map(line => line.textContent);
    const search = text => act(async () => {
      const box = host.querySelector('input[type=search], input[role=searchbox], [data-session-search]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(box, text);
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const say = msg => act(async () => { FakeWebSocket.instances.at(-1).onmessage({ data: JSON.stringify(msg) }); });
    const machineList = (...ids) => ({ type: 'machine_list', machines: ids.map(machineId => ({ machineId, defaultWorkDir: '/w' })) });
    const online = (...ids) => say(machineList(...ids));
    const report = (machineId, sessionId) => say({ type: 'active_sessions', machineId, sessions: [{ sessionId, cwd: '/w/' + sessionId, tool: 'bash' }] });
    /** 两台开发机各有一个会话；断开，再连上，machine_list 里一台都还没有（relay 刚重启） */
    async function restartedRelay() {
      installFetch(['tok1']);
      await mount();
      await act(async () => { FakeWebSocket.instances[0].onopen(); });
      await online('workbox', 'laptop-a');
      await report('workbox', 'main');
      await report('laptop-a', 'notes');
      expect(rows()).toEqual(['main', 'notes']);
      act(() => { FakeWebSocket.instances[0].onclose({ code: 1012, reason: 'service restart' }); });
      await advance(60_000);
      expect(rows()).toEqual(['main', 'notes']);   // 断着的时候列表一直留着
      await act(async () => { window.dispatchEvent(new Event('online')); });   // 不等退避
      await act(async () => { FakeWebSocket.instances.at(-1).onopen(); });
      await online();
    }

    test('开发机还没回来时原来的行留着，回来报过之后照它说的', async () => {
      await restartedRelay();
      expect(rows()).toEqual(['main', 'notes']);
      await advance(3000);
      await online('workbox', 'laptop-a');
      expect(rows()).toEqual(['main', 'notes']);
      await say({ type: 'active_sessions', machineId: 'workbox', sessions: [] });
      expect(rows()).toEqual(['notes']);
    });

    test('连上了却一直不报会话的开发机，也只等五秒；报来了就都回来', async () => {
      await restartedRelay();
      await advance(1000);
      await online('workbox', 'laptop-a');
      await report('workbox', 'main');
      await advance(3900);
      expect(rows()).toEqual(['main', 'notes']);
      await advance(100);
      expect(rows()).toEqual(['main']);
      expect(away()).toEqual(['laptop-a · 正在连接会话']);
      await online('workbox', 'laptop-a');         // 别的消息带来的又一份，不等于报过
      expect(away()).toEqual(['laptop-a · 正在连接会话']);
      await report('laptop-a', 'notes');
      expect([rows(), away()]).toEqual([['main', 'notes'], []]);
    });

    test('报来会话之后紧跟着又一份 machine_list：不再开始等，行一直都在', async () => {
      await restartedRelay();
      const reports = ['main', 'notes'].map((sessionId, i) => ({ type: 'active_sessions', machineId: ['workbox', 'laptop-a'][i], sessions: [{ sessionId, cwd: '/w/' + sessionId, tool: 'bash' }] }));
      const machines = machineList('workbox', 'laptop-a');
      await act(async () => {                      // 几条消息之间页面来不及重画
        for (const msg of [machines, ...reports, machines]) FakeWebSocket.instances.at(-1).onmessage({ data: JSON.stringify(msg) });
      });
      await advance(60_000);
      expect([rows(), away()]).toEqual([['main', 'notes'], []]);
    });

    test('管理员移除了的开发机：会话当场摘掉，不说它只是不在线；移除时页面断着的，连回来也一样', async () => {
      await restartedRelay();
      await say({ ...machineList('laptop-a'), removed: ['workbox'] });
      expect([rows(), away()]).toEqual([['notes'], []]);
      await online();
      await advance(5000);
      expect(away()).toEqual(['laptop-a 不在线，它的会话暂时看不到']);
      await say({ ...machineList(), removed: ['workbox', 'laptop-a'] });
      expect(away()).toEqual([]);
    });

    test('五秒还没回来才摘掉；每台各算各的', async () => {
      await restartedRelay();
      await advance(3000);
      await online('laptop-a');
      await report('laptop-a', 'notes');
      await advance(1900);
      expect(rows()).toEqual(['main', 'notes']);
      expect(away()).toEqual([]);
      await advance(100);
      expect(rows()).toEqual(['notes']);
      expect(away()).toEqual(['workbox 不在线，它的会话暂时看不到']);
      await search('notes');
      expect([rows(), away()]).toEqual([['notes'], []]);
      await search('main');
      expect([rows(), away()]).toEqual([[], ['workbox 不在线，它的会话暂时看不到']]);
      await search('');
      await online();                              // 另一台这时才离开
      await advance(4900);
      expect(rows()).toEqual(['notes']);
      await advance(100);
      expect(rows()).toEqual([]);
      expect(away()).toHaveLength(2);
      await online('workbox');                     // 回来了，会话马上就到
      expect(away()).toEqual(['workbox · 正在连接会话', 'laptop-a 不在线，它的会话暂时看不到']);
    });
  });
});

// 终端直连在浏览器这一端：direct-terminal.ts（要票、连、订阅）、terminal-transport.ts（选通道、断了退回），
// 以及挂真 TerminalPanel 的接线（开终端带订阅号、敲键走直连、直连断了经 relay 重开）。
// relay 与开发机各用一个真 EventTarget 扮演，按协议自动回话；消息走真 MessageEvent。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import TerminalPanel from '../src/TerminalPanel.jsx';
import MobileTerminal from '../src/mobile/MobileTerminal.jsx';
import { BUSY_TIMEOUT_MS } from '../src/awaited-replies';
import { openDirectSession, usableDirectUrls, resetDirectLinks } from '../src/direct-terminal';
import { directUrlsOf } from '../src/direct-urls';
import { clearSignedInState } from '../src/machine-prefs';
import { createTerminalTransport, RETRY_DELAYS_MS } from '../src/terminal-transport';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// jsdom 没有布局，量不出终端格子：给一个固定尺寸，面板才会真的去打开
vi.mock('../src/terminal-io', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/terminal-io')>()),
  measureTerminalSize: () => ({ cols: 100, rows: 30 }),
}));

type Sent = Record<string, unknown> & { type: string };

class FakeSocket extends EventTarget {
  static OPEN = 1;
  readyState = 0;
  bufferedAmount = 0;
  sent: Sent[] = [];
  url: string;
  constructor(url = 'relay') { super(); this.url = url; }
  send(raw: string) { this.sent.push(JSON.parse(raw)); this.onSend?.(JSON.parse(raw)); }
  onSend?: (m: Sent) => void;
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
  receive(m: object) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(m) })); }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }
}

const URL_A = 'ws://100.64.0.7:41234/';
const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
/** 开发机每次重放之前先发的清屏（lib/terminal/zmx-client.mts） */
const CLEAR = '\x1bc';
/** zmx 的重放以光标的位置和样式结尾 */
const END = '\x1b[1;1H\x1b[0m\x1b[0 q';
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

/** relay：签票（或拒）。 */
function fakeRelay({ grant = true } = {}) {
  const relay = new FakeSocket('relay');
  relay.readyState = 1;
  relay.onSend = m => {
    if (m.type !== 'direct_ticket') return;
    queueMicrotask(() => relay.receive(grant
      ? { type: 'direct_ticket', requestId: m.requestId, machineId: m.machineId, sessionId: m.sessionId, subId: 'sub-1', ticket: 'T' }
      : { type: 'direct_ticket', requestId: m.requestId, code: 'session_forbidden' }));
  };
  return relay;
}

/** 开发机：连上就 open，收到 subscribe 就回 subscribed（或不回话）；pong = 回应用层 ping。 */
function fakeDaemon({ accept = true, reachable = true, pong = false } = {}) {
  const sockets: FakeSocket[] = [];
  const createSocket = (url: string) => {
    const s = new FakeSocket(url);
    sockets.push(s);
    if (reachable) queueMicrotask(() => s.open());
    else queueMicrotask(() => s.close());
    s.onSend = m => {
      if (m.type === 'subscribe' && accept) queueMicrotask(() => s.receive({ type: 'subscribed', subId: m.subId, sessionId: 'build' }));
      if (m.type === 'subscribe' && !accept) queueMicrotask(() => s.receive({ type: 'subscribe_error', subId: m.subId, code: 'ticket_invalid' }));
      if (m.type === 'ping' && pong) queueMicrotask(() => s.receive({ type: 'pong' }));
    };
    return s as unknown as WebSocket;
  };
  return { sockets, createSocket };
}

beforeEach(() => { resetDirectLinks(); localStorage.clear(); });

describe('direct-terminal.ts', () => {
  test('地址筛选：https 页面只用 wss；machine_list 里没有 direct 就是 undefined', () => {
    expect(usableDirectUrls([URL_A, 'wss://box.ts.net/'], 'https:')).toEqual(['wss://box.ts.net/']);
    expect(usableDirectUrls([URL_A], 'http:')).toEqual([URL_A]);
    expect(directUrlsOf([{ machineId: 'workbox', direct: { urls: [URL_A] } }, { machineId: 'gpubox1' }], 'workbox')).toEqual([URL_A]);
    expect(directUrlsOf([{ machineId: 'gpubox1' }], 'gpubox1')).toBeUndefined();
    expect(directUrlsOf(null, 'workbox')).toBeUndefined();
  });

  test('要票 → 连 → 订阅：拿到订阅；输入走直连；同一台机器的第二个终端复用同一条连接', async () => {
    const relay = fakeRelay();
    const daemon = fakeDaemon();
    const opts = { relayWs: relay as unknown as WebSocket, machineId: 'workbox', urls: [URL_A], pageProtocol: 'http:', createSocket: daemon.createSocket };
    const s1 = await openDirectSession({ ...opts, sessionId: 'build' });
    expect(s1?.subId).toBe('sub-1');
    expect(relay.sent[0]).toMatchObject({ type: 'direct_ticket', machineId: 'workbox', sessionId: 'build' });
    expect(daemon.sockets[0].sent[0]).toEqual({ type: 'subscribe', subId: 'sub-1', ticket: 'T' });
    expect(s1!.send('AAA')).toBe(true);
    expect(daemon.sockets[0].sent.at(-1)).toEqual({ type: 'terminal_input', subId: 'sub-1', data: 'AAA' });
    await openDirectSession({ ...opts, sessionId: 'other' });
    expect(daemon.sockets).toHaveLength(1);
  });

  test('票被拒 / 开发机不认票：返回 null（调用方走 relay）', async () => {
    const daemon = fakeDaemon();
    const base = { machineId: 'workbox', sessionId: 'build', urls: [URL_A], pageProtocol: 'http:', createSocket: daemon.createSocket };
    expect(await openDirectSession({ ...base, relayWs: fakeRelay({ grant: false }) as unknown as WebSocket })).toBeNull();
    const rejecting = fakeDaemon({ accept: false });
    expect(await openDirectSession({ ...base, relayWs: fakeRelay() as unknown as WebSocket, createSocket: rejecting.createSocket })).toBeNull();
  });

  describe('连不上的地址', () => {
    const base = { machineId: 'workbox', sessionId: 'build', urls: [URL_A], pageProtocol: 'http:' };
    const tickets = (relay: FakeSocket) => relay.sent.filter(m => m.type === 'direct_ticket').length;
    async function fail(url = URL_A) {
      const relay = fakeRelay();
      expect(await openDirectSession({ ...base, urls: [url], relayWs: relay as unknown as WebSocket, createSocket: fakeDaemon({ reachable: false }).createSocket })).toBeNull();
      return relay;
    }
    const reopen = (open = openDirectSession, relay = fakeRelay(), options = {}) =>
      open({ ...base, relayWs: relay as unknown as WebSocket, createSocket: fakeDaemon().createSocket, ...options }).then(session => [tickets(relay), session?.subId]);

    test('之后打开终端都跳过它：不要票、不等，刷新页面之后也一样', async () => {
      expect(tickets(await fail())).toBe(1);
      expect(await reopen()).toEqual([0, undefined]);
      vi.resetModules();   // 新的页面
      expect(await reopen((await import('../src/direct-terminal')).openDirectSession)).toEqual([0, undefined]);
    });

    test('后台重试照样试它，试成之后打开终端又直接走它', async () => {
      await fail();
      expect(await reopen(openDirectSession, fakeRelay(), { retrying: true })).toEqual([1, 'sub-1']);
      expect(await reopen()).toEqual([1, 'sub-1']);
    });

    test('接受连接却不回话的也跳过；票被拒的不算', async () => {
      vi.useFakeTimers();
      const silent = openDirectSession({ ...base, relayWs: fakeRelay() as unknown as WebSocket, createSocket: url => { const s = new FakeSocket(url); queueMicrotask(() => s.open()); return s as unknown as WebSocket; } });
      await vi.advanceTimersByTimeAsync(1500);
      expect(await silent).toBeNull();
      vi.useRealTimers();
      expect(await reopen()).toEqual([0, undefined]);
      const other = 'ws://100.64.0.7:52000/';
      expect(await reopen(openDirectSession, fakeRelay(), { urls: [other], createSocket: fakeDaemon({ accept: false }).createSocket })).toEqual([1, undefined]);
      resetDirectLinks();   // 不复用刚才那条连接
      expect(await reopen(openDirectSession, fakeRelay(), { urls: [other] })).toEqual([1, 'sub-1']);
    });

    test('还有别的地址时直接用那个', async () => {
      await fail();
      const daemon = fakeDaemon(), other = 'ws://100.64.0.7:52000/';
      expect(await reopen(openDirectSession, fakeRelay(), { urls: [URL_A, other], createSocket: daemon.createSocket })).toEqual([1, 'sub-1']);
      expect(daemon.sockets.map(s => s.url)).toEqual([other, URL_A]);
    });

    test('用着别的地址时，连不上过的那个在后台试一次：有回话下次打开就用它，连上了不回话还是跳过', async () => {
      const other = 'ws://100.64.0.7:52000/', urls = [URL_A, other];
      const firstUsed = async (pong: boolean) => {
        const daemon = fakeDaemon({ pong });
        await reopen(openDirectSession, fakeRelay(), { urls, createSocket: daemon.createSocket });
        await vi.advanceTimersByTimeAsync(1500);
        resetDirectLinks();   // 下次打开重新连
        return daemon.sockets[0].url;
      };
      await fail();
      vi.useFakeTimers();
      expect(await firstUsed(false)).toBe(other);
      expect(await firstUsed(true)).toBe(other);
      expect(await firstUsed(true)).toBe(URL_A);
      vi.useRealTimers();
    });

    test('浏览器自己断网时连不上，不怪这个地址', async () => {
      vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      await fail();
      vi.restoreAllMocks();
      expect(await reopen()).toEqual([1, 'sub-1']);
    });

    test('退出登录就忘掉；只留最近二十个（每次重启都换端口，不能一直攒着）', async () => {
      await fail();
      clearSignedInState();
      expect(await reopen()).toEqual([1, 'sub-1']);
      await fail('ws://100.64.0.7:1/');
      for (let port = 2; port <= 21; port++) await fail(`ws://100.64.0.7:${port}/`);
      expect(await reopen(openDirectSession, fakeRelay(), { urls: ['ws://100.64.0.7:1/'] })).toEqual([1, 'sub-1']);
      expect(await reopen(openDirectSession, fakeRelay(), { urls: ['ws://100.64.0.7:21/'] })).toEqual([0, undefined]);
    });

    test('浏览器存储满了：照常经 relay 打开', async () => {
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError'); });
      await fail();
      vi.restoreAllMocks();
      expect(await reopen()).toEqual([1, 'sub-1']);
    });
  });

  test('开发机收回订阅（direct_closed）或连接断了：onClosed 各触发一次；主动 close 不触发、发 unsubscribe', async () => {
    const relay = fakeRelay();
    const daemon = fakeDaemon();
    const opts = { relayWs: relay as unknown as WebSocket, machineId: 'workbox', urls: [URL_A], pageProtocol: 'http:', createSocket: daemon.createSocket };
    const s = (await openDirectSession({ ...opts, sessionId: 'build' }))!;
    const lost = vi.fn();
    s.onClosed(lost);
    daemon.sockets[0].receive({ type: 'direct_closed', subId: 'other-sub' });
    expect(lost).not.toHaveBeenCalled();
    daemon.sockets[0].receive({ type: 'direct_closed', subId: 'sub-1' });
    expect(lost).toHaveBeenCalledTimes(1);
    expect(s.send('x')).toBe(false);

    const s2 = (await openDirectSession({ ...opts, sessionId: 'build' }))!;
    const lost2 = vi.fn();
    s2.onClosed(lost2);
    s2.close();
    expect(daemon.sockets[0].sent.at(-1)).toEqual({ type: 'unsubscribe', subId: 'sub-1' });
    daemon.sockets[0].close();
    expect(lost2).not.toHaveBeenCalled();
  });
});

describe('换网络：死连接要尽快认出来', () => {
  afterEach(() => { vi.useRealTimers(); });

  test('连着时每 3 秒发 ping；收不到任何回话超过 7 秒就认定断了，订阅退回（不等 TCP 自己报断）', async () => {
    vi.useFakeTimers();
    const relay = fakeRelay();
    const daemon = fakeDaemon();
    const s = (await openDirectSession({ relayWs: relay as unknown as WebSocket, machineId: 'workbox', sessionId: 'build', urls: [URL_A], pageProtocol: 'http:', createSocket: daemon.createSocket }))!;
    const lost = vi.fn();
    s.onClosed(lost);
    const sock = daemon.sockets[0];
    vi.advanceTimersByTime(3000);
    expect(sock.sent.at(-1)).toEqual({ type: 'ping' });
    sock.receive({ type: 'pong' });
    vi.advanceTimersByTime(6000);
    expect(lost).not.toHaveBeenCalled();
    vi.advanceTimersByTime(6000);   // 换了 Wi-Fi：再也没有回话
    expect(lost).toHaveBeenCalledTimes(1);
    expect(s.send('x')).toBe(false);
    expect(sock.readyState).toBe(3);
  });

  test('后台标签页的定时器被拖到一分钟一次：两次 tick 之间没收到东西不算断，只按发出的 ping 多久没回来判', async () => {
    vi.useFakeTimers();
    const relay = fakeRelay();
    const daemon = fakeDaemon();
    const s = (await openDirectSession({ relayWs: relay as unknown as WebSocket, machineId: 'workbox', sessionId: 'build', urls: [URL_A], pageProtocol: 'http:', createSocket: daemon.createSocket }))!;
    const lost = vi.fn();
    s.onClosed(lost);
    const sock = daemon.sockets[0];
    const pings = () => sock.sent.filter(m => m.type === 'ping').length;
    // 标签页藏起来一分钟，这期间 tick 一次也没跑（浏览器节流），连接上也没有输出
    vi.setSystemTime(Date.now() + 57_000);
    vi.advanceTimersByTime(3000);
    expect(lost).not.toHaveBeenCalled();
    expect(pings()).toBe(1);
    sock.receive({ type: 'pong' });
    vi.setSystemTime(Date.now() + 57_000);
    vi.advanceTimersByTime(3000);
    expect(lost).not.toHaveBeenCalled();
    expect(pings()).toBe(2);
    // 这次 ping 发出去再也没回：下一个（被拖了一分钟的）tick 认定断了
    vi.setSystemTime(Date.now() + 57_000);
    vi.advanceTimersByTime(3000);
    expect(lost).toHaveBeenCalledTimes(1);
  });

  test('浏览器报离线：所有直连立刻作废', async () => {
    const relay = fakeRelay();
    const daemon = fakeDaemon();
    const s = (await openDirectSession({ relayWs: relay as unknown as WebSocket, machineId: 'workbox', sessionId: 'build', urls: [URL_A], pageProtocol: 'http:', createSocket: daemon.createSocket }))!;
    const lost = vi.fn();
    s.onClosed(lost);
    window.dispatchEvent(new Event('offline'));
    expect(lost).toHaveBeenCalledTimes(1);
    // 恢复联网后下一次打开重新建连（离线不记成地址失败）
    const again = await openDirectSession({ relayWs: relay as unknown as WebSocket, machineId: 'workbox', sessionId: 'build', urls: [URL_A], pageProtocol: 'http:', createSocket: daemon.createSocket });
    expect(again?.subId).toBe('sub-1');
    expect(daemon.sockets).toHaveLength(2);
  });
});

describe('直连上的一行送到没有', () => {
  async function connect() {
    const daemon = fakeDaemon();
    const session = (await openDirectSession({ relayWs: fakeRelay() as unknown as WebSocket, machineId: 'workbox', sessionId: 'build', urls: [URL_A], pageProtocol: 'http:', createSocket: daemon.createSocket }))!;
    const seen: string[] = [];
    return { session, sock: daemon.sockets[0], seen, line: (name: string) => session.send('AAA', outcome => seen.push(`${name} ${outcome}`)) };
  }

  test('行后面跟一个 ping；只有它的 pong 算数，程序的输出不算', async () => {
    const { sock, seen, line } = await connect();
    line('一');
    line('二');
    expect(sock.sent.slice(-4).map(m => m.type)).toEqual(['terminal_input', 'ping', 'terminal_input', 'ping']);
    sock.receive({ type: 'pty_data', data: '' });
    expect(seen).toEqual([]);
    sock.receive({ type: 'pong' });
    expect(seen).toEqual(['一 answered']);
    sock.receive({ type: 'pong' });
    expect(seen).toEqual(['一 answered', '二 answered']);
  });

  test('连接先断了，或者 relay 先收回了订阅：没送到，只说一次', async () => {
    const cut = await connect();
    cut.line('断');
    cut.sock.close();
    expect(cut.seen).toEqual(['断 lost']);
    const revoked = await connect();
    revoked.line('收回');
    revoked.sock.receive({ type: 'direct_closed', subId: 'sub-1' });
    revoked.sock.receive({ type: 'pong' });
    expect(revoked.seen).toEqual(['收回 lost']);
  });

  test('一大段文字后面的 pong 可以来得晚：慢网络发得完；之后的行照旧 7 秒', async () => {
    vi.useFakeTimers();
    const { sock, seen, line } = await connect();
    sock.bufferedAmount = 500_000;
    line('长');
    sock.bufferedAmount = 0;   // 交给系统了，还在路上
    await vi.advanceTimersByTimeAsync(BUSY_TIMEOUT_MS + 60_000);
    expect(seen).toEqual([]);
    sock.receive({ type: 'pong' });
    line('短');
    await vi.advanceTimersByTimeAsync(12_000);
    expect(seen).toEqual(['长 answered', '短 lost']);
    vi.useRealTimers();
  });

  test('一大段文字发进断了的连接：过了慢网络要用的时间就放回来', async () => {
    vi.useFakeTimers();
    const { sock, seen, line } = await connect();
    sock.bufferedAmount = 500_000;
    line('长');
    await vi.advanceTimersByTimeAsync(BUSY_TIMEOUT_MS + 70_000);
    expect(seen).toEqual(['长 lost']);
    vi.useRealTimers();
  });

  test('面板自己退订（relay 重连）时连接还在，照旧等 pong', async () => {
    const { session, sock, seen, line } = await connect();
    line('一');
    session.close();
    expect(seen).toEqual([]);
    sock.receive({ type: 'pong' });
    expect(seen).toEqual(['一 answered']);
  });
});

describe('terminal-transport.ts：掉回 relay 之后自己升回直连', () => {
  afterEach(() => { vi.useRealTimers(); });

  function transportOn(relay: FakeSocket, d: ReturnType<typeof fakeDaemon>, urls: () => string[] | undefined) {
    function DaemonSocket(url: string) { return d.createSocket(url); }
    vi.stubGlobal('WebSocket', Object.assign(DaemonSocket, { OPEN: 1, CONNECTING: 0, CLOSING: 2, CLOSED: 3 }));
    const sent: { direct?: string }[] = [];
    const send = (extra: { direct?: string }) => { sent.push(extra); };
    const t = createTerminalTransport({
      machineId: 'workbox', sessionId: 'build',
      getRelayWs: () => relay as unknown as WebSocket,
      getTerm: () => null,
      getDirectUrls: urls,
      onDirectLost: () => { t.open(send, { relayOnly: true }); },
      retryDirect: () => { t.open(send, { upgradeOnly: true }); },
    });
    return { t, sent, send };
  }

  test('直连断了经 relay 重开；10 秒后再试，成了就带订阅号重新打开、按键改走直连', async () => {
    vi.useFakeTimers();
    const relay = fakeRelay();
    const d = fakeDaemon({ pong: true });
    const { t, sent, send } = transportOn(relay, d, () => [URL_A]);
    t.open(send);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([{ direct: 'sub-1' }]);
    d.sockets[0].close();                       // daemon 重启
    expect(sent).toEqual([{ direct: 'sub-1' }, {}]);
    expect(t.isDirect()).toBe(false);
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0] - 1);
    expect(sent).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual([{ direct: 'sub-1' }, {}, { direct: 'sub-1' }]);
    expect(t.isDirect()).toBe(true);
    t.sendInput('eA==');
    expect(d.sockets[1].sent.at(-1)).toEqual({ type: 'terminal_input', subId: 'sub-1', data: 'eA==' });
    // 直连上了就不再试
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS.at(-1)! * 2);
    expect(sent).toHaveLength(3);
    vi.unstubAllGlobals();
  });

  test('试不成什么也不发（不多一次经 relay 的重开），间隔翻倍；reset 之后不再试', async () => {
    vi.useFakeTimers();
    const relay = fakeRelay();
    const d = fakeDaemon({ accept: false });
    const { t, sent, send } = transportOn(relay, d, () => [URL_A]);
    t.open(send);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([{}]);
    const tickets = () => relay.sent.filter(m => m.type === 'direct_ticket').length;
    expect(tickets()).toBe(1);
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[0]);
    expect(tickets()).toBe(2);
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS[1] - 1);
    expect(tickets()).toBe(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(tickets()).toBe(3);
    expect(sent).toEqual([{}]);
    t.reset();
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS.at(-1)! * 2);
    expect(tickets()).toBe(3);
    vi.unstubAllGlobals();
  });

  test('开发机没报直连地址就不试；kick（地址变了 / 面板重新可见）立刻试一次', async () => {
    vi.useFakeTimers();
    const relay = fakeRelay();
    const d = fakeDaemon();
    let urls: string[] | undefined;
    const { t, sent, send } = transportOn(relay, d, () => urls);
    t.open(send);
    await vi.advanceTimersByTimeAsync(RETRY_DELAYS_MS.at(-1)! * 2);
    expect(sent).toEqual([{}]);
    expect(relay.sent.some(m => m.type === 'direct_ticket')).toBe(false);
    urls = [URL_A];
    t.kick();
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([{}, { direct: 'sub-1' }]);
    vi.unstubAllGlobals();
  });

  test.each([
    ['网络恢复', () => window.dispatchEvent(new Event('online'))],
    ['页面回到前台', () => document.dispatchEvent(new Event('visibilitychange'))],
  ])('%s：连不上过的地址在后台马上试一次，试成就升上去；没在看的面板不试', async (_name, happen) => {
    vi.useFakeTimers();
    const relay = fakeRelay();
    let d = fakeDaemon({ reachable: false });
    const { t, sent, send } = transportOn(relay, { ...d, createSocket: url => d.createSocket(url) }, () => [URL_A]);
    t.open(send);
    await vi.advanceTimersByTimeAsync(0);
    t.reset();
    t.open(send);
    expect(sent).toEqual([{}]);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([{}, {}]);
    d = fakeDaemon({ pong: true });
    t.setVisible(false);
    happen();
    await vi.advanceTimersByTimeAsync(0);
    expect(d.sockets).toHaveLength(0);
    t.setVisible(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.at(-1)).toEqual({ direct: 'sub-1' });
    d.sockets[0].close();
    expect(sent.at(-1)).toEqual({});
    happen();
    expect(sent.at(-1)).toEqual({});
    await vi.advanceTimersByTimeAsync(0);
    expect(sent.at(-1)).toEqual({ direct: 'sub-1' });
    // 走着直连，或者面板已经收了：不再试
    happen();
    t.reset();
    happen();
    await vi.advanceTimersByTimeAsync(0);
    expect(d.sockets).toHaveLength(2);
    vi.unstubAllGlobals();
  });

  test('因为连不上过才走 relay 的：打开之后马上在后台试一次，好了就升上去；没好按 20、40 秒接着试', async () => {
    vi.useFakeTimers();
    const relay = fakeRelay();
    let d = fakeDaemon({ reachable: false });
    const { t, sent, send } = transportOn(relay, { ...d, createSocket: url => d.createSocket(url) }, () => [URL_A]);
    const reopen = async () => { t.reset(); d.sockets.length = sent.length = 0; t.open(send); await vi.advanceTimersByTimeAsync(0); };
    t.open(send);
    await vi.advanceTimersByTimeAsync(0);
    expect(d.sockets).toHaveLength(1);   // 刚刚才没连上，不马上再试
    await reopen();
    expect(sent).toEqual([{}]);
    expect(d.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(d.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(40_000);
    expect(d.sockets).toHaveLength(3);
    d = fakeDaemon();
    await reopen();
    expect(sent).toEqual([{}, { direct: 'sub-1' }]);
    await reopen();
    expect(sent).toEqual([{ direct: 'sub-1' }]);
    t.reset();
    vi.unstubAllGlobals();
  });

  test('还有一次打开在路上时不升级（不然会作废那次打开，终端没人开）', async () => {
    const relay = fakeRelay();
    const d = fakeDaemon();
    const { t, sent, send } = transportOn(relay, d, () => [URL_A]);
    expect(t.open(send)).toBe(true);           // 正在要票
    expect(t.open(send, { upgradeOnly: true })).toBe(false);
    await act(flush);
    expect(sent).toEqual([{ direct: 'sub-1' }]);
    vi.unstubAllGlobals();
  });
});

// ── 挂真 TerminalPanel ───────────────────────────────────

let host: HTMLDivElement;
let root: Root;
let daemon: ReturnType<typeof fakeDaemon>;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  daemon = fakeDaemon();
    // 面板里直连用的是全局 WebSocket（要能 new）：换成开发机替身
  function DaemonSocket(url: string) { return daemon.createSocket(url); }
  vi.stubGlobal('WebSocket', Object.assign(DaemonSocket, { OPEN: 1, CONNECTING: 0, CLOSING: 2, CLOSED: 3 }));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

async function mount(relay: FakeSocket, directUrls: string[] | undefined) {
  await act(async () => {
    root.render(<TerminalPanel machineId="workbox" sessionId="build" ws={relay} command={['claude']} directUrls={directUrls} />);
  });
  await act(flush);
  await act(flush);
}

const opens = (relay: FakeSocket) => relay.sent.filter(m => m.type === 'open_terminal');

describe('TerminalPanel 的直连接线', () => {
  test('开发机开了直连：先要票、订阅，再带着订阅号经 relay 打开；终端里敲的键走直连，relay 一条 terminal_input 也没有', async () => {
    const relay = fakeRelay();
    await mount(relay, [URL_A]);
    const [open] = opens(relay);
    expect(open).toMatchObject({ type: 'open_terminal', machineId: 'workbox', sessionId: 'build', direct: 'sub-1' });

    const input = host.querySelector('textarea[aria-label="终端输入框"]') as HTMLTextAreaElement;
    input.value = 'ls';
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    expect(daemon.sockets[0].sent.filter(m => m.type === 'terminal_input').map(m => m.data)).toEqual([b64('ls'), b64('\r')]);
    expect(relay.sent.some(m => m.type === 'terminal_input')).toBe(false);
  });

  test('直连断了：经 relay 再开一次（不带订阅号），之后敲的键走 relay', async () => {
    const relay = fakeRelay();
    await mount(relay, [URL_A]);
    expect(opens(relay)).toHaveLength(1);
    await act(async () => { daemon.sockets[0].close(); });
    const reopened = opens(relay);
    expect(reopened).toHaveLength(2);
    expect(reopened[1].direct).toBeUndefined();

    const input = host.querySelector('textarea[aria-label="终端输入框"]') as HTMLTextAreaElement;
    input.value = 'pwd';
    act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    expect(relay.sent.filter(m => m.type === 'terminal_input').map(m => m.data)).toEqual([b64('pwd'), b64('\r')]);
  });

  test('开发机重启换了直连端口：经 relay 开着的终端收到新地址马上升回直连', async () => {
    const relay = fakeRelay();
    await mount(relay, [URL_A]);
    await act(async () => { daemon.sockets[0].close(); });
    expect(opens(relay)).toHaveLength(2);
    expect(opens(relay)[1].direct).toBeUndefined();
    const URL_B = 'ws://100.64.0.7:52000/';
    await mount(relay, [URL_B]);
    await act(() => new Promise(resolve => setTimeout(resolve, 0)));   // kick 排的是 0 毫秒的定时器
    await act(flush);
    await act(flush);
    const all = opens(relay);
    expect(all).toHaveLength(3);
    expect(all[2]).toMatchObject({ type: 'open_terminal', direct: 'sub-1', cols: 100, rows: 30 });
    expect(daemon.sockets.at(-1)!.url).toBe(URL_B);
  });

  test('先经 relay 打开、随即升到直连：relay 那边还在路上的是上一次的重放，不再写进终端', async () => {
    const relay = fakeRelay();
    const shown = () => host.querySelector('.xterm-rows')!.textContent!.trim();
    const output = (socket: FakeSocket, text: string) => act(async () => {
      socket.receive({ type: 'pty_data', machineId: 'workbox', sessionId: 'build', data: b64(text) });
      await new Promise(resolve => setTimeout(resolve, 60));   // 按帧攒着写
    });
    await mount(relay, undefined);
    await output(relay, CLEAR + 'first half');
    expect(shown()).toBe('first half');
    await mount(relay, [URL_A]);
    await act(() => new Promise(resolve => setTimeout(resolve, 0)));
    await act(flush);
    await act(flush);
    expect(opens(relay).at(-1)).toMatchObject({ direct: 'sub-1' });
    await output(daemon.sockets[0], CLEAR + 'the whole of it' + END);
    expect(shown()).toBe('the whole of it');
    await output(relay, CLEAR + 'first');
    expect(shown()).toBe('the whole of it');
    await act(async () => { daemon.sockets[0].close(); });   // 直连断了，重新经 relay 打开：从这里起又算数
    await output(relay, CLEAR + 'over the relay again' + END);
    expect(shown()).toBe('over the relay again');
  });

  test('票被拒：照常经 relay 打开（不带订阅号），不连开发机', async () => {
    const relay = fakeRelay({ grant: false });
    await mount(relay, [URL_A]);
    expect(opens(relay)).toHaveLength(1);
    expect(opens(relay)[0].direct).toBeUndefined();
    expect(daemon.sockets).toHaveLength(0);
  });

  test('开发机没开直连：直接经 relay 打开，不要票', async () => {
    const relay = fakeRelay();
    await mount(relay, undefined);
    expect(relay.sent.some(m => m.type === 'direct_ticket')).toBe(false);
    expect(opens(relay)).toHaveLength(1);
  });

  test('卸载：退掉直连订阅', async () => {
    const relay = fakeRelay();
    await mount(relay, [URL_A]);
    act(() => root.unmount());
    expect(daemon.sockets[0].sent.at(-1)).toEqual({ type: 'unsubscribe', subId: 'sub-1' });
    root = createRoot(host);
  });
});

test('手机：等直连时整页切到了后台，打开之后马上撤销尺寸，回到前台再报', async () => {
  let visibility = 'visible';
  const spy = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility as DocumentVisibilityState);
  const show = (state: string) => { visibility = state; document.dispatchEvent(new Event('visibilitychange')); };
  const relay = fakeRelay();
  act(() => root.render(<MobileTerminal machineId="workbox" sessionId="build" ws={relay} command={['claude']} directUrls={[URL_A]} visible onClose={() => {}} />));
  expect(opens(relay)).toHaveLength(0);   // 还在要票
  act(() => show('hidden'));
  await act(flush);
  await act(flush);
  const sizes = () => relay.sent.map(m => m.type).filter(type => type !== 'direct_ticket');
  expect(sizes().slice(-2)).toEqual(['open_terminal', 'release_size']);
  act(() => show('visible'));
  await vi.waitFor(() => expect(relay.sent.at(-1)).toMatchObject({ type: 'terminal_resize', declare: true, cols: 100 }));
  spy.mockRestore();
});

test('手机：主动断开 relay（省电）后，直连也退订并在半分钟内关掉，不再有心跳', async () => {
  vi.useFakeTimers();
  const show = (ws: FakeSocket | null) => act(async () => {
    root.render(<MobileTerminal machineId="workbox" sessionId="build" ws={ws} command={['claude']} directUrls={[URL_A]} visible onClose={() => {}} />);
  });
  await show(fakeRelay());
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  const [direct] = daemon.sockets;
  expect(direct.readyState).toBe(FakeSocket.OPEN);
  await show(null);
  expect(direct.sent.at(-1)).toEqual({ type: 'unsubscribe', subId: 'sub-1' });
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(direct.readyState).toBe(3);
  const sent = direct.sent.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(600_000); });
  expect(daemon.sockets).toHaveLength(1);
  expect(direct.sent).toHaveLength(sent);
  vi.useRealTimers();
});

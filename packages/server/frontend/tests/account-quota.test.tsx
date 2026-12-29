import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import App from '../src/App';
import MobileApp from '../src/mobile/MobileApp';
import { chooseLocale } from '../src/i18n';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness';
import { $, $$, must } from './support/dom';
import { openSettings, settingOption, settingValue } from './support/settings';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement, root: Root, restore: () => void;
const minute = 60_000;
const data = () => {
  const now = Date.now();
  const window = (id: string, minutes: number, remainingPercent: number, label = '', resetsAt: number | null = now + 81 * minute) =>
    ({ id, label, minutes, remainingPercent, resetsAt });
  const base = { machines: ['workbox'], fetchedAt: now, errors: [] };
  return [
    { ...base, provider: 'claude', accountKey: 'alice', accountLabel: 'alice@example.com', plan: 'Max',
      machines: ['workbox', 'laptop-a'], fetchedAt: now - 16 * minute, windows: [
        window('five_hour', 300, 2), window('seven_day', 10080, 89), window('seven_day_sonnet', 10080, 19, 'Sonnet', null),
      ], errors: [{ machineId: 'laptop-a', code: 'expired', fetchedAt: now }] },
    { ...base, provider: 'opencode', accountKey: 'bob', accountLabel: 'bob', windows: [
      window('weekly', 10080, 50), window('monthly', 43200, 90),
    ] },
    { ...base, provider: 'opencode', accountKey: 'kai', accountLabel: 'kai', windows: [window('monthly', 43200, 65)] },
    { ...base, provider: 'agy', accountKey: 'alice', accountLabel: 'alice', windows: [
      window('gemini-weekly', 10080, 100, 'Gemini Models', null), window('third-weekly', 10080, 55, 'Claude and GPT models'),
    ] },
    { ...base, provider: 'codex', accountKey: 'bob', accountLabel: 'bob', windows: [window('primary', 10080, 20)],
      credits: { hasCredits: true, unlimited: false, balance: '12.75' } },
  ];
};
const socket = () => must(FakeWebSocket.instances.at(-1), 'browser socket');
// 浮条本体是按需加载的分块：等 act 把 lazy 解析和随后的渲染都冲刷完
const push = async (accounts: ReturnType<typeof data>) => { await act(async () => { socket().emit({ type: 'account_quota', accounts }); }); };
const refresh = { type: 'account_quota_refresh' };
const refreshes = () => socket().sent.filter((msg: { type: string }) => msg.type === refresh.type);
function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: state });
  act(() => { document.dispatchEvent(new Event('visibilitychange')); });
}
async function start(mobile = false) {
  await act(async () => { root.render(mobile ? <MobileApp/> : <App/>); });
  act(() => socket().open());
  act(() => chooseLocale('en'));
}
const click = (el: HTMLElement) => act(() => el.click());

// 先把按需加载的浮条分块载入，之后每个用例里 lazy 都能在一次 act 里解析完
beforeAll(async () => { await import('../src/AccountQuotaFloat'); });
beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('token', 'alice');
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  restore = installDashboardHost();
});
afterEach(() => {
  act(() => root.unmount());
  Reflect.deleteProperty(document, 'visibilityState');
  vi.useRealTimers();
  restore();
  host.remove();
  chooseLocale('zh-CN');
});

test.each([['desktop', false], ['mobile', true]] as const)(
  '%s shows the lowest weekly balance, uses the longest fallback, and hides an empty report', async (_view, mobile) => {
    await start(mobile);
    expect(host.querySelector('.quota-strip')).toBeNull();
    await push(data());
    const segments = $$(host, '.quota-segment');
    expect(segments).toHaveLength(5);
    expect(segments[0].textContent).toContain('19%');
    expect(segments[0].dataset.level).toBe('danger');
    expect(segments[2].textContent).toContain('Monthly');
    expect(segments[2].dataset.level).toBe('normal');
    expect(segments.filter(el => el.dataset.level === 'warning')).toHaveLength(2);
    const strip = $(host, '.quota-strip', HTMLButtonElement);
    // Whose accounts these are is for the opened panel only: not on the bar, in its hover text or read aloud
    expect(strip.outerHTML).not.toMatch(/alice|bob|kai/);
    expect(strip.textContent).not.toContain('2%');
    expect(strip.textContent).not.toContain('90%');
    expect(strip.tabIndex).toBe(0);
    expect(strip.getAttribute('aria-expanded')).toBe('false');
    click(strip);
    const panel = $(host, '.quota-panel');
    expect($$(panel, '.quota-window')).toHaveLength(9);
    expect(panel.textContent).toContain('5 hours');
    expect(panel.textContent).toContain('Weekly');
    expect(panel.textContent).toContain('Sonnet');
    expect(panel.textContent).toContain('Not started');
    expect(panel.textContent).toContain('Reset time unavailable');
    expect(panel.textContent).toContain('1h 21m');
    expect(panel.textContent).toContain('16 minutes ago');
    expect(panel.textContent).toContain('Out of date');
    expect(panel.textContent).toContain('alice@example.com');
    expect(panel.textContent).toContain('Max');
    expect(panel.textContent).toContain('Open Claude Code on laptop-a');
    expect(panel.textContent).toContain('12.75');
    expect($$(panel, 'h3').map(el => el.textContent)).toEqual(['Claude Code', 'Codex', 'Antigravity', 'OpenCode Go']);
    expect($(panel, '.quota-window time').title).not.toBe('');
    click($(panel, 'button'));
    expect(refreshes().at(-1)).toEqual({ ...refresh, force: true });
    act(() => socket().emit({ type: 'account_quota_error', code: 'quota_save_failed', params: { machineId: 'workbox' } }));
    expect(host.textContent).toContain('Could not save account quotas for workbox.');
    act(() => chooseLocale('zh-CN'));
    expect(panel.textContent).toContain('5 小时');
    expect(panel.textContent).toContain('未开始');
    act(() => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));
    expect(document.activeElement).toBe(strip);
    expect(host.querySelector('.quota-panel')).toBeNull();
    click(strip);
    act(() => document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })));
    expect(host.querySelector('.quota-panel')).toBeNull();
    click(strip);
    click(strip);
    expect(host.querySelector('.quota-panel')).toBeNull();
    await push([]);
    expect(host.querySelector('.quota-strip')).toBeNull();
  }
);

test.each([['desktop', false], ['mobile', true]] as const)(
  '%s pulls quota on page open, return to foreground and expansion; the refresh button forces and shows progress', async (_view, mobile) => {
    await start(mobile);
    setVisibility('hidden');
    setVisibility('visible');
    expect(refreshes()).toEqual([]);   // 第一份快照之前连接还没就绪
    await push([]);
    expect(refreshes()).toEqual([refresh]);
    await push(data());
    expect(refreshes()).toEqual([refresh]);

    setVisibility('hidden');
    expect(refreshes()).toHaveLength(1);
    setVisibility('visible');
    expect(refreshes()).toEqual([refresh, refresh]);
    const strip = $(host, '.quota-strip');
    click(strip);
    expect(refreshes()).toEqual([refresh, refresh, refresh]);
    click(strip);
    expect(refreshes()).toHaveLength(3);   // 收起不拉
    click(strip);
    expect(refreshes()).toHaveLength(4);

    const button = $(host, '.quota-panel button', HTMLButtonElement);
    expect(button.getAttribute('aria-busy')).toBe('false');
    click(button);
    expect(refreshes().at(-1)).toEqual({ ...refresh, force: true });
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.textContent).toContain('Refreshing');
    act(() => chooseLocale('zh-CN'));
    expect(button.textContent).toContain('正在刷新');
    await push(data());
    expect(button.getAttribute('aria-busy')).toBe('false');
    expect(button.textContent).toBe('刷新');
  }
);

test.each([['desktop', false], ['mobile', true]] as const)(
  '%s sends nothing while the page stays in the background and never polls', async (_view, mobile) => {
    vi.useFakeTimers();
    setVisibility('hidden');
    await start(mobile);
    await push(data());
    act(() => { vi.advanceTimersByTime(30 * minute); });
    expect(refreshes()).toEqual([]);
    setVisibility('visible');
    expect(refreshes()).toEqual([refresh]);
    act(() => { vi.advanceTimersByTime(30 * minute); });
    expect(refreshes()).toEqual([refresh]);
  }
);

test.each([['desktop', false], ['mobile', true]] as const)(
  '%s does not treat a reconnect as interaction', async (_view, mobile) => {
    await start(mobile);
    await push(data());
    expect(refreshes()).toEqual([refresh]);
    vi.useFakeTimers();
    act(() => socket().close());
    act(() => { vi.advanceTimersByTime(1000); });
    act(() => socket().open());
    await push(data());
    expect(refreshes()).toEqual([]);
  }
);

test('opening quota leaves the mounted terminal and its negotiated dimensions intact', async () => {
  await import('../src/TerminalPanel');
  await start();
  act(() => {
    socket().emit({ type: 'machine_list', machines: [{ machineId: 'workbox', defaultWorkDir: '/' }] });
    socket().emit({ type: 'active_sessions', machineId: 'workbox', sessions: [{ sessionId: 'alice', cwd: '/', tool: 'bash' }] });
  });
  await act(async () => { $(host, '.sess-item').click(); });
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(socket().sent.some((msg: { type: string }) => msg.type === 'open_terminal')).toBe(true);
  });
  const terminal = $(host, '.xterm');
  const resizeMessages = () => socket().sent.filter((msg: { type: string }) => msg.type === 'terminal_resize' || msg.type === 'open_terminal');
  const dimensions = resizeMessages();
  await push(data());
  expect($(host, '.account-quota').parentElement!.className).toBe('dashboard-topbar');
  click($(host, '.quota-strip'));
  expect(getComputedStyle($(host, '.quota-panel')).position).toBe('absolute');
  expect($(host, '.xterm')).toBe(terminal);
  expect(resizeMessages()).toEqual(dimensions);
});

test('desktop drag ends outside the strip and restores its dock after remount; mobile stays centered', async () => {
  await start();
  await push(data());
  const strip = $(host, '.quota-strip');
  // The free part of the top bar, which the thirds are counted in
  $(host, '.account-quota').getBoundingClientRect = () => new DOMRect(240, 0, 600, 32);
  act(() => strip.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 500 })));
  act(() => document.body.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, clientX: 420 })));
  expect($(host, '.account-quota').dataset.position).toBe('left');
  await push([]); await push(data());
  expect($(host, '.account-quota').dataset.position).toBe('left');
  await start(true);
  await push(data());
  expect($(host, '.account-quota').dataset.position).toBe('center');
});

test('an overflowing strip hides its scrollbar, fades the clipped edge and scrolls sideways on a vertical wheel', async () => {
  await start();
  await push(data());
  const scroll = $(host, '.quota-scroll') as HTMLElement;
  expect(scroll.dataset.moreBefore).toBe('false');
  expect(scroll.dataset.moreAfter).toBe('false');
  Object.defineProperty(scroll, 'clientWidth', { configurable: true, value: 300 });
  Object.defineProperty(scroll, 'scrollWidth', { configurable: true, value: 500 });
  act(() => { scroll.dispatchEvent(new Event('scroll')); });
  expect(scroll.dataset.moreAfter).toBe('true');
  const wheel = new WheelEvent('wheel', { deltaY: 120, cancelable: true });
  act(() => { scroll.dispatchEvent(wheel); });
  expect(wheel.defaultPrevented).toBe(true);
  expect(scroll.scrollLeft).toBe(120);
  act(() => { scroll.dispatchEvent(new Event('scroll')); });
  expect(scroll.dataset.moreBefore).toBe('true');
  expect(scroll.dataset.moreAfter).toBe('true');
  scroll.scrollLeft = 200;
  act(() => { scroll.dispatchEvent(new Event('scroll')); });
  expect(scroll.dataset.moreAfter).toBe('false');
});

const RING = 2 * Math.PI * 7.75;
const ring = (segment: HTMLElement) => {
  const svg = segment.querySelector('.quota-ring');
  if (!svg) return null;
  const dash = must(svg.querySelector('.quota-ring-arc'), 'ring arc').getAttribute('stroke-dasharray')!.split(' ').map(Number);
  return { days: svg.textContent, arc: dash[0] / RING, gap: dash[1] };
};
const resetAccount = (accountKey: string, resetsAt: number | null) => ({
  provider: 'claude', accountKey, accountLabel: accountKey, machines: ['workbox'], fetchedAt: Date.now(), errors: [],
  windows: [{ id: 'seven_day', label: '', minutes: 10080, remainingPercent: 70, resetsAt }],
});

test('the strip ring shows whole days to the reset in its centre and the leftover hours as the coloured arc', async () => {
  vi.useFakeTimers({ now: new Date('2026-12-09T08:00:00Z'), toFake: ['Date', 'setInterval', 'clearInterval'] });
  await start();
  const now = Date.now();
  await push([
    resetAccount('alice', now + (5 * 24 + 10) * 60 * minute),
    resetAccount('bob', now + 10 * 60 * minute),
    resetAccount('kai', now - minute),
    resetAccount('lee', null),
    resetAccount('mia', now + (24 * 60 + 30) * minute),
  ] as unknown as ReturnType<typeof data>);
  const segment = (name: string) => must($$(host, '.quota-segment')[['alice', 'bob', 'kai', 'lee', 'mia'].indexOf(name)], name);
  const alice = must(ring(segment('alice')), 'alice ring');
  expect(alice.days).toBe('5');
  expect(alice.arc).toBeCloseTo(10 / 24, 6);
  expect(alice.gap).toBeCloseTo(RING, 6);
  expect(segment('alice').querySelector('.quota-sr')!.textContent).toBe('Claude Code, Weekly, 70% remaining, Resets in 5d 10h');
  expect(ring(segment('bob'))).toMatchObject({ days: '0' });
  expect(ring(segment('bob'))!.arc).toBeCloseTo(10 / 24, 6);
  expect(segment('bob').querySelector('.quota-sr')!.textContent).toContain('Resets in 10h 0m');
  expect(ring(segment('kai'))).toEqual({ days: '0', arc: 0, gap: RING });
  expect(segment('kai').querySelector('.quota-sr')!.textContent).toContain('Reset due');
  expect(ring(segment('lee'))).toBeNull();
  expect(segment('lee').querySelector('.quota-sr')!.textContent).toBe('Claude Code, Weekly, 70% remaining');
  expect(ring(segment('mia'))).toMatchObject({ days: '1' });
  expect(ring(segment('mia'))!.arc).toBeCloseTo(30 / (24 * 60), 6);

  act(() => { vi.advanceTimersByTime(31 * minute); });
  expect(ring(segment('mia'))).toMatchObject({ days: '0' });
  expect(ring(segment('mia'))!.arc).toBeCloseTo(1439 / (24 * 60), 6);
  expect(ring(segment('alice'))!.arc).toBeCloseTo((9 * 60 + 29) / (24 * 60), 6);

  click(must($(host, '.quota-strip'), 'quota strip'));
  const rows = $$(host, '.quota-window');
  const resetOf = (name: string) => must(rows.find(row => row.closest('.quota-account')!.textContent!.includes(name)), name)
    .querySelector('.quota-reset')!.textContent;
  expect(resetOf('alice')).toBe('Resets in 5d 9h');
  expect(resetOf('mia')).toBe('Resets in 23h 59m');
  expect(must(host.querySelector('.quota-panel'), 'panel').querySelector('.quota-ring')).toBeNull();
});

test.each([['desktop', false], ['mobile', true]] as const)('%s keeps hidden accounts and a hidden bar out of sight until they are shown again', async (_view, mobile) => {
  await start(mobile);
  await push(data());
  // The allowance shown for each account tells them apart
  const shown = () => $$(host, '.quota-segment').map(el => $(el, '.quota-amount').textContent);
  const button = (name: string) => must($$(host, '.quota-panel button').find(el => (el.getAttribute('aria-label') ?? el.textContent) === name), name);
  const remount = async () => {
    act(() => root.unmount());
    root = createRoot(host);
    await start(mobile);
    await push(data());
  };
  expect(shown()).toEqual(['19%', '50%', '65%', '55%', '20%']);
  click($(host, '.quota-strip'));
  click(button('Hide quota for alice@example.com'));
  click(button('Hide quota for kai'));
  expect(shown()).toEqual(['50%', '55%', '20%']);
  // A hidden account keeps its name in the panel, without its numbers
  expect($$(host, '.quota-account')).toHaveLength(5);
  expect($$(host, '.quota-window')).toHaveLength(5);
  await remount();
  expect(shown()).toEqual(['50%', '55%', '20%']);

  click($(host, '.quota-strip'));
  click(button('Hide bar'));
  if (mobile) {
    await remount();
    expect(shown()).toEqual([]);
    const strip = $(host, '.quota-strip', HTMLButtonElement);
    expect(strip.textContent).toBe('Account quotas');
    click(strip);
    click(button('Show bar'));
  } else {
    // The top bar holds nothing else: it goes away, and the page says where to get it back
    expect(host.querySelector('.dashboard-topbar')).toBeNull();
    expect(host.textContent).toContain('You can show it again in Settings / Appearance');
    await remount();
    expect(host.querySelector('.dashboard-topbar')).toBeNull();
    const settings = await openSettings(host, 'Appearance');
    expect(settingValue(settings, 'quota-bar')).toBe('false');
    click(settingOption(settings, 'quota-bar', true));
    await act(() => vi.dynamicImportSettled());
    click($(host, '.quota-strip'));
  }
  click(button('Show quota for kai'));
  expect(shown()).toEqual(['50%', '65%', '55%', '20%']);
});

test('the top bar of the desktop is there only for accounts, and keeps its room from one visit to the next', async () => {
  const bar = () => host.querySelector('.dashboard-topbar');
  const visit = async () => {
    act(() => root.unmount());
    root = createRoot(host);
    await start();
  };
  await start();
  expect(bar()).toBeNull();
  await push([]);
  expect(bar()).toBeNull();
  await push(data());
  expect(bar()).not.toBeNull();
  await visit();   // before the first snapshot: the terminal gets its final height at once
  expect(bar()).not.toBeNull();
  await push([]);
  expect(bar()).toBeNull();
  await visit();
  expect(bar()).toBeNull();
});

test('the bar shrinks to its icon when every account is hidden, and a new account brings it back', async () => {
  await start();
  const accounts = data();
  await push(accounts.slice(1, 2));
  click($(host, '.quota-strip'));
  click($(host, '.quota-toggle'));
  expect($(host, '.quota-strip').dataset.hidden).toBe('true');
  await push(accounts.slice(1, 3));
  expect($$(host, '.quota-segment')).toHaveLength(1);
  expect($(host, '.quota-strip').dataset.hidden).toBe('false');
});

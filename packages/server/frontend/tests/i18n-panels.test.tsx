// 开发机面板、负载小条、用量面板、通知设置的英文界面（docs/i18n.md）。
// 真组件、真事件；替身只有宿主 API（fetch）。断言英文文案、复数、英文相对时间，
// 渲染结果里没有汉字（测试数据全用英文），以及切换语言时同一棵树立即换成英文。
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import MachinesPanel from '../src/MachinesPanel.jsx';
import { MachineLoadRow, LoadBars } from '../src/MachineLoad.jsx';
import NotificationSettings from '../src/NotificationSettings.jsx';
import { ThemeContext, DARK } from '../src/theme.js';
import { chooseLocale, formatDateTime } from '../src/i18n';
import { $, $$, must } from './support/dom';
import { ConfirmHost } from './support/confirm-host';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const CJK = /[一-鿿]/;

interface Route { status?: number; body: unknown }
interface Call { url: string; method: string; body: unknown }

let host: HTMLDivElement;
let root: Root;
let origFetch: typeof fetch;
let calls: Call[];

/** 按「方法 URL」派发的 fetch 替身；routes 可以在测试中途改（模拟服务端状态变化）。 */
function installFetch(routes: Record<string, Route | (() => Route)>) {
  calls = [];
  globalThis.fetch = (async (url: string, options: RequestInit = {}) => {
    const method = options.method || 'GET';
    calls.push({ url: String(url), method, body: options.body ? JSON.parse(String(options.body)) : null });
    const path = String(url).split('?')[0];
    const entry = routes[`${method} ${path}`];
    if (!entry) throw new Error(`no response prepared for ${method} ${path}`);
    const route = typeof entry === 'function' ? entry() : entry;
    const status = route.status ?? 200;
    return { ok: status < 400, status, json: async () => route.body };
  }) as unknown as typeof fetch;
}

const themed = (node: ReactNode) => <ThemeContext.Provider value={DARK}><ConfirmHost>{node}</ConfirmHost></ThemeContext.Provider>;
const render = (node: ReactNode) => act(async () => { root.render(themed(node)); });
const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
const button = (text: string) => must($$(host, 'button').find(b => b.textContent === text), `button "${text}"`);
async function click(el: HTMLElement) { await act(async () => { el.click(); }); await flush(); }
function typeInto(input: HTMLInputElement, value: string) {
  const setter = must(Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set, 'value setter');
  act(() => { setter.call(input, value); input.dispatchEvent(new window.Event('input', { bubbles: true })); });
}

beforeEach(() => {
  chooseLocale('en');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  origFetch = globalThis.fetch;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  globalThis.fetch = origFetch;
  chooseLocale('zh-CN');
});

const LEDGER = {
  machines: [
    { machineId: 'workbox', label: 'main box', createdBy: 'alice', createdAt: 1, lastSeen: Date.now() - 60_000, online: true, trustSharedAccount: false, sharedAccount: true },
    { machineId: 'gpubox1', label: null, createdBy: 'alice', createdAt: 1, lastSeen: null, online: false },
  ],
  legacyMachines: [{ machineId: 'laptop-a' }],
  pendingInvites: [{ machineId: 'gpubox1' }, { machineId: null }],
};

describe('Dev machines panel', () => {
  test('ledger in English: relative time, plural pending invites, shared-account notice, no Chinese', async () => {
    installFetch({ 'GET /api/machines': { body: LEDGER } });
    await render(<MachinesPanel token="jwt" onClose={() => {}} />);
    await flush();
    const text = host.textContent ?? '';
    expect(text).toContain('Dev machines');
    expect(text).toContain('1 minute ago');
    expect(text).toContain('Never connected');
    expect(text).toContain('added by alice');
    expect(text).toContain('2 invite codes have not been used yet (for gpubox1). They disappear once used or expired.');
    expect(text).toContain('Still on the legacy global token');
    expect(button('Rotate token')).toBeTruthy();
    expect(button('Reinstall with code')).toBeTruthy();
    expect(button('Add dev machine')).toBeTruthy();
    const row = $(host, '[data-machine="workbox"]');
    expect($(row, 'input[type="checkbox"]').getAttribute('aria-label')).toBe('Trust the shared account on workbox');
    expect($(row, '[role="status"]').textContent).toContain('can only reach sessions on this machine');
    expect($(host, 'input[aria-label="Note for the new machine"]').getAttribute('placeholder')).toBe('Note (optional, e.g. "lab 4090")');
    expect(text).not.toMatch(CJK);
  });

  test('issuing a code: English heading with the expiry in the UI language; the commands are the same in every language', async () => {
    const expiresAt = Date.now() + 1_800_000, install = 'curl -fsSL https://example.com/install.sh | sh -s --';
    installFetch({
      'GET /api/machines': { body: LEDGER },
      'POST /api/machines/invite': { body: { code: 'vai_ABC123', expiresAt, machineId: null, install } },
    });
    await render(<MachinesPanel token="jwt" onClose={() => {}} />);
    await flush();
    await click(button('Add dev machine'));
    const text = host.textContent ?? '';
    expect(text).toContain(`Invite code (single use, valid until ${formatDateTime(expiresAt, { timeStyle: 'short' }, 'en')}). It is shown only once.`);
    expect(text).toContain('If Hare or zmx is missing there (installs Node, zmx and Hare, then joins):');
    expect(text).toContain('If Hare and zmx are already installed there:');
    expect(text).toContain('This page was opened at a local address (localhost) that other computers cannot reach');
    const join = `--server ${location.origin} --code vai_ABC123`;
    expect(Array.from(host.querySelectorAll('pre'), pre => pre.textContent)).toEqual([`${install} ${join}`, `hare join --join-only ${join} && hare --daemon stop && hare setup`]);
    expect(button('Copy command')).toBeTruthy();
    expect(text).not.toMatch(CJK);
  });

  test('confirm dialogs are in English', async () => {
    installFetch({ 'GET /api/machines': { body: LEDGER } });
    const asked: string[] = [];
    const answerNo = async () => {
      asked.push(must($(host, '[role=alertdialog] p').textContent, 'question'));
      expect($(host, '[role=alertdialog]').textContent).not.toMatch(CJK);
      await click(button('Cancel'));
    };
    await render(<MachinesPanel token="jwt" onClose={() => {}} />);
    await flush();
    await click(must($$(host, 'button').find(b => b.textContent === 'Revoke'), 'Revoke'));
    await answerNo();
    await click($(host, '[data-machine="workbox"] input[type="checkbox"]'));
    await answerNo();
    expect(asked[0]).toBe('Revoke the token of workbox? It goes offline right away and has to be reinstalled with a new invite code.');
    expect(asked[1]).toMatch(/^Trust the shared account on workbox\?\nSessions of different users/);
  });

  test('switching the language re-renders the open panel in place', async () => {
    chooseLocale('zh-CN');
    installFetch({ 'GET /api/machines': { body: LEDGER } });
    await render(<MachinesPanel token="jwt" onClose={() => {}} />);
    await flush();
    expect(host.textContent).toContain('1 分钟前');
    expect(host.textContent).toContain('换 token');
    act(() => chooseLocale('en'));
    expect(host.textContent).toContain('1 minute ago');
    expect(host.textContent).toContain('Rotate token');
    expect(host.textContent).not.toMatch(CJK);
  });
});

describe('Machine load', () => {
  const stats = {
    cpu: { cores: 8, util: 0.19 },
    mem: { totalMB: 16384, availMB: 12288 },
    gpus: [{ index: 3, busId: '00000000:81:00.0', name: 'NVIDIA L20', util: 0.5, memUsedMB: 512, memTotalMB: 46068 }],
    gpuError: 'Driver/library version mismatch',
  };

  test('row: short labels, counts and English tooltips; switches with the language', async () => {
    chooseLocale('zh-CN');
    await render(<MachineLoadRow machineId="workbox" entry={{ stats, load: { running: 2, idle: 1, waiting: 0 } }} />);
    expect($(host, '.load-counts').textContent).toBe('跑 2 · 闲 1 · 等 0');
    act(() => chooseLocale('en'));
    expect($(host, '.load-counts').textContent).toBe('run 2 · idle 1 · wait 0');
    expect($(host, '.load-counts').getAttribute('title')).toBe('Visible sessions: running / idle / needs your confirmation');
    const mem = $(host, '[data-load="Mem"]');
    expect(mem.textContent).toBe('Mem25%');
    expect(mem.getAttribute('title')).toBe('Memory used 25% (12GB free / 16GB)');
    expect($(host, '[data-load="CPU"]').getAttribute('title')).toBe('CPU utilization 19%');
    expect($(host, '[data-load="GPU 3 L20"]').getAttribute('title')).toBe('GPU 3 L20 (00000000:81:00.0): utilization 50% · VRAM 0.5GB / 45GB');
    const gpuError = must($$(host, 'span').find(s => s.textContent === 'GPU error'), 'GPU error');
    expect(gpuError.getAttribute('title')).toBe('nvidia-smi error: Driver/library version mismatch');
    expect(host.textContent).not.toMatch(CJK);
  });

  test('no data: the dash keeps an English tooltip', async () => {
    await render(<LoadBars stats={null} />);
    expect($(host, '.load-none').getAttribute('title')).toBe('No load data (Hare on this dev machine is outdated, or it has just connected)');
  });
});

// Usage i18n is covered against a real relay in usage-panel.test.tsx.

describe('Notifications', () => {
  let settings: Record<string, unknown>;
  beforeEach(() => {
    settings = { vapidPublicKey: 'BEl6', kinds: { permission: true, done: true, ask: true }, feishu: null, devices: [{ endpoint: 'https://push.example/a' }, { endpoint: 'https://push.example/b' }] };
  });
  const routes = (testResult: () => Record<string, unknown>) => ({
    'GET /api/notify': () => ({ body: settings }),
    'PUT /api/notify/feishu': () => {
      const body = calls.at(-1)?.body as { webhook: string; secret: string };
      settings = { ...settings, feishu: { webhookTail: body.webhook.slice(-6), signed: !!body.secret } };
      return { body: settings };
    },
    'DELETE /api/notify/feishu': () => { settings = { ...settings, feishu: null }; return { body: settings }; },
    'POST /api/notify/test': () => ({ body: { results: [{ channel: 'feishu', ...testResult() }], ...settings } }),
  });

  test('labels, plural device count, unsupported reason and the Feishu flow in English', async () => {
    let result: Record<string, unknown> = { ok: true };
    installFetch(routes(() => result));
    await render(<NotificationSettings token="tok" />);
    await flush();
    const text = () => host.textContent ?? '';
    expect(text()).toContain('Notifications');
    expect(text()).toContain('System notifications on this device');
    expect(text()).toContain('Open this page over https to turn on push notifications');
    expect(text()).toContain('2 devices have notifications on');
    expect(text()).toContain('Feishu group bot');
    expect(text()).toContain('Notify me when');
    expect(text()).toContain('Needs approval');
    expect(text()).toContain('Waiting for your answer');
    expect($(host, '[aria-label="Feishu signing secret"]').getAttribute('placeholder')).toBe('Signing secret (optional)');
    expect(text()).not.toMatch(CJK);

    typeInto($(host, '[aria-label="Feishu webhook"]', HTMLInputElement), 'https://open.feishu.cn/open-apis/bot/v2/hook/abc-123456');
    typeInto($(host, '[aria-label="Feishu signing secret"]', HTMLInputElement), 'sec');
    await click(button('Save'));
    expect(text()).toContain('Configured (…123456, signed)');
    expect($(host, '[role="status"]').textContent).toBe('Saved. Send a test to check it.');

    await click(button('Send a test'));
    expect($(host, '[role="status"]').textContent).toBe('Sent to the Feishu group');
    // 成功提示存的是键：切回中文时跟着变
    act(() => chooseLocale('zh-CN'));
    expect($(host, '[role="status"]').textContent).toBe('已发到飞书群');
    act(() => chooseLocale('en'));

    result = { ok: false, error: 'Feishu replied 19021: sign match fail' };
    await click(button('Send a test'));
    expect($(host, '[role="alert"]').textContent).toBe('Feishu replied 19021: sign match fail');

    await click(button('Remove'));
    expect($(host, '[role="status"]').textContent).toBe('Removed');
    expect(text()).not.toMatch(CJK);
  });

  test('a failed request without a server message says so in English', async () => {
    installFetch({ 'GET /api/notify': { status: 502, body: null } });
    await render(<NotificationSettings token="tok" />);
    await flush();
    expect($(host, '[role="alert"]').textContent).toBe('Request failed (HTTP 502)');
  });
});

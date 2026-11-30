// 开发机面板（管理员）：台账渲染、签发邀请码、换 token、撤销。
//
// 渲染真组件、点真按钮，替身只有 fetch（宿主 API）。断言的重点是装机那一刻
// 人要看到什么：码只显示一次、照着贴的命令里带对的服务器地址和机器名占位，
// 以及**页面上任何地方都不该出现机器的 token**（列表接口压根不返回它）。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import MachinesPanel from '../src/MachinesPanel.jsx';
import { ThemeContext, DARK } from '../src/theme.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let calls;
let origFetch;

const LEDGER = {
  machines: [
    { machineId: 'workbox', label: '主力开发机', createdBy: 'admin', createdAt: 1, lastSeen: Date.now() - 60_000, online: true },
    { machineId: 'gpu-node-05', label: null, createdBy: 'admin', createdAt: 1, lastSeen: null, online: false },
  ],
  legacyMachines: [{ machineId: 'gpubox1-dev' }],
  pendingInvites: [],
};

/** 按 URL+方法派发的 fetch 替身；记录每次调用，供断言请求体。 */
function installFetch(routes) {
  calls = [];
  globalThis.fetch = vi.fn(async (url, options = {}) => {
    const method = options.method || 'GET';
    calls.push({ url, method, body: options.body ? JSON.parse(options.body) : null, headers: options.headers });
    const key = `${method} ${url}`;
    const route = routes[key];
    if (!route) throw new Error(`没有为 ${key} 准备响应`);
    return { ok: route.status === undefined || route.status < 400, status: route.status || 200, json: async () => route.body };
  });
}

const render = () => act(() => {
  root.render(
    <ThemeContext.Provider value={DARK}>
      <MachinesPanel token="jwt-admin" onClose={() => {}} />
    </ThemeContext.Provider>
  );
});

const buttons = () => Array.from(host.querySelectorAll('button'));
const byText = (t) => buttons().find(b => b.textContent === t);
const click = (el) => act(() => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
const flush = () => act(async () => { await Promise.resolve(); });

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  origFetch = globalThis.fetch;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  globalThis.fetch = origFetch;
  vi.restoreAllMocks();
});

describe('台账', () => {
  test('打开就拉台账，带上管理员的 token', async () => {
    installFetch({ 'GET /api/machines': { body: LEDGER } });
    render();
    await flush();
    expect(calls[0].url).toBe('/api/machines');
    expect(calls[0].headers.Authorization).toBe('Bearer jwt-admin');
  });

  test('每台机器显示名字、备注、在线状态与多久没见过', async () => {
    installFetch({ 'GET /api/machines': { body: LEDGER } });
    render();
    await flush();
    expect(host.textContent).toContain('workbox');
    expect(host.textContent).toContain('主力开发机');
    expect(host.textContent).toContain('1 分钟前');
    expect(host.textContent).toContain('gpu-node-05');
    expect(host.textContent).toContain('从未连接');
  });

  test('还在用旧全局 token 的机器单独列出来，能一键发码换装', async () => {
    installFetch({ 'GET /api/machines': { body: LEDGER } });
    render();
    await flush();
    expect(host.textContent).toContain('gpubox1-dev');
    expect(byText('发码换装')).toBeTruthy();
  });

  test('台账空着时给的是下一步动作，不是一片空白', async () => {
    installFetch({ 'GET /api/machines': { body: { machines: [], legacyMachines: [], pendingInvites: [] } } });
    render();
    await flush();
    expect(host.textContent).toContain('添加开发机');
    expect(host.textContent).toMatch(/还没有机器/);
  });

  test('读取失败时说清楚，而不是一直停在「读取中」', async () => {
    installFetch({ 'GET /api/machines': { status: 403, body: { error: '需要管理员权限' } } });
    render();
    await flush();
    expect(host.textContent).toContain('需要管理员权限');
  });
});

describe('签发邀请码', () => {
  const INVITE = { code: 'vai_ABC123', expiresAt: Date.now() + 1_800_000, machineId: null };

  test('＋ 添加开发机 → 显示码 + 照着贴的两条命令（带本站地址与机器名占位）', async () => {
    installFetch({
      'GET /api/machines': { body: LEDGER },
      'POST /api/machines/invite': { body: INVITE },
    });
    render();
    await flush();
    click(byText('＋ 添加开发机'));
    await flush();

    expect(calls[1].body).toEqual({ machineId: null, label: null });
    expect(host.textContent).toContain('vai_ABC123');
    const pre = host.querySelector('pre').textContent;
    expect(pre).toContain(`hare join --server ${location.origin} --code vai_ABC123`);
    expect(pre).toContain('--machine-id <这台机器的名字>');
    expect(pre).toContain('hare service install');
    expect(host.textContent).toMatch(/只显示这一次/);
  });

  test('备注填了就带上去（列表里靠它认人）', async () => {
    installFetch({
      'GET /api/machines': { body: LEDGER },
      'POST /api/machines/invite': { body: INVITE },
    });
    render();
    await flush();
    const input = host.querySelector('input[aria-label="新机器备注"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    act(() => {
      setter.call(input, '实验室 4090');
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    click(byText('＋ 添加开发机'));
    await flush();
    expect(calls[1].body).toEqual({ machineId: null, label: '实验室 4090' });
  });

  test('给已有机器「换 token」时带上 machineId —— 这是唯一能顶掉已登记机器的途径', async () => {
    installFetch({
      'GET /api/machines': { body: LEDGER },
      'POST /api/machines/invite': { body: { ...INVITE, machineId: 'workbox' } },
    });
    render();
    await flush();
    click(buttons().find(b => b.textContent === '换 token'));
    await flush();
    expect(calls[1].body).toEqual({ machineId: 'workbox', label: null });
    // 指名的码不需要再填机器名，命令里不该留占位
    expect(host.querySelector('pre').textContent).not.toContain('--machine-id <');
    expect(host.textContent).toContain('仅限 workbox');
  });

  test('签发失败只提示，不显示一个假码', async () => {
    installFetch({
      'GET /api/machines': { body: LEDGER },
      'POST /api/machines/invite': { status: 500, body: { error: '签发失败' } },
    });
    render();
    await flush();
    click(byText('＋ 添加开发机'));
    await flush();
    expect(host.textContent).toContain('签发失败');
    expect(host.querySelector('pre')).toBeNull();
  });
});

describe('撤销', () => {
  test('要先确认；点取消就什么都不发', async () => {
    installFetch({ 'GET /api/machines': { body: LEDGER } });
    const real = window.confirm;
    try {
      window.confirm = () => false;
      render();
      await flush();
      click(buttons().find(b => b.textContent === '撤销'));
      await flush();
      expect(calls.filter(c => c.method === 'DELETE')).toHaveLength(0);
    } finally {
      window.confirm = real;
    }
  });

  test('确认后发 DELETE，并重新拉一遍台账', async () => {
    installFetch({
      'GET /api/machines': { body: LEDGER },
      'DELETE /api/machines/workbox': { body: { ok: true, machineId: 'workbox', disconnected: true } },
    });
    const real = window.confirm;
    try {
      window.confirm = () => true;
      render();
      await flush();
      click(buttons().find(b => b.textContent === '撤销'));
      await flush();
      const del = calls.find(c => c.method === 'DELETE');
      expect(del.url).toBe('/api/machines/workbox');
      expect(calls.filter(c => c.url === '/api/machines' && c.method === 'GET')).toHaveLength(2);
    } finally {
      window.confirm = real;
    }
  });
});

describe('不泄露凭据', () => {
  test('页面上不出现任何 machineToken —— 列表接口本来就不返回它', async () => {
    installFetch({ 'GET /api/machines': { body: LEDGER } });
    render();
    await flush();
    expect(host.innerHTML).not.toContain('vamt_');
  });
});

describe('信任共用账号', () => {
  const SHARED = {
    machines: [
      { machineId: 'workbox', label: null, createdBy: 'admin', createdAt: 1, lastSeen: Date.now(), online: true, trustSharedAccount: false, sharedAccount: true },
      { machineId: 'laptop-a', label: null, createdBy: 'admin', createdAt: 1, lastSeen: Date.now(), online: true, trustSharedAccount: true, sharedAccount: false },
    ],
    legacyMachines: [],
    pendingInvites: [],
  };
  const row = (id) => host.querySelector(`[data-machine="${id}"]`);
  const box = (id) => row(id).querySelector('input[type="checkbox"]');

  test('每台机器一个开关，勾选状态跟台账一致，旁边写着含义与风险', async () => {
    installFetch({ 'GET /api/machines': { body: SHARED } });
    render();
    await flush();
    expect(box('workbox').checked).toBe(false);
    expect(box('laptop-a').checked).toBe(true);
    expect(box('workbox').getAttribute('aria-label')).toBe('信任 workbox 的共用账号');
    expect(row('workbox').textContent).toContain('信任共用账号');
    expect(row('workbox').textContent).toContain('打开后它们的 agent 可以互相冒充并触达对方在其他机器上的会话；只在这些用户互相信任时打开');
  });

  test('当前被判为共用账号的机器给出提示：没信任时说明只能触达本机；不是共用账号的不提示', async () => {
    installFetch({ 'GET /api/machines': { body: SHARED } });
    render();
    await flush();
    expect(row('workbox').querySelector('[role="status"]').textContent).toMatch(/被判为共用账号.*只能触达本机会话/);
    expect(row('laptop-a').querySelector('[role="status"]')).toBeNull();
  });

  test('已信任的共用账号机器：提示改成「已信任，可以触达其他机器」', async () => {
    const trusted = { ...SHARED, machines: [{ ...SHARED.machines[0], trustSharedAccount: true }] };
    installFetch({ 'GET /api/machines': { body: trusted } });
    render();
    await flush();
    const status = row('workbox').querySelector('[role="status"]').textContent;
    expect(status).toContain('已信任');
    expect(status).not.toContain('只能触达本机');
  });

  test('打开要先确认（确认框里写明风险）；点取消什么都不发', async () => {
    installFetch({ 'GET /api/machines': { body: SHARED } });
    const real = window.confirm;
    let asked = '';
    try {
      window.confirm = (text) => { asked = text; return false; };
      render();
      await flush();
      click(box('workbox'));
      await flush();
      expect(asked).toContain('互相冒充');
      expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0);
    } finally {
      window.confirm = real;
    }
  });

  test('确认后 PUT { trusted: true } 到这台机器，带管理员 token，并重新拉台账', async () => {
    installFetch({
      'GET /api/machines': { body: SHARED },
      'PUT /api/machines/workbox/trust-shared-account': { body: { ok: true, machineId: 'workbox', trustSharedAccount: true, sharedAccount: true } },
    });
    const real = window.confirm;
    try {
      window.confirm = () => true;
      render();
      await flush();
      click(box('workbox'));
      await flush();
      const put = calls.find(c => c.method === 'PUT');
      expect(put.url).toBe('/api/machines/workbox/trust-shared-account');
      expect(put.body).toEqual({ trusted: true });
      expect(put.headers.Authorization).toBe('Bearer jwt-admin');
      expect(calls.filter(c => c.url === '/api/machines' && c.method === 'GET')).toHaveLength(2);
    } finally {
      window.confirm = real;
    }
  });

  test('关闭不弹确认（收紧限制），直接 PUT { trusted: false }', async () => {
    installFetch({
      'GET /api/machines': { body: SHARED },
      'PUT /api/machines/laptop-a/trust-shared-account': { body: { ok: true, machineId: 'laptop-a', trustSharedAccount: false, sharedAccount: false } },
    });
    const real = window.confirm;
    try {
      window.confirm = () => { throw new Error('关闭不该弹确认'); };
      render();
      await flush();
      click(box('laptop-a'));
      await flush();
      expect(calls.find(c => c.method === 'PUT').body).toEqual({ trusted: false });
    } finally {
      window.confirm = real;
    }
  });

  test('接口拒绝时把错误显示出来', async () => {
    installFetch({
      'GET /api/machines': { body: SHARED },
      'PUT /api/machines/laptop-a/trust-shared-account': { status: 403, body: { error: '需要管理员权限' } },
    });
    render();
    await flush();
    click(box('laptop-a'));
    await flush();
    expect(host.textContent).toContain('需要管理员权限');
  });
});

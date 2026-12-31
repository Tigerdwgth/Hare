// 开发机面板（管理员）：台账渲染、签发邀请码、换 token、撤销。
//
// 渲染真组件、点真按钮，替身只有 fetch（宿主 API）。断言的重点是装机那一刻
// 人要看到什么：码只显示一次、照着贴的命令里带对的服务器地址，新电脑上也跑得起来，
// 以及**页面上任何地方都不该出现机器的 token**（列表接口压根不返回它）。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import MachinesPanel from '../src/MachinesPanel.jsx';
import { confirmDialog, confirmDialogButton } from './support/dashboard-harness.js';
import { ConfirmHost } from './support/confirm-host';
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
      <ConfirmHost><MachinesPanel token="jwt-admin" onClose={() => {}} /></ConfirmHost>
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
    expect(host.textContent).toMatch(/还没有开发机/);
  });

  test('读取失败时说清楚，而不是一直停在「加载中」', async () => {
    installFetch({ 'GET /api/machines': { status: 403, body: { error: '需要管理员权限' } } });
    render();
    await flush();
    expect(host.textContent).toContain('需要管理员权限');
  });
});

describe('签发邀请码', () => {
  const INVITE = { code: 'vai_ABC123', expiresAt: Date.now() + 1_800_000, machineId: null, install: 'curl -fsSL https://example.com/install.sh | sh -s --' };
  const RELAY = 'http://relay.example.com:3000';
  const JOIN = `--server ${RELAY} --code vai_ABC123`;
  const REJOIN = `hare join --join-only ${JOIN} && hare --daemon stop && hare setup`;
  const commands = () => Array.from(host.querySelectorAll('pre'), pre => pre.textContent);
  const home = location.href;
  beforeEach(() => jsdom.reconfigure({ url: `${RELAY}/` }));
  afterEach(() => jsdom.reconfigure({ url: home }));

  /** 点一个会签发邀请码的按钮，relay 回 body。 */
  async function issue(button, body) {
    installFetch({ 'GET /api/machines': { body: LEDGER }, 'POST /api/machines/invite': { body } });
    render();
    await flush();
    click(byText(button));
    await flush();
  }

  test('添加开发机 → 显示码、新电脑上用的安装命令、装过 Hare 的电脑上用的命令', async () => {
    await issue('添加开发机', INVITE);
    expect(calls[1].body).toEqual({ machineId: null, label: null });
    expect(host.textContent).toContain('vai_ABC123');
    // 占位的 <…> 照抄进 shell 会被当成重定向，命令里不能有
    expect(commands()).toEqual([`${INVITE.install} ${JOIN}`, REJOIN]);
    expect(host.textContent).toContain('在邀请码后面加上 --machine-id 和名字');
    expect(host.textContent).toMatch(/只显示这一次/);
    expect(host.textContent).not.toMatch(/本机地址|hare pair/);
  });

  test('从开发机自己的入口打开：命令里写 relay 的地址，不写这一页的网址', async () => {
    jsdom.reconfigure({ url: 'http://workbox.example.com:7383/' });
    await issue('添加开发机', { ...INVITE, server: RELAY });
    expect(commands()).toEqual([`${INVITE.install} ${JOIN}`, REJOIN]);
    expect(host.textContent).not.toContain('本机地址');
  });

  test('用本机地址打开：说清别的电脑用不了这两条命令；relay 说的也是本机地址时，写这一页的', async () => {
    jsdom.reconfigure({ url: 'http://127.0.0.1:7383/' });
    await issue('添加开发机', { ...INVITE, server: 'http://127.0.0.1:3000' });
    expect(host.textContent).toContain('这一页是用本机地址（127.0.0.1）打开的，别的电脑连不上它');
    expect(host.textContent).toContain('要添加的就是这台电脑、它又是用 hare pair 连过来的，就在它上面执行 hare pair join');
    expect(commands()[0]).toContain('--server http://127.0.0.1:7383 ');
  });

  test('用本机地址打开、relay 说了自己的地址：命令别的电脑也能用；用 hare pair 连过来的这一台走 hare pair join', async () => {
    jsdom.reconfigure({ url: 'http://127.0.0.1:7383/' });
    await issue('添加开发机', { ...INVITE, server: RELAY });
    expect(host.textContent).not.toContain('别的电脑连不上它');
    expect(host.textContent).toContain('hare pair join');
    expect(commands()).toEqual([`${INVITE.install} ${JOIN}`, REJOIN]);
  });

  test('给已有的机器换 token：码和命令就在它那一行里；用 hare pair 的话只在那台机器上兑换，不是这台电脑', async () => {
    jsdom.reconfigure({ url: 'http://127.0.0.1:7383/' });
    for (const [button, machineId] of [['换 token', 'workbox'], ['发码换装', 'gpubox1-dev']]) {
      await issue(button, { ...INVITE, server: RELAY, machineId });
      const row = host.querySelector(`[data-machine="${machineId}"]`);
      expect([...row.querySelectorAll('pre')].map(pre => pre.textContent)).toEqual([REJOIN, `${INVITE.install} ${JOIN}`]);
      expect(host.querySelectorAll('pre')).toHaveLength(2);
      expect(row.querySelector('[role=status]').textContent).toContain(`仅限 ${machineId}`);
      expect(row.textContent).toContain(`在 ${machineId} 的终端里，执行其中一条`);
      expect(row.textContent).toContain(`${machineId} 是用 hare pair 连过来的话，在 ${machineId} 上执行 hare pair join`);
      expect(host.textContent).not.toMatch(/这台电脑|可接任」会关掉/);
      for (const copy of row.querySelectorAll('pre + button')) expect(host.querySelector(`#${copy.getAttribute('aria-describedby')}`).textContent).toMatch(/装了?/);
      act(() => root.unmount());
      root = createRoot(host);
    }
  });

  test('给别的机器换 token、这一页又是用本机地址打开的：不说命令能在这台电脑上用；标着「可接任」的说一声会关掉', async () => {
    jsdom.reconfigure({ url: 'http://localhost:3000/' });
    LEDGER.machines[1].relayStandby = true;
    try {
      installFetch({ 'GET /api/machines': { body: LEDGER }, 'POST /api/machines/invite': { body: { ...INVITE, machineId: 'gpu-node-05' } } });
      render();
      await flush();
      const row = host.querySelector('[data-machine="gpu-node-05"]');
      click([...row.querySelectorAll('button')].find(b => b.textContent === '换 token'));
      await flush();
      expect(row.textContent).toContain('别的电脑连不上它。gpu-node-05 是另一台电脑的话，换一个它也能打开的地址');
      expect(row.textContent).toContain('换完以后「可接任」会关掉');
      expect(host.textContent).not.toContain('这台电脑');
    } finally { delete LEDGER.machines[1].relayStandby; }
  });

  test('备注填了就带上去（列表里靠它认人）', async () => {
    installFetch({
      'GET /api/machines': { body: LEDGER },
      'POST /api/machines/invite': { body: INVITE },
    });
    render();
    await flush();
    const input = host.querySelector('input[aria-label="新开发机备注"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    act(() => {
      setter.call(input, '实验室 4090');
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    click(byText('添加开发机'));
    await flush();
    expect(calls[1].body).toEqual({ machineId: null, label: '实验室 4090' });
  });

  test('给已有机器「换 token」时带上 machineId —— 这是唯一能顶掉已登记机器的途径', async () => {
    await issue('换 token', { ...INVITE, machineId: 'workbox' });
    expect(calls[1].body).toEqual({ machineId: 'workbox', label: null });
    // 多半什么都装着，那一条在前；重装过系统的用安装命令。名字已经定了
    expect(commands()).toEqual([REJOIN, `${INVITE.install} ${JOIN}`]);
    expect(host.textContent).not.toContain('--machine-id');
    expect(host.textContent).toContain('仅限 workbox');
  });

  test('集群里几台 relay 版本不一样，当主的那台还不给安装命令：只列 hare join', async () => {
    const { install, ...old } = INVITE;
    await issue('添加开发机', old);
    expect(commands()).toEqual([REJOIN]);
  });

  test('签发失败只提示，不显示一个假码', async () => {
    installFetch({
      'GET /api/machines': { body: LEDGER },
      'POST /api/machines/invite': { status: 500, body: { error: '签发失败' } },
    });
    render();
    await flush();
    click(byText('添加开发机'));
    await flush();
    expect(host.textContent).toContain('签发失败');
    expect(host.querySelector('pre')).toBeNull();
  });
});

describe('撤销', () => {
  test('要先确认；点取消就什么都不发', async () => {
    installFetch({ 'GET /api/machines': { body: LEDGER } });
    render();
    await flush();
    click(buttons().find(b => b.textContent === '撤销'));
    expect(confirmDialog().textContent).toContain('workbox');
    click(confirmDialogButton('cancel'));
    await flush();
    expect(confirmDialog()).toBeNull();
    expect(calls.filter(c => c.method === 'DELETE')).toHaveLength(0);
  });

  test('确认后发 DELETE，并重新拉一遍台账', async () => {
    installFetch({
      'GET /api/machines': { body: LEDGER },
      'DELETE /api/machines/workbox': { body: { ok: true, machineId: 'workbox', disconnected: true } },
    });
    render();
    await flush();
    click(buttons().find(b => b.textContent === '撤销'));
    click(confirmDialogButton('confirm'));
    await flush();
    const del = calls.find(c => c.method === 'DELETE');
    expect(del.url).toBe('/api/machines/workbox');
    expect(calls.filter(c => c.url === '/api/machines' && c.method === 'GET')).toHaveLength(2);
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
    expect(row('workbox').textContent).toContain('打开后它们的 agent 可以互相冒充并触达对方在其他开发机上的会话；只在这些用户互相信任时打开');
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
    render();
    await flush();
    click(box('workbox'));
    expect(confirmDialog().textContent).toContain('互相冒充');
    click(confirmDialogButton('cancel'));
    await flush();
    expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0);
  });

  test('确认后 PUT { trusted: true } 到这台机器，带管理员 token，并重新拉台账', async () => {
    installFetch({
      'GET /api/machines': { body: SHARED },
      'PUT /api/machines/workbox/trust-shared-account': { body: { ok: true, machineId: 'workbox', trustSharedAccount: true, sharedAccount: true } },
    });
    render();
    await flush();
    click(box('workbox'));
    click(confirmDialogButton('confirm'));
    await flush();
    const put = calls.find(c => c.method === 'PUT');
    expect(put.url).toBe('/api/machines/workbox/trust-shared-account');
    expect(put.body).toEqual({ trusted: true });
    expect(put.headers.Authorization).toBe('Bearer jwt-admin');
    expect(calls.filter(c => c.url === '/api/machines' && c.method === 'GET')).toHaveLength(2);
  });

  test('关闭不弹确认（收紧限制），直接 PUT { trusted: false }', async () => {
    installFetch({
      'GET /api/machines': { body: SHARED },
      'PUT /api/machines/laptop-a/trust-shared-account': { body: { ok: true, machineId: 'laptop-a', trustSharedAccount: false, sharedAccount: false } },
    });
    render();
    await flush();
    click(box('laptop-a'));
    expect(confirmDialog()).toBeNull();
    await flush();
    expect(calls.find(c => c.method === 'PUT').body).toEqual({ trusted: false });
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

describe('可接任（relay 集群）', () => {
  const machine = (over) => ({ label: null, createdBy: 'admin', createdAt: 1, lastSeen: Date.now(), online: true, trustSharedAccount: false, sharedAccount: false, relayStandby: false, relayNode: { member: false, status: null }, ...over });
  const LEDGER = {
    cluster: true,
    machines: [
      machine({ machineId: 'workbox' }),
      machine({ machineId: 'laptop-a', relayStandby: true, relayNode: { member: true, status: { state: 'running', url: 'http://100.64.0.3:7383' } } }),
      machine({ machineId: 'laptop-b', relayStandby: true, relayNode: { member: false, status: { state: 'unavailable', error: '缺 relay 依赖 express' } } }),
      machine({ machineId: 'gpubox1', online: false, relayStandby: true }),
    ],
    legacyMachines: [],
    pendingInvites: [],
  };
  const row = (id) => host.querySelector(`[data-machine="${id}"]`);
  const standby = (id) => row(id).querySelector('input[aria-label*="可接任"]');
  const status = (id) => [...row(id).querySelectorAll('[role="status"]')].map(n => n.textContent).join('\n');

  test('relay 不是集群：不出现开关', async () => {
    installFetch({ 'GET /api/machines': { body: { ...LEDGER, cluster: false } } });
    render();
    await flush();
    expect(standby('workbox')).toBeNull();
  });

  test('集群：每台一个开关，勾选跟台账一致；节点状态写出来（已加入带地址、跑不了带原因、离线等上线）', async () => {
    installFetch({ 'GET /api/machines': { body: LEDGER } });
    render();
    await flush();
    expect(standby('workbox').checked).toBe(false);
    expect(standby('laptop-a').checked).toBe(true);
    expect(standby('workbox').getAttribute('aria-label')).toBe('让 workbox 可接任');
    expect(status('workbox')).toBe('');
    expect(status('laptop-a')).toContain('已加入集群，节点 http://100.64.0.3:7383');
    expect(status('laptop-b')).toContain('跑不了 relay 节点：缺 relay 依赖 express');
    expect(status('gpubox1')).toContain('等它上线后加入');
  });

  test('打开先确认（写明会复制账号库）；取消什么都不发，确认后 PUT { enabled: true }', async () => {
    installFetch({
      'GET /api/machines': { body: LEDGER },
      'PUT /api/machines/workbox/relay-standby': { body: { ok: true, machineId: 'workbox', relayStandby: true, status: { state: 'checking' } } },
    });
    render();
    await flush();
    click(standby('workbox'));
    expect(confirmDialog().textContent).toContain('账号库');
    click(confirmDialogButton('cancel'));
    await flush();
    expect(calls.filter(c => c.method === 'PUT')).toHaveLength(0);
    click(standby('workbox'));
    click(confirmDialogButton('confirm'));
    await flush();
    const put = calls.find(c => c.method === 'PUT');
    expect(put.url).toBe('/api/machines/workbox/relay-standby');
    expect(put.body).toEqual({ enabled: true });
    expect(put.headers.Authorization).toBe('Bearer jwt-admin');
  });

  test('关闭不弹确认，直接 PUT { enabled: false }；接口拒绝时显示错误', async () => {
    installFetch({
      'GET /api/machines': { body: LEDGER },
      'PUT /api/machines/laptop-a/relay-standby': { status: 409, body: { error: '这个 relay 没有组成集群' } },
    });
    render();
    await flush();
    click(standby('laptop-a'));
    expect(confirmDialog()).toBeNull();
    await flush();
    expect(calls.find(c => c.method === 'PUT').body).toEqual({ enabled: false });
    expect(host.textContent).toContain('这个 relay 没有组成集群');
  });
});

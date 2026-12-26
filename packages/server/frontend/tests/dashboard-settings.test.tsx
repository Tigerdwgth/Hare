// 桌面版 Dashboard 打开「设置」时的三处边界：
//  · 窄窗口（< 768px）里侧栏是盖在页面上的抽屉（z-index 1000 / 遮罩 999），设置面板只有 80 ——
//    从抽屉里点 ⚙，设置被抽屉压在下面，得先关抽屉才点得到。打开设置要同时收起抽屉。
//  · /api/me 还没回来就打开设置，账号表单拿的是只有用户名的占位资料；真资料随后到达，
//    原来的表单把「空昵称 / 没头像」当成用户改的，只改昵称保存也会带上 avatar:null，把头像清掉。
//  · /api/me 失败过一次，页面上方的红条就一直在，直到刷新。
//
// App → Dashboard → SettingsModal → ProfileEditor 全是真组件，事件真派发；替身只有宿主 API
// （WebSocket / fetch / 布局，见 tests/support/dashboard-harness.js）。
import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import App from '../src/App.jsx';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';
import { openSettings as openSection } from './support/settings';
import { $, $$, must } from './support/dom';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const AVATAR = 'data:image/jpeg;base64,AAAA';

/** 页面发出的一次 HTTP 请求 */
interface Request { url: string; method: string; body: unknown }

let host: HTMLDivElement;
let root: Root;
let restoreHost: () => void;
let requests: Request[];
let origWidth: number;
/** /api/me 的应答：测试决定它什么时候到 */
let answerMe: (profile: object) => void;

function jsonResponse(status: number, body: unknown) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  localStorage.clear();
  localStorage.setItem('token', 'tok-kai');
  requests = [];
  const me = new Promise<object>((resolve) => { answerMe = resolve; });
  restoreHost = installDashboardHost({
    fetchImpl: async (url: string, options?: { method?: string; body?: string }) => {
      const method = options?.method || 'GET';
      requests.push({ url, method, body: options?.body ? JSON.parse(options.body) : null });
      if (url === '/api/me') return jsonResponse(200, await me);
      if (url === '/api/profile' && method === 'PATCH') {
        return jsonResponse(200, { username: 'kai', nickname: '凯二', avatar: AVATAR });
      }
      return jsonResponse(404, {});
    },
  });
  origWidth = window.innerWidth;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreHost();
  window.innerWidth = origWidth;
});

const ws = () => must(FakeWebSocket.instances.at(-1), 'App 建的 WebSocket');
const click = (el: Element) => act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true })); });
const settingsDialog = () => host.querySelector<HTMLElement>('[role="dialog"][aria-label="设置"]');
const openSettings = async () => {
  await click($(host, 'button[aria-label="设置"]'));
  await act(() => vi.dynamicImportSettled());
};
const nicknameInput = () => $(host, '#profile-nickname', HTMLInputElement);

async function boot(role = 'user') {
  await act(async () => { root.render(<App />); });
  await act(async () => { ws().open(); });
  await act(async () => { ws().emit({ type: 'whoami', role, username: 'kai' }); });
}

/** 按 React 认得的方式改输入框：直接改 .value 不会触发 onChange */
function typeInto(input: HTMLInputElement, value: string) {
  const setter = must(Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set, 'input.value 的 setter');
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

describe('窄窗口：从侧栏抽屉打开设置', () => {
  test('点 ⚙：设置打开，抽屉和它的遮罩同时收起，不再压在设置上面', async () => {
    window.innerWidth = 600;
    await boot();
    await click(must(host.querySelector<HTMLElement>('button[aria-label="打开侧栏"]'), '打开侧栏按钮'));
    // 抽屉 = ⚙ 所在的那个 position:fixed 的侧栏
    const drawer = must($(host, 'button[aria-label="设置"]').closest<HTMLElement>('div[style*="position: fixed"]'), '侧栏抽屉');
    expect(drawer.style.transform).toBe('translateX(0)');
    const overlay = () => $$(host, 'div.hare-fade').find(d => d.style.zIndex === '999');
    expect(overlay()).toBeTruthy();

    await openSettings();
    expect(settingsDialog()).toBeTruthy();
    expect(drawer.style.transform).toBe('translateX(-100%)');
    expect(overlay()).toBeUndefined();
  });

  test.each([['添加用户', '添加用户'], ['管理开发机', '开发机']])('「%s」从设置里打开：设置和抽屉都收起，对话框盖在抽屉（1000）和它的按钮（1001）上面、确认框（1100）下面', async (label, title) => {
    window.innerWidth = 600;
    await boot('admin');
    await click(must(host.querySelector<HTMLElement>('button[aria-label="打开侧栏"]'), '打开侧栏按钮'));
    const drawer = must($(host, 'button[aria-label="设置"]').closest<HTMLElement>('div[style*="position: fixed"]'), '侧栏抽屉');
    const settings = await openSection(host, '管理');
    await click(must($$(settings, 'button').find(b => b.textContent === label), label));
    await act(() => vi.dynamicImportSettled());
    expect(settingsDialog()).toBeNull();
    expect(drawer.style.transform).toBe('translateX(-100%)');
    const dialog = $(host, `[role="dialog"][aria-label="${title}"]`);
    const layer = Number(must(dialog.closest<HTMLElement>('[style*="z-index"]'), '对话框的外壳').style.zIndex);
    expect(layer).toBeGreaterThan(1001);
    expect(layer).toBeLessThan(1100);
  });

  test('宽窗口没有抽屉：照旧只打开设置', async () => {
    window.innerWidth = 1280;
    await boot();
    expect(host.querySelector('button[aria-label="打开侧栏"]')).toBeNull();
    await openSettings();
    expect(settingsDialog()).toBeTruthy();
  });
});

describe('资料晚到：/api/me 返回之前就打开了设置', () => {
  test('真资料到达后表单跟着换成真昵称、真头像；只改昵称保存，请求里只有 nickname，不清头像', async () => {
    window.innerWidth = 1280;
    await boot();
    await openSettings();
    expect(nicknameInput().value).toBe('');                       // 占位资料：只有用户名
    expect(nicknameInput().placeholder).toBe('kai');

    await act(async () => { answerMe({ username: 'kai', nickname: '凯', avatar: AVATAR }); });
    expect(nicknameInput().value).toBe('凯');
    expect(must(settingsDialog(), '设置').querySelector('img')?.getAttribute('src')).toBe(AVATAR);
    const submit = $(must(settingsDialog(), '设置'), 'button[type="submit"]', HTMLButtonElement);
    expect(submit.disabled).toBe(true);                           // 什么都没改

    typeInto(nicknameInput(), '凯二');
    await act(async () => { must(nicknameInput().form, '账号表单').requestSubmit(); });
    const patches = requests.filter(r => r.url === '/api/profile');
    expect(patches).toEqual([{ url: '/api/profile', method: 'PATCH', body: { nickname: '凯二' } }]);
  });

  test('资料晚到之后只点「恢复默认头像」：只提交 avatar:null，不把真昵称清掉', async () => {
    window.innerWidth = 1280;
    await boot();
    await openSettings();
    await act(async () => { answerMe({ username: 'kai', nickname: '凯', avatar: AVATAR }); });
    await click(must($$(host, 'button').find(b => b.textContent === '恢复默认头像'), '恢复默认头像'));
    await act(async () => { must(nicknameInput().form, '账号表单').requestSubmit(); });
    expect(requests.filter(r => r.url === '/api/profile').map(r => r.body)).toEqual([{ avatar: null }]);
  });
});

describe('没读到个人资料', () => {
  let answers: ((status: number) => Promise<void>)[];
  beforeEach(() => {
    answers = [];
    restoreHost();
    restoreHost = installDashboardHost({
      fetchImpl: (url: string) => url !== '/api/me' ? Promise.resolve(jsonResponse(404, {}))
        : new Promise(resolve => { answers.push(status => act(async () => resolve(jsonResponse(status, status === 200 ? { username: 'kai' } : { error: '坏了' })))); }),
    });
  });
  const complaint = () => host.textContent!.includes('无法读取个人资料');

  test('和 relay 重新连上时再读一次，读到了红条就消失；之后重连不再读', async () => {
    await act(async () => { root.render(<App />); });
    await answers[0](502);
    expect(answers).toHaveLength(1);
    expect(complaint()).toBe(true);
    await act(async () => { ws().open(); });
    expect(answers).toHaveLength(2);
    await answers[1](200);
    expect(complaint()).toBe(false);
    await act(async () => { ws().open(); });
    expect(answers).toHaveLength(2);
  });

  test('等回话的时候已经连上了：失败后马上再读一次，只一次', async () => {
    await act(async () => { root.render(<App />); });
    await act(async () => { ws().open(); });
    await answers[0](502);
    expect(answers).toHaveLength(2);
    expect(complaint()).toBe(false);
    await answers[1](502);
    expect(answers).toHaveLength(2);
    expect(complaint()).toBe(true);
  });
});

test('桌面侧栏载入旧宽度和拖动到展开区间下限时都限制到 196px', async () => {
  window.innerWidth = 1200;
  localStorage.setItem('sidebar-width', '160');
  await boot();
  const sidebar = must(host.querySelector<HTMLElement>('.sidebar-compact'), '紧凑侧栏');
  expect(sidebar.style.width).toBe('196px');
  expect(localStorage.getItem('sidebar-width')).toBe('196');
  const handle = must(sidebar.querySelector<HTMLElement>('[style*="col-resize"]'), '侧栏拖动把手');
  act(() => handle.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })));
  act(() => window.dispatchEvent(new MouseEvent('pointermove', { clientX: 280 })));
  expect(sidebar.style.width).toBe('280px');
  act(() => window.dispatchEvent(new MouseEvent('pointermove', { clientX: 140 })));
  act(() => window.dispatchEvent(new MouseEvent('pointerup')));
  expect(sidebar.style.width).toBe('196px');
  expect(localStorage.getItem('sidebar-width')).toBe('196');
});

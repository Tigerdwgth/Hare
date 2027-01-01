import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, afterEach, test, expect, vi } from 'vitest';
import { createListPlace } from '../src/mobile/list-place';
import SessionTransfer from '../src/SessionTransfer.tsx';
import SessionTabs from '../src/SessionTabs.jsx';
import MobileSessionList from '../src/mobile/MobileSessionList.jsx';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let host, root;
const session = { machineId: 'workbox', sessionId: '示例会话', cwd: '/work', canShare: true };
const state = { ...session, owner: 'alice', users: [], availableUsers: ['alice', 'bob', 'kai'] };
const response = (data, ok = true) => Promise.resolve({ ok, json: async () => data });
const click = async el => { await act(async () => el.click()); };
const byText = text => [...document.querySelectorAll('button')].find(b => b.textContent === text);
const menuItem = text => [...document.querySelectorAll('[role="menuitem"]')].find(el => el.textContent === text);
// 对话框是懒加载分块：等它真的渲染出来
const dialog = () => vi.waitFor(() => {
  const el = document.querySelector('[aria-labelledby="session-transfer-title"]');
  if (!el?.querySelector('select')) throw new Error('对话框还没出来');
  return el;
});
const choose = async (select, value) => {
  await act(async () => { select.value = value; select.dispatchEvent(new Event('change', { bubbles: true })); });
};

beforeEach(() => {
  localStorage.clear();
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
  vi.stubGlobal('fetch', vi.fn(() => response(state)));
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

test('列出除当前主人外的用户，转交时发送准确的会话和新主人，成功后关闭', async () => {
  const onClose = vi.fn();
  await act(async () => root.render(<SessionTransfer token="token" session={session} onClose={onClose} />));
  const [readUrl, readOptions] = fetch.mock.calls[0];
  expect(new URL(readUrl, 'http://localhost').searchParams.get('sessionId')).toBe('示例会话');
  expect(readOptions.headers.Authorization).toBe('Bearer token');
  expect(host.textContent).toContain('当前主人：alice');
  const select = host.querySelector('select');
  expect([...select.options].map(o => o.value)).toEqual(['', 'bob', 'kai']);
  expect(byText('转交').disabled).toBe(true);
  await choose(select, 'bob');
  fetch.mockImplementationOnce(() => response({ ok: true, ...session, owner: 'bob' }));
  await act(async () => host.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  const [url, options] = fetch.mock.calls.at(-1);
  expect(url).toBe('/api/session-owners');
  expect(options.method).toBe('POST');
  expect(options.headers.Authorization).toBe('Bearer token');
  expect(JSON.parse(options.body)).toEqual({ machineId: 'workbox', sessionId: '示例会话', owner: 'bob' });
  expect(onClose).toHaveBeenCalledTimes(1);
});

test('无主会话显示「无主」，转交失败保留对话框并显示原因', async () => {
  fetch.mockImplementationOnce(() => response({ ...state, owner: null }));
  const onClose = vi.fn();
  await act(async () => root.render(<SessionTransfer token="token" session={session} onClose={onClose} />));
  expect(host.textContent).toContain('当前主人：无主');
  const select = host.querySelector('select');
  expect([...select.options].map(o => o.value)).toEqual(['', 'alice', 'bob', 'kai']);
  await choose(select, 'kai');
  fetch.mockImplementationOnce(() => response({ error: '用户不存在: kai', code: 'user_not_found', params: { username: 'kai' } }, false));
  await act(async () => host.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
  expect(host.querySelector('[role="alert"]').textContent).toContain('kai');
  expect(onClose).not.toHaveBeenCalled();
  expect(byText('转交').disabled).toBe(false);
});

test('读不到名单时只显示原因和取消', async () => {
  fetch.mockImplementationOnce(() => response({ error: '只有窗口所有者或管理员可以管理共享', code: 'share_forbidden' }, false));
  await act(async () => root.render(<SessionTransfer token="token" session={session} onClose={() => {}} />));
  expect(host.querySelector('[role="alert"]')).toBeTruthy();
  expect(host.querySelector('select')).toBeNull();
  expect(byText('转交')).toBeUndefined();
  expect(byText('取消')).toBeTruthy();
});

test('桌面右键菜单：管理员有「转交给…」并打开对话框，普通用户没有', async () => {
  const openMenu = async () => {
    await act(async () => host.querySelector('.sess-item').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })));
  };
  await act(async () => root.render(<SessionTabs token="user-token" activeSessions={[session]} openTerminals={[]} />));
  await openMenu();
  expect(menuItem('转交给…')).toBeUndefined();
  await act(async () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })));

  await act(async () => root.render(<SessionTabs token="admin-token" isAdmin activeSessions={[session]} openTerminals={[]} />));
  await openMenu();
  await click(menuItem('转交给…'));
  await dialog();
  expect(fetch.mock.calls.at(-1)[1].headers.Authorization).toBe('Bearer admin-token');
});

test('手机会话菜单：管理员有「转交给…」并打开对话框，普通用户没有', async () => {
  const props = { token: 'mobile-token', machines: [{ machineId: 'workbox' }], openSessionKeys: new Set(), sessions: [session] };
  await act(async () => root.render(<MobileSessionList place={createListPlace()} onBusy={() => {}} {...props} />));
  await click(host.querySelector('[aria-label="会话操作"]'));
  expect(byText('转交给…')).toBeUndefined();

  await act(async () => root.render(<MobileSessionList place={createListPlace()} onBusy={() => {}} {...props} isAdmin />));
  await click(byText('转交给…'));
  await dialog();
  expect(fetch.mock.calls.at(-1)[1].headers.Authorization).toBe('Bearer mobile-token');
});

import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import App from '../src/App';
import MobileApp from '../src/mobile/MobileApp';
import NotificationSettings from '../src/NotificationSettings';
import { patchProfile } from '../src/account-preference';
import { chooseLocale } from '../src/i18n';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness';
import { requireServer } from './support/server-source';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { startTaskRelay } = requireServer('tests/helpers/task-relay.js');
let relay: Awaited<ReturnType<typeof startTaskRelay>>;
const fetchHttp = globalThis.fetch;
let host: HTMLDivElement, root: Root, restore: () => void;
let maintenance: boolean, missingProfile: boolean;
beforeAll(async () => {
  relay = await startTaskRelay({ users: [['alice', 'password']], machines: ['workbox', 'laptop-a'] });
  await relay.machine('workbox', []);
});
afterAll(() => relay.stop());
beforeEach(() => {
  localStorage.clear();
  chooseLocale('en');
  localStorage.setItem('token', relay.jwts.alice);
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  maintenance = false;
  missingProfile = false;
  restore = installDashboardHost({ fetchImpl: (url: string, init: RequestInit) => {
    if (maintenance) return fetchHttp('data:text/html,<html>Maintenance</html>');
    if (missingProfile && url === '/api/me') return fetchHttp('http://127.0.0.1:' + relay.port + '/api/me');
    return fetchHttp(new URL(url, 'http://127.0.0.1:' + relay.port), init);
  } });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  restore();
  chooseLocale('zh-CN');
});
async function until(predicate: () => boolean) {
  await expect.poll(async () => {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    return predicate();
  }).toBe(true);
}

test.each([['desktop', App, 'openTerminals'], ['mobile', MobileApp, 'mobileOpenTerminals']] as const)(
  '%s preserves an unreadable tab list and reports the read failure', async (_name, Entry, key) => {
    localStorage.setItem(key, '[{');
    await act(async () => root.render(<Entry />));
    expect(localStorage.getItem(key)).toBe('[{');
    expect(host.textContent).toMatch(/could not restore.*tabs/i);
  });

test.each([['desktop', App], ['mobile', MobileApp]] as const)(
  '%s shows profile load failures from the account endpoint', async (_name, Entry) => {
    missingProfile = true;
    await act(async () => root.render(<Entry />));
    await until(() => /could not load.*profile/i.test(host.textContent!));
  });

test('a full storage quota keeps the opened desktop terminal on screen', async () => {
  await act(async () => root.render(<App />));
  const ws = FakeWebSocket.instances.at(-1)!;
  await act(async () => {
    ws.open();
    ws.emit({ type: 'machine_list', machines: [{ machineId: 'workbox' }] });
    ws.emit({ type: 'active_sessions', machineId: 'workbox', sessions: [{ sessionId: 'main', cwd: '/work', tool: 'bash' }] });
  });
  fillQuota();
  await act(async () => host.querySelector<HTMLElement>('.sess-name')!.click());
  await until(() => Boolean(host.querySelector('.xterm')));
  expect(host.textContent).toMatch(/could not save.*tabs/i);
});

test('account writes and notification loads surface invalid JSON', async () => {
  maintenance = true;
  await expect(patchProfile('ticket', { accent: 'rose' })).rejects.toThrow();
  await act(async () => root.render(<NotificationSettings token="ticket" />));
  await until(() => !!host.querySelector('[role=alert]'));
});

test('HTTP machine status lasts until the first complete socket snapshot, including an empty snapshot', async () => {
  await act(async () => root.render(<App />));
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!.click());
  const option = () => document.querySelector('option[value="workbox"]');
  await until(() => Boolean(document.querySelector('option[value="laptop-a"]')));
  expect(option()?.textContent).toContain('Online');
  const ws = FakeWebSocket.instances.at(-1)!;
  await act(async () => {
    ws.open();
    ws.emit({ type: 'machine_list', machines: [] });
  });
  expect(option()?.textContent).toContain('Offline');
});

function fillQuota() {
  // Fill the origin's actual Storage quota, including the space used by the key.
  let lo = 0, hi = 8 * 1024 * 1024;
  while (lo < hi) {
    const n = Math.ceil((lo + hi) / 2);
    try { localStorage.setItem('filler', 'x'.repeat(n)); lo = n; }
    catch (e) { if ((e as DOMException).name !== 'QuotaExceededError') throw e; hi = n - 1; }
  }
}

test('a full origin during ticket migration keeps the existing signed-in page usable', async () => {
  fillQuota();
  await act(async () => root.render(<App />));
  expect(host.textContent).toMatch(/could not save.*sign-in/i);
  expect(host.querySelector('.tab-btn')).toBeTruthy();
  expect(localStorage.getItem('token')).toBe(relay.jwts.alice);
});

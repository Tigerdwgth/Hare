import { afterEach, beforeEach, expect, test } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DefaultMachineProvider } from '../src/DefaultMachine';
import NewSessionPanel from '../src/NewSessionPanel';
import { DARK, ThemeContext } from '../src/theme';
import type { Profile } from '../src/profile';

let host: HTMLDivElement;
let root: Root;
let created: string[];
const machines = [{ machineId: 'laptop-a', defaultWorkDir: '/home/alice' }, { machineId: 'workbox', defaultWorkDir: '/home/alice' }];
beforeEach(() => {
  host = document.createElement('div'); document.body.append(host); root = createRoot(host); created = [];
});
afterEach(() => { act(() => root.unmount()); host.remove(); localStorage.clear(); });
function render(defaultMachine: string | null, online = machines) {
  const profile: Profile = { username: 'alice', defaultMachine };
  act(() => root.render(<ThemeContext.Provider value={DARK}>
    <DefaultMachineProvider token="" profile={profile} onlineMachines={online} onSaved={() => { throw new Error('This scenario does not save'); }}>
      <NewSessionPanel machines={online} T={DARK} onCreate={mid => { created.push(mid); }} onCancel={() => root.unmount()} />
    </DefaultMachineProvider>
  </ThemeContext.Provider>));
}
const select = () => host.querySelector('select')!;
const button = (text: string) => [...host.querySelectorAll('button')].find(b => b.textContent === text)!;

test('online account default is first and selected, launching uses its exact ID', () => {
  render('workbox');
  expect(select().value).toBe('workbox');
  expect([...select().options].map(o => o.value)).toEqual(['workbox', 'laptop-a']);
  expect(select().options[0].textContent).toContain('默认');
  expect(button('设为默认')).toBeUndefined();
  act(() => button('在这里启动').click());
  expect(created).toEqual(['workbox']);
});
test('offline default is displayed first but cannot be launched; first online is selected', () => {
  render('gpubox1');
  expect(select().value).toBe('laptop-a');
  expect(select().options[0].disabled).toBe(true);
  expect(host.textContent).toContain('默认开发机 gpubox1 离线');
  expect(button('设为默认')).toBeDefined();
});
test('unset account ignores old browser preference', () => {
  localStorage.setItem('preferredMachine', 'workbox');
  render(null);
  expect(select().value).toBe('laptop-a');
  expect(host.textContent).not.toContain('默认开发机 workbox 离线');
});
test('late account profile updates selection; explicit form choice survives machine reports', () => {
  render(null); render('workbox');
  expect(select().value).toBe('workbox');
  act(() => { select().value = 'laptop-a'; select().dispatchEvent(new Event('change', { bubbles: true })); });
  render('workbox', [...machines]);
  expect(select().value).toBe('laptop-a');
  expect(localStorage.getItem('preferredMachine')).toBeNull();
});
test('default disconnect changes fallback; no online machines leaves no launch action', () => {
  render('workbox'); render('workbox', [machines[0]]);
  expect(select().value).toBe('laptop-a');
  render('workbox', []);
  expect(select().value).toBe('');
  expect(button('在这里启动')).toBeUndefined();
});

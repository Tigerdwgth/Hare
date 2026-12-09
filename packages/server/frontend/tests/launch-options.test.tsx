// 开发机专有的启动选项：新建会话表单在内置命令之后列出所选机器自己配的选项，按完整命令行选中，
// 启动时带上完整命令；切到没配的机器就没有这些项。文件浏览器的「在这里启动」菜单同样列出。
import { afterEach, beforeEach, expect, test } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { DefaultMachineProvider } from '../src/DefaultMachine';
import NewSessionPanel from '../src/NewSessionPanel';
import { launchChoices } from '../src/launch-config';
import { DARK, ThemeContext } from '../src/theme';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let created: [string, string, string[]][];
const local = { label: 'claude · local model', command: ['claude', '--settings', '/home/kai/.config/claude-local/settings.json'] };
const machines = [
  { machineId: 'workbox', defaultWorkDir: '/home/kai', launchOptions: [local] },
  { machineId: 'gpubox1', defaultWorkDir: '/home/sam', launchOptions: [] },
];
beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host); created = []; });
afterEach(() => { act(() => root.unmount()); host.remove(); localStorage.clear(); });

function render() {
  act(() => root.render(<ThemeContext.Provider value={DARK}>
    <DefaultMachineProvider token="" profile={{ username: 'kai', defaultMachine: 'workbox' }} onlineMachines={machines} onSaved={() => {}}>
      <NewSessionPanel machines={machines} T={DARK} initialCommand={['claude']}
        onCreate={(machineId, cwd, command) => { created.push([machineId, cwd, command]); }} onCancel={() => {}} />
    </DefaultMachineProvider>
  </ThemeContext.Provider>));
}
const button = (text: string) => [...host.querySelectorAll('button')].find(b => b.textContent === text);
const pressed = () => [...host.querySelectorAll('button[aria-pressed="true"]')].map(b => b.textContent);

test('所选机器自己的启动选项排在内置命令之后，按完整命令行选中，启动时带上完整命令', () => {
  render();
  expect(button(local.label)?.title).toBe(local.command.join(' '));
  expect(pressed(), '同一个程序带不同参数是不同的选项').toEqual(['claude']);
  act(() => button(local.label)!.click());
  expect(pressed()).toEqual([local.label]);
  act(() => button('在这里启动')!.click());
  expect(created).toEqual([['workbox', '/home/kai', local.command]]);
});

test('切到没配启动选项的机器：只剩内置命令', () => {
  render();
  const select = host.querySelector('select')!;
  act(() => { select.value = 'gpubox1'; select.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(button(local.label)).toBeUndefined();
  expect(button('claude')).toBeDefined();
});

test('launchChoices：内置命令在前，机器自己的选项在后；没有机器信息时只有内置命令', () => {
  expect(launchChoices(machines[0]).at(-1)).toEqual({ label: local.label, cmd: local.command });
  expect(launchChoices(undefined).map(c => c.label)).toEqual(['codex', 'claude', 'agy', 'opencode', 'bash', 'zsh']);
});

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { test, expect } from 'vitest';
import FolderLaunch, { folderLaunchDirectory } from '../src/FolderLaunch';
import { ThemeContext, DARK } from '../src/theme';
import { CLI_CMDS } from '../src/launch-config';
import { describeServerMessage } from '../src/i18n/server-errors';

test('a completed launch cannot dismiss the draft opened after cancel', async () => {
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  let closes = 0;
  let confirm!: () => void;
  const render = (id: string) => act(() => root.render(<ThemeContext.Provider value={DARK}>
    <FolderLaunch key={id} machines={[{ machineId: 'workbox', defaultWorkDir: '/work/' + id }]} sessions={[]}
      onLaunch={() => new Promise<void>(resolve => { confirm = resolve; })} onClose={() => { closes++; }} />
  </ThemeContext.Provider>));
  try {
    render('first');
    act(() => [...host.querySelectorAll('button')].find(b => b.textContent === '在这里启动')!.click());
    act(() => [...host.querySelectorAll('button')].find(b => b.textContent === '取消')!.click());
    render('second');
    await act(async () => confirm());
    expect(closes).toBe(1);
    expect(host.querySelector('input')!.value).toBe('/work/second');
  } finally { act(() => root.unmount()); host.remove(); }
});

test('folder launch uses the latest directory on that machine, including pinned sessions; empty machine uses its default', () => {
  const sessions = [
    { machineId: 'workbox', folderId: 'project', cwd: '/home/alice/old', mtime: 1 },
    { machineId: 'workbox', folderId: 'project', cwd: '/home/alice/recent', mtime: 3, pinnedAt: 1 },
    { machineId: 'gpubox1', folderId: 'project', cwd: '/home/alice/train', mtime: 5 },
    { machineId: 'workbox', folderId: 'other', cwd: '/home/alice/other', mtime: 9 },
  ];
  expect(folderLaunchDirectory('project', { machineId: 'workbox', defaultWorkDir: '/home/alice' }, sessions)).toBe('/home/alice/recent');
  expect(folderLaunchDirectory('project', { machineId: 'laptop-a', defaultWorkDir: '/home/alice' }, sessions)).toBe('/home/alice');
});

test('shared launch form selects any online machine, permits editing cwd, and passes folderId with the existing command', async () => {
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const calls: unknown[][] = [];
  const machines = [{ machineId: 'workbox', defaultWorkDir: '/home/alice' }, { machineId: 'gpubox1', defaultWorkDir: '/home/alice/train' }];
  try {
    act(() => root.render(<ThemeContext.Provider value={DARK}><FolderLaunch folderId="project" machines={machines} sessions={[]}
      onLaunch={(...args) => { calls.push(args); }} onClose={() => calls.push(['close'])} /></ThemeContext.Provider>));
    const select = host.querySelector('select')!;
    act(() => { select.value = 'gpubox1'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    const input = host.querySelector('input')!;
    expect(input.value).toBe('/home/alice/train');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '/home/alice/edited');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const buttons = [...host.querySelectorAll('button')];
    for (const option of CLI_CMDS) expect(buttons.some(b => b.textContent === option.label)).toBe(true);
    act(() => buttons.find(b => b.textContent === 'bash')!.click());
    await act(async () => buttons.find(b => b.textContent === '在这里启动')!.click());
    expect(calls).toEqual([['gpubox1', '/home/alice/edited', ['bash'], 'project'], ['close']]);
  } finally { act(() => root.unmount()); host.remove(); }
});

test('directory failure stays in the form, focuses the directory and permits a corrected retry', async () => {
  const dir = '/home/alice/project';
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  let closed = false;
  const requests: { cwd: string; resolve: () => void; reject: (error: Error) => void }[] = [];
  try {
    await act(async () => root.render(<ThemeContext.Provider value={DARK}><FolderLaunch machines={[{ machineId: 'workbox', defaultWorkDir: dir + '/missing' }]} sessions={[]}
      onLaunch={(_mid, cwd) => new Promise<void>((resolve, reject) => {
        requests.push({ cwd, resolve, reject });
      })} onClose={() => { closed = true; }} /></ThemeContext.Provider>));
    const launch = [...host.querySelectorAll('button')].find(b => b.textContent === '在这里启动')!;
    await act(async () => launch.click());
    expect(closed).toBe(false);
    expect(launch.disabled).toBe(true);
    expect(launch.textContent).toBe('正在启动…');
    expect(requests[0].cwd).toBe(dir + '/missing');
    await act(async () => requests[0].reject(new Error(describeServerMessage({
      code: 'launch_directory_missing', params: { path: requests[0].cwd },
    }))));
    expect(closed).toBe(false);
    expect(host.querySelector('[role=alert]')!.textContent).toBe('目录不存在：' + dir + '/missing');
    const input = host.querySelector('input')!;
    expect(document.activeElement).toBe(input);
    expect(launch.disabled).toBe(false);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, dir);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => launch.click());
    expect(requests.map(request => request.cwd)).toEqual([dir + '/missing', dir]);
    expect(closed).toBe(false);
    await act(async () => requests[1].resolve());
    expect(closed).toBe(true);
    expect(host.querySelector('[role=alert]')).toBeNull();
  } finally { act(() => root.unmount()); host.remove(); }
});

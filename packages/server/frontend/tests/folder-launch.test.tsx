import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { test, expect } from 'vitest';
import FolderLaunch, { folderLaunchDirectory } from '../src/FolderLaunch';
import { ThemeContext, DARK } from '../src/theme';
import { CLI_CMDS, DEFAULT_LAUNCH_COMMAND } from '../src/launch-config';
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
  // The directory of the project page comes before that of the last session
  const folders = [{ id: 'project', name: 'Project', roots: [{ machineId: 'gpubox1', path: '/w/train' }, { machineId: 'workbox', path: '/home/alice/site' }] }];
  expect(['workbox', 'gpubox1', 'laptop-a'].map(machineId => folderLaunchDirectory('project', { machineId, defaultWorkDir: '/home/alice' }, sessions, folders)))
    .toEqual(['/home/alice/site', '/w/train', '/home/alice']);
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

test('一般的新建会话默认归入当前会话所在的文件夹：勾着就带上它的 id，取消就不带；目录照旧用来源目录、不换成文件夹最近的目录', async () => {
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const calls: unknown[][] = [];
  const machines = [{ machineId: 'workbox', defaultWorkDir: '/home/alice' }];
  const sessions = [{ machineId: 'workbox', folderId: 'train', cwd: '/home/alice/train', mtime: 9 }];
  const render = (key: string) => act(() => root.render(<ThemeContext.Provider value={DARK}>
    <FolderLaunch key={key} machines={machines} sessions={sessions} sourceDirectory={{ machineId: 'workbox', cwd: '/home/alice/notes' }}
      defaultFolder={{ id: 'train', label: '机械臂 / 训练' }}
      onLaunch={(...args) => { calls.push(args); }} onClose={() => calls.push(['close'])} /></ThemeContext.Provider>));
  const launch = () => [...host.querySelectorAll('button')].find(b => b.textContent === '在这里启动')!;
  try {
    render('a');
    const option = host.querySelector<HTMLLabelElement>('.launch-default-folder')!;
    expect(option.textContent).toBe('归入文件夹：机械臂 / 训练');
    const box = option.querySelector<HTMLInputElement>('input[type=checkbox]')!;
    expect(box.checked).toBe(true);
    expect(host.querySelector<HTMLInputElement>('input:not([type=checkbox])')!.value).toBe('/home/alice/notes');
    await act(async () => launch().click());
    render('b');
    act(() => host.querySelector<HTMLInputElement>('.launch-default-folder input')!.click());
    expect(host.querySelector<HTMLInputElement>('.launch-default-folder input')!.checked).toBe(false);
    await act(async () => launch().click());
    // 启动命令用的是表单默认的，这里只看机器、目录和归入的文件夹
    expect(calls.map(c => c.length === 1 ? c : [c[0], c[1], c[3]])).toEqual([
      ['workbox', '/home/alice/notes', 'train'], ['close'],
      ['workbox', '/home/alice/notes', undefined], ['close'],
    ]);
  } finally { act(() => root.unmount()); host.remove(); }
});

test('从文件夹的 + 起会话不出现默认文件夹选项（一定归到那个文件夹）', () => {
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  try {
    act(() => root.render(<ThemeContext.Provider value={DARK}><FolderLaunch folderId="site" defaultFolder={{ id: 'train', label: '训练' }}
      machines={[{ machineId: 'workbox', defaultWorkDir: '/home/alice' }]} sessions={[]} onLaunch={() => {}} onClose={() => {}} /></ThemeContext.Provider>));
    expect(host.querySelector('.launch-default-folder')).toBeNull();
  } finally { act(() => root.unmount()); host.remove(); }
});

test('opening the dialog selects the directory; Enter launches, but not the Enter that ends an input method composition', async () => {
  const opener = document.createElement('button'); document.body.append(opener); opener.focus();
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const calls: unknown[][] = [];
  const machines = [{ machineId: 'workbox', defaultWorkDir: '/home/alice' }, { machineId: 'gpubox1', defaultWorkDir: '/data' }];
  try {
    act(() => root.render(<ThemeContext.Provider value={DARK}><FolderLaunch machines={machines} sessions={[]}
      defaultFolder={{ id: 'train', label: 'Train' }}
      onLaunch={(...args) => { calls.push(args); }} onClose={() => calls.push(['close'])} /></ThemeContext.Provider>));
    const input = () => host.querySelector<HTMLInputElement>('input[name=cwd]')!;
    expect(document.activeElement).toBe(input());
    expect([input().selectionStart, input().selectionEnd]).toEqual([0, '/home/alice'.length]);

    // Choosing another machine rebuilds the field and leaves the focus on the machine list
    const select = host.querySelector('select')!;
    act(() => { select.focus(); select.value = 'gpubox1'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(input().value).toBe('/data');
    expect(document.activeElement).toBe(select);

    const enter = (init: KeyboardEventInit) => {
      const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init });
      act(() => { input().dispatchEvent(event); });
      return event;
    };
    expect(enter({ isComposing: true }).defaultPrevented).toBe(true);
    expect(enter({}).defaultPrevented).toBe(false);
    // jsdom leaves out the browser's own step from Enter to submitting the form
    await act(async () => input().form!.requestSubmit());
    expect(calls).toEqual([['gpubox1', '/data', DEFAULT_LAUNCH_COMMAND, 'train'], ['close']]);
  } finally { act(() => root.unmount()); host.remove(); }
  expect(document.activeElement).toBe(opener);
  opener.remove();
});

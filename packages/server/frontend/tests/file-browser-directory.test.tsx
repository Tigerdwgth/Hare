import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { replyTimeout } from '../src/awaited-replies';
import FileBrowser from '../src/FileBrowser';
import { requireServer } from './support/server-source';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { startAnnotationDemo } = requireServer('../../tests/helpers/annotation-demo.mts');
let demo: Awaited<ReturnType<typeof startAnnotationDemo>>;
let socket: Awaited<ReturnType<typeof demo.h.browser>>;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeAll(async () => { demo = await startAnnotationDemo(); }, 60000);
afterAll(async () => { await demo.close(); });
beforeEach(async () => {
  localStorage.clear();
  socket = await demo.h.browser('alice');
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  socket.close();
});

async function browse(path: string, onPreviewMd = vi.fn()) {
  await act(async () => root.render(<FileBrowser ws={socket} machines={[{ machineId: 'workbox', defaultWorkDir: path }]}
    activeSessions={[]} onLaunch={vi.fn()} onPreviewMd={onPreviewMd} />));
  await act(async () => {
    await vi.waitFor(() => expect(socket.msgs).toContainEqual(expect.objectContaining({ type: 'dir_entries', path })));
  });
}

test('displays the translated daemon error when a directory listing is denied', async () => {
  await browse(demo.dir + '/alice/.ssh');
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('访问被拒绝');
});

test('directory navigation removes actions for the previous directory while awaiting its listing', async () => {
  await browse(demo.project);
  expect([...host.querySelectorAll('.dir-row')].map(row => row.textContent)).toContain('review.mdvim');
  const transport = demo.h.relay.machines.get('workbox').ws;
  transport.pause();
  try {
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="上一级目录"]')!.click());
    expect(host.querySelector('.dir-row')).toBeNull();
    expect(host.querySelector<HTMLInputElement>('.path-input')!.value).toBe(demo.dir);
  } finally { transport.resume(); }
});

test('document names are focusable native actions that open the selected file', async () => {
  const preview = vi.fn();
  await browse(demo.project, preview);
  const file = [...host.querySelectorAll('button')].find(button => button.textContent === 'review.md');
  expect(file).toBeDefined();
  file!.focus();
  expect(document.activeElement).toBe(file);
  file!.click();
  expect(preview).toHaveBeenCalledWith(demo.md, 'workbox');
});

test('recent directories use the five newest distinct working directories on the selected machine', async () => {
  const sessions = Array.from({ length: 7 }, (_, i) => ({
    machineId: 'workbox', sessionId: `s${i}`, cwd: `${demo.project}/dir${i}`, mtime: i,
  }));
  sessions.push({ machineId: 'laptop-a', sessionId: 'other', cwd: '/work/other', mtime: 9 });
  sessions.push({ machineId: 'workbox', sessionId: 'newest', cwd: demo.project, mtime: 10 });
  sessions.push({ machineId: 'workbox', sessionId: 'duplicate', cwd: demo.project, mtime: 11 });
  const launches: unknown[][] = [];
  await act(async () => root.render(<FileBrowser ws={socket} machines={[{ machineId: 'workbox' }]}
    activeSessions={sessions} onLaunch={(...args: unknown[]) => launches.push(args)} />));
  const dirs = [...host.querySelectorAll<HTMLButtonElement>('.recent-tag')];
  expect(dirs.map(b => b.title)).toEqual([demo.project, ...[6, 5, 4, 3].map(i => `${demo.project}/dir${i}`)]);
  expect(host.querySelector<HTMLInputElement>('.path-input')!.value).toBe(demo.project);
  await act(async () => dirs[1].click());
  expect(launches).toEqual([[`${demo.project}/dir6`, undefined, 'workbox']]);
});

test('an offline machine answers at once: the error is shown with a retry button', async () => {
  await act(async () => root.render(<FileBrowser ws={socket} machines={[{ machineId: 'gpubox1', defaultWorkDir: '/srv/app' }]}
    activeSessions={[]} onLaunch={vi.fn()} onPreviewMd={vi.fn()} />));
  await act(async () => {
    await vi.waitFor(() => expect(socket.msgs).toContainEqual(expect.objectContaining({ type: 'dir_entries', machineId: 'gpubox1' })));
  });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('开发机不在线');
  const before = socket.msgs.length;
  const retry = [...host.querySelectorAll('button')].find(b => b.textContent === '重试');
  expect(retry).toBeDefined();
  const sent: unknown[] = [];
  const send = socket.send.bind(socket);
  socket.send = ((raw: string) => { sent.push(JSON.parse(raw)); send(raw); }) as typeof socket.send;
  await act(async () => retry!.click());
  expect(sent).toEqual([{ type: 'list_dir', machineId: 'gpubox1', path: '/srv/app', requestId: expect.any(String) }]);
  expect(replyTimeout(socket)).toBeGreaterThan(0);   // a listing on its way keeps the dead-connection probe patient
  await act(async () => {
    await vi.waitFor(() => expect(socket.msgs.length).toBeGreaterThan(before));
  });
});

test('a listing that never comes back stops loading after 15 seconds and offers a retry', async () => {
  await browse(demo.project);
  const transport = demo.h.relay.machines.get('workbox').ws;
  transport.pause();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="上一级目录"]')!.click());
    expect(host.textContent).toContain('加载中…');
    await act(async () => { vi.advanceTimersByTime(14_000); });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await act(async () => { vi.advanceTimersByTime(1_000); });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('目录列表没有回应');
    expect([...host.querySelectorAll('button')].some(b => b.textContent === '重试')).toBe(true);
  } finally {
    vi.useRealTimers();
    transport.resume();
  }
  // The late reply still replaces the timeout message.
  await act(async () => {
    await vi.waitFor(() => expect(socket.msgs).toContainEqual(expect.objectContaining({ type: 'dir_entries', path: demo.dir })));
  });
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelectorAll('.dir-row').length).toBeGreaterThan(0);
});

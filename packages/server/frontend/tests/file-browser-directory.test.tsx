import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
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
    historySessions={[]} onLaunch={vi.fn()} onPreviewMd={onPreviewMd} />));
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

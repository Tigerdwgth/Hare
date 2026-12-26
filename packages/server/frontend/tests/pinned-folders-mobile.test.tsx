import { act, type ComponentProps, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { test, expect } from 'vitest';
import { createListPlace } from '../src/mobile/list-place';
import MobileSessionList from '../src/mobile/MobileSessionList';
import { ThemeContext, DARK } from '../src/theme';
import type { ProjectFolder } from '../src/useProjectFolders';
type Session = { machineId: string; sessionId: string; folderId?: string; cwd?: string; pinnedAt?: number; statusPhase?: string };
type Props = Omit<Partial<ComponentProps<typeof MobileSessionList>>, 'folders' | 'folderSessions' | 'pinnedSessions'> & {
  folders: ProjectFolder[]; folderSessions: Session[]; pinnedSessions: Session[];
};
const Mobile = MobileSessionList as unknown as ComponentType<Props>;

test('mobile folder status includes pinned descendants, prioritizes questions and survives collapse', () => {
  localStorage.clear();
  const host = document.createElement('div');
  const root = createRoot(host);
  try {
    act(() => root.render(<ThemeContext.Provider value={DARK}><Mobile place={createListPlace()} sessions={[]} machines={[]}
      folders={[{ id: 'root', name: 'Root', parentId: null }, { id: 'child', name: 'Child', parentId: 'root', pinnedOrder: 0 }]}
      folderSessions={[{ machineId: 'workbox', sessionId: 'main', folderId: 'root', statusPhase: 'working' }]}
      pinnedSessions={[{ machineId: 'laptop-a', sessionId: 'main', folderId: 'child', pinnedAt: 1, statusPhase: 'question' }]}
      openSessionKeys={new Set()} /></ThemeContext.Provider>));
    const row = host.querySelector<HTMLElement>('div[aria-label="文件夹 Root"]')!;
    const status = () => row.querySelector<HTMLElement>('.folder-status');
    expect(status()?.dataset.phase).toBe('question');
    expect(status()?.textContent).toBe('1 等你回答 · 1 工作中');
    act(() => row.click());
    expect(status()?.textContent).toBe('1 等你回答 · 1 工作中');
  } finally { act(() => root.unmount()); }
});

test('mobile session count includes pinned and filed sessions and both row actions are keyboard buttons', () => {
  localStorage.clear();
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  try {
    act(() => root.render(<ThemeContext.Provider value={DARK}><Mobile place={createListPlace()} sessions={[]} machines={[]}
      folders={[{ id: 'project', name: 'Project', parentId: null }]}
      folderSessions={[{ machineId: 'workbox', sessionId: 'filed', folderId: 'project' }]}
      pinnedSessions={[{ machineId: 'workbox', sessionId: 'pinned', pinnedAt: 1 }]}
      openSessionKeys={new Set()} /></ThemeContext.Provider>));
    expect(host.textContent).toContain('会话 2');
    expect(host.querySelector('button[aria-label="filed"]')?.textContent).toContain('filed');
    const expand = [...host.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].find(b => b.closest('[data-folder-id="project"]'))!;
    expect(expand.getAttribute('aria-expanded')).toBe('true');
    act(() => expand.click());
    expect(expand.getAttribute('aria-expanded')).toBe('false');
  } finally { act(() => root.unmount()); host.remove(); }
});

test('moving an ordinary folder down skips pinned siblings in the stored order', () => {
  localStorage.clear();
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host);
  const moves: unknown[][] = [];
  try {
    const folders = [
      { id: 'alpha', name: 'Alpha', parentId: null },
      { id: 'pinned', name: 'Pinned', parentId: null, pinnedOrder: 0 },
      { id: 'beta', name: 'Beta', parentId: null },
    ];
    act(() => root.render(<ThemeContext.Provider value={DARK}><Mobile place={createListPlace()} sessions={[]} machines={[]} folders={folders}
      folderSessions={[]} pinnedSessions={[]} openSessionKeys={new Set()} onMoveFolder={(...args: unknown[]) => moves.push(args)} /></ThemeContext.Provider>));
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label*="Alpha"][aria-label*="操作"]')!.click());
    act(() => [...document.querySelectorAll('button')].find(b => b.textContent === '下移')!.click());
    expect(moves).toEqual([['alpha', null, 2]]);
  } finally { act(() => root.unmount()); host.remove(); }
});

test('mobile folder pins precede pinned sessions and use pin ordering in the action menu', () => {
  localStorage.clear();
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host), calls: unknown[][] = [];
  const folders = [
    { id: 'parent', name: 'Parent', parentId: null },
    { id: 'child', name: 'Child', parentId: 'parent', pinnedOrder: 1 },
    { id: 'sub', name: 'Sub', parentId: 'child' },
    { id: 'first', name: 'First', parentId: null, pinnedOrder: 0 },
  ];
  const click = (el: Element) => act(() => el.dispatchEvent(new MouseEvent('click', { bubbles: true })));
  try {
    act(() => root.render(<ThemeContext.Provider value={DARK}><Mobile place={createListPlace()} sessions={[]} machines={[]} folders={folders}
      folderSessions={[{ machineId: 'workbox', sessionId: 'nested', folderId: 'sub', cwd: '/nested' }]}
      pinnedSessions={[{ machineId: 'gpubox1', sessionId: 'pinned-session', pinnedAt: 1 }]}
      openSessionKeys={new Set()} onPinFolder={(...args: unknown[]) => calls.push(args)} /></ThemeContext.Provider>));
    const text = host.textContent!;
    expect(text.indexOf('First')).toBeLessThan(text.indexOf('Child'));
    expect(text.indexOf('Sub')).toBeLessThan(text.indexOf('pinned-session'));
    expect(text.indexOf('pinned-session')).toBeLessThan(text.indexOf('Parent'));
    const buttons = () => [...document.querySelectorAll('button')];
    const more = buttons().find(b => b.getAttribute('aria-label')?.includes('Child') && b.getAttribute('aria-label')?.includes('操作'))!;
    click(more);
    click(buttons().find(b => b.textContent === '上移')!);
    expect(calls).toEqual([['child', true, 0]]);
    click(more);
    click(buttons().find(b => b.textContent === '取消置顶文件夹')!);
    expect(calls.at(-1)).toEqual(['child', false]);
  } finally { act(() => root.unmount()); host.remove(); }
});

for (const pinned of [false, true]) test(`mobile folder plus opens shared form and preserves destination (pinned=${pinned})`, async () => {
  localStorage.clear();
  const host = document.createElement('div'); document.body.append(host);
  const root = createRoot(host), calls: unknown[][] = [];
  const folders = [
    { id: 'parent', name: 'Parent', parentId: null, ...(pinned ? { pinnedOrder: 0 } : {}) },
    { id: 'child', name: 'Child', parentId: 'parent' },
  ];
  const click = (el: Element) => act(() => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  try {
    act(() => root.render(<ThemeContext.Provider value={DARK}><Mobile place={createListPlace()} sessions={[]} machines={[{ machineId: 'workbox', defaultWorkDir: '/home/alice' }]} folders={folders}
      folderSessions={[]} pinnedSessions={[]} openSessionKeys={new Set()} onCreate={(...args: unknown[]) => calls.push(args)} /></ThemeContext.Provider>));
    for (const [name, id] of [['Parent', 'parent'], ['Child', 'child']]) {
      click(host.querySelector(`[aria-label="文件夹 ${name}"] button[aria-label="在这里新建会话"]`)!);
      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog).not.toBeNull();
      click([...dialog.querySelectorAll('button')].find(b => b.textContent === 'bash')!);
      await act(async () => [...dialog.querySelectorAll('button')].find(b => b.textContent === '在这里启动')!.click());
      expect(calls.at(-1)).toEqual(['workbox', '/home/alice', ['bash'], id]);
      expect(host.querySelector('[aria-label="文件夹 Child"]')).not.toBeNull();
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    }
  } finally { act(() => root.unmount()); host.remove(); }
});

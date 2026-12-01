import { act, type ComponentProps, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { test, expect } from 'vitest';
import MobileSessionList from '../src/mobile/MobileSessionList';
import { ThemeContext, DARK } from '../src/theme';
import type { ProjectFolder } from '../src/useProjectFolders';
type Session = { machineId: string; sessionId: string; folderId?: string; cwd?: string; pinnedAt?: number };
type Props = Omit<Partial<ComponentProps<typeof MobileSessionList>>, 'folders' | 'folderSessions' | 'pinnedSessions'> & {
  folders: ProjectFolder[]; folderSessions: Session[]; pinnedSessions: Session[];
};
const Mobile = MobileSessionList as unknown as ComponentType<Props>;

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
    act(() => root.render(<ThemeContext.Provider value={DARK}><Mobile sessions={[]} machines={[]} folders={folders}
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

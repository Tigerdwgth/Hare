import { act, type ComponentProps, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test } from 'vitest';
import { createListPlace } from '../src/mobile/list-place';
import SessionTabs from '../src/SessionTabs';
import MobileSessionList from '../src/mobile/MobileSessionList';
import { ThemeContext, DARK } from '../src/theme';
import { compareSessionActivity } from '../src/session-list-utils';
import type { ProjectFolder } from '../src/useProjectFolders';

const sessions = [
  { machineId: 'workbox', sessionId: 'old', cwd: '/old', mtime: 1000 },
  { machineId: 'gpubox1', sessionId: 'main', cwd: '/gpu', mtime: 3000 },
  { machineId: 'workbox', sessionId: 'main', cwd: '/work', mtime: '1970-01-01T00:00:04.000Z' },
  { machineId: 'gpubox1', sessionId: 'alpha', cwd: '/alpha', mtime: 3000 },
];
const Tabs = SessionTabs as ComponentType<Partial<ComponentProps<typeof SessionTabs>>>;
type MobileProps = Omit<Partial<ComponentProps<typeof MobileSessionList>>, 'folderSessions' | 'folders'> & {
  folderSessions?: { machineId: string; sessionId: string }[];
  folders?: ProjectFolder[];
};
const Mobile = MobileSessionList as unknown as ComponentType<MobileProps>;

test('activity order interleaves machines, accepts ISO restore time and breaks ties by machine and name', () => {
  expect([...sessions].sort(compareSessionActivity).map(s => s.cwd)).toEqual(['/work', '/alpha', '/gpu', '/old']);
  expect(sessions.map(s => s.cwd)).toEqual(['/old', '/gpu', '/work', '/alpha']);
  expect(compareSessionActivity({ ...sessions[0], mtime: undefined }, sessions[0])).toBeGreaterThan(0);
});

test('desktop search finds a session in a collapsed project and opens it with Enter', () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const opened: string[] = [];
  try {
    act(() => root.render(<Tabs activeSessions={sessions.map(s => ({ ...s, folderId: 'project' }))}
      projectFolders={[{ id: 'project', name: 'Project', parentId: null }]}
      onOpen={(mid: string, sid: string) => opened.push(mid + '/' + sid)} />));
    act(() => host.querySelector<HTMLElement>('.folder-row')!.click());
    expect(host.querySelector('.sess-item')).toBeNull();
    const search = host.querySelector<HTMLInputElement>('input[type=search]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, '/gpu');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const rows = host.querySelectorAll<HTMLElement>('.sess-item');
    expect(rows).toHaveLength(1);
    act(() => rows[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    expect(opened).toEqual(['gpubox1/main']);
  } finally { act(() => root.unmount()); host.remove(); }
});

for (const mobile of [false, true]) {
  test(`${mobile ? 'mobile' : 'desktop'} shows the dev-machine invitation action only to administrators in an empty list`, () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    const render = (isAdmin: boolean) => act(() => root.render(mobile
      ? <Mobile place={createListPlace()} onBusy={() => {}} isAdmin={isAdmin} sessions={[]} machines={[]} openSessionKeys={new Set()} />
      : <Tabs isAdmin={isAdmin} activeSessions={[]} machines={[]} />));
    try {
      render(false);
      const empty = host.querySelector('.empty-sessions')!;
      expect(empty.textContent).toContain('没有在线的开发机');
      expect(empty.textContent).toContain('请让管理员发一个邀请码');
      expect(empty.querySelector('button')).toBeNull();
      render(true);
      expect(empty.querySelector('button')?.textContent).toBe('添加开发机');
      expect(empty.textContent).toContain('用邀请码连接开发机');
    } finally {
      act(() => root.unmount());
    }
  });

  test(`${mobile ? 'mobile' : 'desktop'} keeps a sorted Needs you group alongside folder membership and refreshes completion reads`, () => {
    const host = document.createElement('div');
    const root = createRoot(host);
    localStorage.clear();
    const folders = [{ id: 'project', parentId: null, name: 'Project' }];
    const entry = (id: string, statusPhase: string, statusAt: number, completionUnread = false) =>
      ({ machineId: 'workbox', sessionId: id, cwd: '/work/' + id, folderId: 'project', statusPhase, statusAt, completionUnread });
    const entries = [entry('recent-done', 'done', 400, true), entry('first', 'permission', 150),
      entry('question', 'question', 200), entry('second', 'permission', 100), entry('old-done', 'done', 80)];
    const render = (rows: typeof entries) => act(() => root.render(mobile
      ? <Mobile place={createListPlace()} onBusy={() => {}} folders={folders} folderSessions={rows} sessions={[]} machines={[]} openSessionKeys={new Set()} />
      : <Tabs projectFolders={folders} activeSessions={rows} />));
    try {
      render(entries);
      const attention = host.querySelector('section[aria-label="需要你（4）"]')!;
      expect([...attention.querySelectorAll('.sess-name')].map(e => e.textContent)).toEqual(['first', 'second', 'question', 'recent-done']);
      expect(attention.querySelector('[role=img][aria-label="等你回答"]')).toBeTruthy();
      expect(attention.querySelector('[role=img][aria-label="已完成"] [data-icon="check"]')).toBeTruthy();
      expect(host.querySelector('.folder-status')?.textContent).toBe('2 等你确认 · 1 等你回答 · 2 已完成');
      expect(host.querySelectorAll('.sess-name')).toHaveLength(9);
      render(entries.map(s => ({ ...s, completionUnread: false })));
      expect(host.querySelector('section[aria-label="需要你（3）"]')?.textContent).not.toContain('recent-done');
      render([entries[4]]);
      expect(host.querySelector('.needs-you')).toBeNull();
      expect(host.querySelector('.sess-name')?.textContent).toBe('old-done');
    } finally {
      act(() => root.unmount());
    }
  });

  test(`${mobile ? 'mobile' : 'desktop'} renders the same flat order and machine labels`, () => {
    const host = document.createElement('div'); document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => root.render(<ThemeContext.Provider value={DARK}>
        {mobile ? <Mobile place={createListPlace()} onBusy={() => {}} sessions={sessions} machines={[]} openSessionKeys={new Set()} />
          : <Tabs activeSessions={sessions} />}
      </ThemeContext.Provider>));
      const labels = [...host.querySelectorAll('[title^="开发机 "]')];
      expect(labels.map(e => e.textContent)).toEqual(['workbox', 'gpubox1', 'gpubox1', 'workbox']);
      const text = host.textContent!;
      expect(text.indexOf('/work')).toBeLessThan(text.indexOf('/alpha'));
      expect(text.indexOf('/alpha')).toBeLessThan(text.indexOf('/gpu'));
      expect(text.indexOf('/gpu')).toBeLessThan(text.indexOf('/old'));
      expect(host.querySelector('button.machine-toggle')).toBeNull();
    } finally { act(() => root.unmount()); host.remove(); }
  });
}

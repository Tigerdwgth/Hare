import { act, type ComponentProps, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test } from 'vitest';
import SessionTabs from '../src/SessionTabs';
import MobileSessionList from '../src/mobile/MobileSessionList';
import { ThemeContext, DARK } from '../src/theme';
import { compareSessionActivity } from '../src/session-list-utils';

const sessions = [
  { machineId: 'workbox', sessionId: 'old', cwd: '/old', mtime: 1000 },
  { machineId: 'gpubox1', sessionId: 'main', cwd: '/gpu', mtime: 3000 },
  { machineId: 'workbox', sessionId: 'main', cwd: '/work', mtime: '1970-01-01T00:00:04.000Z' },
  { machineId: 'gpubox1', sessionId: 'alpha', cwd: '/alpha', mtime: 3000 },
];
const Tabs = SessionTabs as ComponentType<Partial<ComponentProps<typeof SessionTabs>>>;
const Mobile = MobileSessionList as ComponentType<Partial<ComponentProps<typeof MobileSessionList>>>;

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
      historySessions={[]} projectFolders={[{ id: 'project', name: 'Project', parentId: null }]}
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
  test(`${mobile ? 'mobile' : 'desktop'} renders the same flat order and machine labels`, () => {
    const host = document.createElement('div'); document.body.append(host);
    const root = createRoot(host);
    try {
      act(() => root.render(<ThemeContext.Provider value={DARK}>
        {mobile ? <Mobile sessions={sessions} machines={[]} openSessionKeys={new Set()} />
          : <Tabs activeSessions={sessions} historySessions={[]} />}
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

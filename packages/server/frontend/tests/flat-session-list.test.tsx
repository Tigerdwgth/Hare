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

import { act, type ComponentProps, type ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test } from 'vitest';
import { createListPlace } from '../src/mobile/list-place';
import SessionTabs from '../src/SessionTabs';
import MobileSessionList from '../src/mobile/MobileSessionList';
import { ThemeContext, DARK } from '../src/theme';

const Tabs = SessionTabs as ComponentType<Partial<ComponentProps<typeof SessionTabs>>>;
const Mobile = MobileSessionList as ComponentType<Partial<ComponentProps<typeof MobileSessionList>>>;
const session = { machineId: 'workbox', sessionId: 'main', cwd: '/work/demo', tool: 'claude' };

for (const mobile of [false, true]) {
  test(`${mobile ? 'mobile' : 'desktop'} message badge opens session messages without opening its terminal; menu also works without unread messages`, () => {
    const host = document.createElement('div'); document.body.append(host);
    const root = createRoot(host);
    const viewed: string[][] = [];
    let opened = 0;
    const onViewMessages = (machine: string, id: string) => { viewed.push([machine, id]); };
    const render = (unread: number) => act(() => root.render(<ThemeContext.Provider value={DARK}>
      {mobile ? <Mobile place={createListPlace()} sessions={[session]} machines={[]} openSessionKeys={new Set()}
        messageBadges={new Map([['workbox::main', { unread, awaiting: false, queued: 0, queuedReasons: [] }]])}
        onViewMessages={onViewMessages} onOpen={() => { opened++; }} />
        : <Tabs activeSessions={[session]}
          messageBadges={new Map([['workbox::main', { unread, awaiting: false, queued: 0, queuedReasons: [] }]])}
          onViewMessages={onViewMessages} onOpen={() => { opened++; }} />}
    </ThemeContext.Provider>));
    try {
      render(2);
      act(() => (host.querySelector('.sess-msg-badge') as HTMLButtonElement).click());
      expect(viewed).toEqual([['workbox', 'main']]);
      expect(opened).toBe(0);
      render(0);
      expect(host.querySelector('.sess-msg-badge')).toBeNull();
      act(() => {
        if (mobile) (host.querySelector('[aria-label="会话操作"]') as HTMLButtonElement).click();
        else host.querySelector('.sess-item')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      });
      const menu = mobile
        ? [...document.querySelectorAll('button')].find(e => e.textContent!.includes('消息') && !e.textContent!.includes('关闭'))
        : [...document.querySelectorAll<HTMLElement>('.hare-pop > div')].find(e => e.textContent === '查看消息');
      expect(menu).toBeTruthy();
      act(() => menu!.click());
      expect(viewed).toEqual([['workbox', 'main'], ['workbox', 'main']]);
      expect(opened).toBe(0);
    } finally { act(() => root.unmount()); host.remove(); }
  });
}

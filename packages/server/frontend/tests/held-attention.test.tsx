// 「需要你」：一个会话占一行；刚点开的那一行在指针离开列表之前留在原处；重名的会话分得清。
// 渲染真的 SessionTabs。点开之后 relay 会把「看过了」推回来，这里由 onOpen 换一份会话列表来表示；
// 真 relay、真鼠标双击的那一遍在 tests/crowded-layout-browser.test.mts。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import SessionTabsJs from '../src/SessionTabs.jsx';
import { ThemeContext, DARK } from '../src/theme.js';
import { inPlace } from '../src/useHeldAttention';
import { $, $$, must } from './support/dom';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const SessionTabs = SessionTabsJs as unknown as ComponentType<Record<string, unknown>>;

type Session = { machineId: string; sessionId: string; cwd: string; statusPhase: string; statusAt: number; completionUnread?: boolean; [field: string]: unknown };
const done = (sessionId: string, statusAt: number, extra: object = {}): Session => ({
  machineId: 'workbox', sessionId, cwd: `/work/${sessionId}`, tool: 'claude', statusPhase: 'done', completionUnread: true, statusAt, mtime: Date.now() - 600_000, ...extra });

let host: HTMLDivElement, root: Root, sessions: Session[], active: { machineId: string; sessionId: string } | null, opened: string[];

beforeEach(() => {
  localStorage.clear();
  opened = [];
  active = null;
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

function render(next: Session[] = sessions) {
  sessions = next;
  act(() => root.render(<ThemeContext.Provider value={DARK}>
    <SessionTabs selfUsername="alice" activeSessions={sessions} openTerminals={active ? [active] : []} active={active} projectFolders={[]}
      onStop={() => {}} onClose={() => { active = null; render(); }} onNeedsYouHidden={() => {}}
      onOpen={(machineId: string, sessionId: string) => {
        opened.push(sessionId);
        active = { machineId, sessionId };
        render(sessions.map(s => s.machineId === machineId && s.sessionId === sessionId ? { ...s, completionUnread: false } : s));
      }} />
  </ThemeContext.Provider>));
}
const fire = (el: Element, type: string, init: MouseEventInit = {}) => act(() => { el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, ...init })); });
const pointerIn = () => fire($(host, '.session-scroller'), 'mouseover', { relatedTarget: document.body });
const pointerOut = () => fire($(host, '.session-scroller'), 'mouseout', { relatedTarget: document.body });
const pointer = (type: string, on: Element) => act(() => { on.dispatchEvent(new MouseEvent(type, { bubbles: true })); });
const needed = () => $$(host, '.needs-you .sess-item');
const names = () => needed().map(row => must(row.dataset.sessionKey, 'key').split('::')[1]);
const row = (sessionId: string) => must(needed().find(r => r.dataset.sessionKey === `workbox::${sessionId}`), sessionId);

describe('a row that was just opened', () => {
  beforeEach(() => render([done('first', 30), done('second', 20), done('third', 10)]));

  test('stays in its place, shown as the open one, until the pointer has left the list', () => {
    pointerIn();
    fire(row('first'), 'click');
    expect(names()).toEqual(['first', 'second', 'third']);
    expect($(host, '.needs-you h3').textContent).toContain('3');
    expect(row('first').querySelector('[aria-current]')).not.toBeNull();
    pointerOut();
    expect(names()).toEqual(['second', 'third']);
  });

  test('every row opened during one stay is held: letting go of the first would move the others', () => {
    pointerIn();
    fire(row('first'), 'click');
    fire(row('second'), 'click');
    expect(names()).toEqual(['first', 'second', 'third']);
    pointerOut();
    expect(names()).toEqual(['third']);
  });

  test('is held as well when it is opened from its row further down the list', () => {
    pointerIn();
    fire(must($$(host, '.unfiled-list .sess-item').find(r => r.dataset.sessionKey === 'workbox::second'), 'row'), 'click');
    expect(names()).toEqual(['first', 'second', 'third']);
  });

  test('goes at once when its session ends or the user hides it from here', () => {
    pointerIn();
    fire(row('first'), 'click');
    fire(row('second'), 'click');
    render(sessions.filter(s => s.sessionId !== 'first'));
    expect(names()).toEqual(['second', 'third']);
    render(sessions.map(s => s.sessionId === 'second' ? { ...s, hideFromNeedsYou: true } : s));
    expect(names()).toEqual(['third']);
  });

  test.each(['pointermove', 'pointerdown'])('goes with the first %s outside the list when the browser did not say that the pointer left', type => {
    pointerIn();
    fire(row('first'), 'click');
    pointer(type, row('second'));
    expect(names()).toEqual(['first', 'second', 'third']);
    pointer(type, document.body);
    expect(names()).toEqual(['second', 'third']);
  });

  test('stays while the pointer is in the menu of the list, and its section with it', async () => {
    render([done('first', 30)]);
    pointerIn();
    fire(row('first'), 'click');
    fire(row('first'), 'contextmenu', { clientX: 10, clientY: 10 });
    const menu = await vi.waitFor(() => $(document.body, '[role=menu]'));
    expect(host.contains(menu)).toBe(false);
    pointer('pointermove', menu);
    expect(names()).toEqual(['first']);
    pointer('pointermove', document.body);
    expect(needed()).toEqual([]);
  });

  test('stays while its name is being typed, and goes when that is done', async () => {
    pointerIn();
    fire(row('first'), 'click');
    fire(row('first'), 'contextmenu', { clientX: 10, clientY: 10 });
    fire(await vi.waitFor(() => must($$(document.body, '[role=menuitem]').find(item => item.textContent?.startsWith('重命名')), 'rename')), 'click');
    const field = $(row('first'), 'input');
    pointerOut();
    pointer('pointermove', document.body);
    expect(row('first').contains(field)).toBe(true);
    act(() => { field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    pointer('pointermove', document.body);
    expect(names()).toEqual(['second', 'third']);
  });

  test('goes at once when it was opened without the pointer', () => {
    fire(row('first'), 'click');
    expect(names()).toEqual(['second', 'third']);
  });

  test('the second press of a double click does not close the session that the first one opened', () => {
    pointerIn();
    fire(row('first'), 'click', { detail: 1 });
    fire($(row('first'), 'button[title^="关闭"]'), 'click', { detail: 2 });
    expect(opened).toEqual(['first']);
    expect(active).toEqual({ machineId: 'workbox', sessionId: 'first' });
    fire($(row('first'), 'button[title^="关闭"]'), 'click', { detail: 1 });
    expect(active).toBeNull();
  });

  test('a new question comes on top without moving what stands around the held row', () => {
    const at = (sessionId: string) => ({ machineId: 'workbox', sessionId });
    const order = ['a', 'b', 'c'].map(id => `workbox::${id}`);
    expect(inPlace([at('new'), at('a'), at('c')], [at('b')], order).map(s => s.sessionId)).toEqual(['new', 'a', 'b', 'c']);
    expect(inPlace([at('c')], [at('a'), at('b')], order).map(s => s.sessionId)).toEqual(['a', 'b', 'c']);
    expect(inPlace([], [at('b')], order).map(s => s.sessionId)).toEqual(['b']);
  });
});

describe('what a row says', () => {
  test('one line: what it waits for, or how long ago it finished; the rest is in the tooltip', () => {
    render([done('api', 5), { ...done('deploy', 9), statusPhase: 'permission' }, { ...done('review', 8), statusPhase: 'question' },
      done('shop', 1, { git: { root: '/work/shop', repoRoot: '/work/shop', repoName: 'shop', branch: 'main', head: 'c09a5e8', linked: false, worktree: null } })]);
    expect(needed().map(r => r.children.length)).toEqual([1, 1, 1, 1]);
    expect(row('deploy').textContent).toBe('deploy等你确认');
    expect(row('review').textContent).toBe('review等你回答');
    expect($(row('api'), '.sess-time').textContent).not.toBe('');
    expect(row('api').querySelector('.sess-status-text')).toBeNull();
    expect($(row('shop'), '.sess-name').title.split('\n')).toEqual(['shop', 'workbox/shop', 'Claude', '仓库：shop（/work/shop）', '分支：main', '/work/shop']);
  });

  test('two sessions of one name: the machine tells them apart, on one machine a part of the id', () => {
    const untitled = (machineId: string, sessionId: string, statusAt: number) => done(sessionId, statusAt, { machineId, cwd: '/home/alice/shop' });
    render([untitled('workbox', 'new-claude-1766490001234', 9), untitled('workbox', 'new-claude-1766490005678', 8), untitled('laptop-a.example.com', 'new-claude-1766490009999', 7),
      done('notes', 6), done('shop', 5, { machineId: 'gpubox1' })]);
    expect(needed().map(r => [$(r, '.sess-name').textContent, r.querySelector('.sess-mark')?.textContent])).toEqual([
      ['shop1234', '1234'], ['shop5678', '5678'], ['shoplaptop-a', 'laptop-a'], ['notes', undefined], ['shopgpubox1', 'gpubox1'],
    ]);
  });

  test('sessions with chosen names show the part of the name that differs, and their buttons say which one they mean', () => {
    const title = 'Fix the rounding';
    render([done('cart-rounding-tests', 9, { title }), done('cart-rounding-second-try', 8, { title }), done('notes', 7, { title: 'Notes' })]);
    expect(needed().map(r => r.querySelector('.sess-mark')?.textContent)).toEqual(['tests', 'second-try', undefined]);
    expect(needed().map(r => $(r, '.sess-stop').getAttribute('aria-label')?.split('workbox:')[1])).toEqual([
      'Fix the rounding · tests', 'Fix the rounding · second-try', 'Notes']);
  });

  test('titles of agents are marked once, not twice', () => {
    render([done('a', 9, { title: 'Fix login' }), done('b', 8, { title: 'Fix login', machineId: 'laptop-a' })]);
    expect(needed().map(r => $(r, '.sess-name').textContent)).toEqual(['Fix loginworkbox', 'Fix loginlaptop-a']);
  });

  test('exactly the rows of the open session carry aria-current, and no row says 已选中 or 已打开', () => {
    render([done('api', 9), done('web', 8)]);
    pointerIn();
    fire(row('api'), 'click');
    fire(row('web'), 'click');
    expect($$(host, '[aria-current]').map(e => must(e.closest<HTMLElement>('.sess-item'), 'row').dataset.sessionKey)).toEqual(['workbox::web', 'workbox::web']);
    expect(host.textContent).not.toMatch(/已选中|已打开/);
  });
});

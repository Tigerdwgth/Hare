// 会话右键菜单在视口里的落点：项目文件夹一多，菜单项就有几十条。
//
// 原来的定位按「条数 × 30px」从点击处往上扣，没有下限 —— 800px 高的窗口、50 个文件夹，
// 整个菜单被推到视口上方，一项都看不见；菜单自带的 maxHeight 也没参与定位；
// 想在菜单里滚动找文件夹，「滚动即关闭」又先把它关了。
//
// SessionTabs / ContextMenu 是真组件、事件是真派发。jsdom 没有布局，这里只补浏览器会量到的那一个矩形：
// 菜单的高度 = 内容高度（每项 30px、分隔线 9px、上下内边距 8px）与它自己 max-height 的较小者，
// 位置取它 style 里的 top / left —— 和浏览器对 position:fixed + max-height + overflow:auto 的排版一致。
import { act, useState } from 'react';
import type { ComponentProps, ComponentType } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { describe, beforeEach, afterEach, test, expect, vi } from 'vitest';
import SessionTabs from '../src/SessionTabs.jsx';
import ContextMenu from '../src/ContextMenu.jsx';
import { placeContextMenu, placeSubmenu } from '../src/menu-placement.js';
import { ThemeContext, DARK } from '../src/theme.js';
import type { ProjectFolder } from '../src/useProjectFolders';
import { useConfirm } from '../src/useConfirm';
import { ConfirmHost } from './support/confirm-host';
import { $, $$, must } from './support/dom';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// SessionTabs 是 JS 组件，没写默认值的 prop 都被推成必填；这里只给菜单要用的几个（见 docs/typescript.md 4.3）
const Tabs = SessionTabs as ComponentType<Partial<ComponentProps<typeof SessionTabs>>>;

const VIEWPORT = { width: 1280, height: 800 };
const ITEM_H = 30;
const SEPARATOR_H = 9;
const PADDING_Y = 8;
const MENU_W = 200;

const FOLDERS: ProjectFolder[] = Array.from({ length: 50 }, (_, i) => ({ id: `f${i}`, name: `项目${i + 1}`, parentId: null }));
const SESSIONS = [{ machineId: 'workbox', sessionId: 'eval', cwd: '/work/eval', folderId: null, isRunning: true }];

/** 把 max-height（px / vh）换成像素 */
function maxHeightPx(el: HTMLElement): number {
  const v = el.style.maxHeight;
  if (v.endsWith('vh')) return (parseFloat(v) / 100) * window.innerHeight;
  if (v.endsWith('px')) return parseFloat(v);
  return Infinity;
}

/** 浏览器给这个菜单排出来的矩形（见文件头） */
function menuRect(el: HTMLElement): DOMRect {
  const kids = Array.from(el.children);
  const content = PADDING_Y + kids.reduce((h, k) => h + (k.getAttribute('role') === 'separator' ? SEPARATOR_H : ITEM_H), 0);
  const height = Math.min(content, maxHeightPx(el));
  const top = parseFloat(el.style.top) || 0;
  const left = parseFloat(el.style.left) || 0;
  return { top, left, width: MENU_W, height, bottom: top + height, right: left + MENU_W, x: left, y: top, toJSON: () => ({}) };
}

let host: HTMLDivElement; let root: Root;
let origRect: typeof HTMLElement.prototype.getBoundingClientRect;
let origSize: { w: number; h: number };

beforeEach(() => {
  localStorage.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  origSize = { w: window.innerWidth, h: window.innerHeight };
  window.innerWidth = VIEWPORT.width;
  window.innerHeight = VIEWPORT.height;
  origRect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function rect(this: HTMLElement) {
    return this.classList.contains('hare-pop') ? menuRect(this) : origRect.call(this);
  };
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  HTMLElement.prototype.getBoundingClientRect = origRect;
  window.innerWidth = origSize.w;
  window.innerHeight = origSize.h;
});

const menu = () => document.querySelector<HTMLElement>('.hare-pop');
const rightClickAt = (el: Element, x: number, y: number) => act(() => {
  el.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
});

function renderTabs() {
  act(() => root.render(
    <ThemeContext.Provider value={DARK}>
      <Tabs
        selfUsername="kai" activeSessions={SESSIONS} projectFolders={FOLDERS} openTerminals={[]}
        active={null} onOpen={() => {}} onPinSession={() => {}} onMoveSession={() => {}}
      />
    </ThemeContext.Provider>
  ));
}

describe('会话右键菜单：50 个项目文件夹、800px 高的窗口', () => {
  test('在窗口底部附近右键：主菜单和「移动到文件夹」子菜单都在视口里（顶边 ≥ 0、底边 ≤ 窗口高），50 个文件夹在子菜单里滚', () => {
    renderTabs();
    const row = must($$(host, '.sess-item').find(r => r.textContent?.includes('eval')), '会话 eval 的行');
    rightClickAt(row, 300, 780);
    const el = must(menu(), '右键菜单');
    const inViewport = (r: DOMRect) => {
      expect(r.top).toBeGreaterThanOrEqual(0);
      expect(r.bottom).toBeLessThanOrEqual(VIEWPORT.height);
      expect(r.left).toBeGreaterThanOrEqual(0);
      expect(r.right).toBeLessThanOrEqual(VIEWPORT.width);
    };
    inViewport(el.getBoundingClientRect());
    const parent = must($$(el, ':scope > div').find(d => d.textContent === '移动到文件夹'), '「移动到文件夹」');
    act(() => { parent.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    const sub = must(document.querySelector<HTMLElement>('.hare-submenu'), '子菜单');
    expect($$(sub, ':scope > div').filter(d => d.querySelector('[data-icon="folder"]')).length).toBe(50);
    inViewport(sub.getBoundingClientRect());
    expect(sub.style.overflowY).toBe('auto');
  });

  test('在窗口顶部右键：菜单从点击处往下展开，不被往上推', () => {
    renderTabs();
    const row = must($$(host, '.sess-item').find(r => r.textContent?.includes('eval')), '会话 eval 的行');
    rightClickAt(row, 300, 40);
    expect(must(menu(), '右键菜单').getBoundingClientRect().top).toBe(40);
  });

  test('在子菜单里滚动找文件夹不会把菜单关掉；主菜单滚动只收起子菜单；菜单外面的滚动照旧关掉它', () => {
    renderTabs();
    const row = must($$(host, '.sess-item').find(r => r.textContent?.includes('eval')), '会话 eval 的行');
    rightClickAt(row, 300, 780);
    const el = must(menu(), '右键菜单');
    act(() => { el.dispatchEvent(new window.Event('scroll')); });   // 元素自身的滚动不冒泡，捕获阶段照样能收到
    expect(menu()).toBe(el);
    const parent = must($$(el, ':scope > div').find(d => d.textContent === '移动到文件夹'), '「移动到文件夹」');
    act(() => { parent.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    const sub = must(document.querySelector<HTMLElement>('.hare-submenu'), '子菜单');
    act(() => { sub.dispatchEvent(new window.Event('scroll')); });
    expect(menu()).toBe(el);
    expect(document.querySelector('.hare-submenu')).toBe(sub);
    // 主菜单自己滚了：子菜单对着的那一项已经挪走，子菜单收起，主菜单留着
    act(() => { el.dispatchEvent(new window.Event('scroll')); });
    expect(menu()).toBe(el);
    expect(document.querySelector('.hare-submenu')).toBeNull();
    act(() => { parent.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    expect(document.querySelector('.hare-submenu')).not.toBeNull();
    act(() => { host.dispatchEvent(new window.Event('scroll')); });
    expect(menu()).toBeNull();
    expect(document.querySelector('.hare-submenu')).toBeNull();
  });
});

describe('ContextMenu 本身', () => {
  test('靠右下角右键：往左、往上让出自己的真实尺寸；分隔线算 separator', () => {
    const items = [{ label: '改名', onClick: () => {} }, null, { label: '删除', onClick: () => {}, danger: true }];
    act(() => root.render(
      <ThemeContext.Provider value={DARK}>
        <ContextMenu x={1270} y={795} items={items} onClose={() => {}} />
      </ThemeContext.Provider>
    ));
    const el = must(menu(), '右键菜单');
    expect($(el, '[role="separator"]')).toBeTruthy();
    const r = el.getBoundingClientRect();
    expect(r.right).toBeLessThanOrEqual(VIEWPORT.width - 8);
    expect(r.bottom).toBeLessThanOrEqual(VIEWPORT.height - 8);
  });

  test('placeContextMenu：放得下就贴着点击处；放不下往回推；比视口还大时顶边留在视口里', () => {
    const vp = { width: 1000, height: 800 };
    expect(placeContextMenu({ x: 100, y: 100 }, { width: 200, height: 300 }, vp)).toEqual({ left: 100, top: 100 });
    expect(placeContextMenu({ x: 950, y: 700 }, { width: 200, height: 300 }, vp)).toEqual({ left: 792, top: 492 });
    expect(placeContextMenu({ x: 100, y: 700 }, { width: 200, height: 2000 }, vp)).toEqual({ left: 100, top: 8 });
  });
});

describe('placeSubmenu', () => {
  const viewport = { width: 1000, height: 800 };
  const menu = { width: 220, height: 300 };
  test('默认贴在那一项右边、顶边对齐（往上让 4px 与菜单内边距对齐）', () => {
    expect(placeSubmenu({ left: 100, right: 300, top: 200 }, menu, viewport)).toEqual({ left: 304, top: 196 });
  });
  test('右边放不下就翻到左边；下面放不下往上推，推到顶为止', () => {
    expect(placeSubmenu({ left: 700, right: 900, top: 700 }, menu, viewport)).toEqual({ left: 476, top: 492 });
    expect(placeSubmenu({ left: 100, right: 300, top: 50 }, { width: 220, height: 900 }, viewport)).toEqual({ left: 304, top: 8 });
  });
});

test('closing a dialog that a context menu opened returns the focus to where the menu was opened', async () => {
  // jsdom has no layout: give every element a rectangle, the dialog uses it to tell which ones can take the focus
  const rects = vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  function Row() {
    const confirm = useConfirm();
    const [menu, setMenu] = useState(false);
    const ask = () => confirm({ title: 'Stop', message: 'Stop it?', confirmLabel: 'Stop', onConfirm: () => {} });
    const items = [{ label: 'Stop', onClick: ask }, { label: 'More', submenu: { items: [{ label: 'Stop too', onClick: ask }] } }];
    return <><button onClick={() => setMenu(true)}>notes</button>{menu && <ContextMenu x={1} y={1} items={items} onClose={() => setMenu(false)} />}</>;
  }
  act(() => root.render(<ThemeContext.Provider value={DARK}><ConfirmHost><Row /></ConfirmHost></ThemeContext.Provider>));
  const row = $(host, 'button');
  const item = (text: string) => must([...document.querySelectorAll<HTMLElement>('[role=menuitem]')].find(el => el.textContent === text), text);
  for (const path of [['Stop'], ['More', 'Stop too']]) {
    row.focus();
    await act(async () => row.click());
    for (const text of path) await act(async () => item(text).click());
    const dialog = must(document.querySelector('[role=alertdialog]'), 'confirmation');
    expect(dialog.contains(document.activeElement)).toBe(true);
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(document.querySelector('[role=alertdialog]')).toBeNull();
    expect(document.activeElement).toBe(row);
  }
  rects.mockRestore();
});

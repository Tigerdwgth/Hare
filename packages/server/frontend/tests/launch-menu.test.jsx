// 目录页「▶ 启动」菜单必须整个落在可视区内。
//
// 走查 d15：菜单以 right:0 对齐 ▶ 按钮横排一行，向左伸出侧栏，被裁掉，codex 那一头完全看不到。
// FileBrowser 是真组件；jsdom 没有布局，只给 ▶ 按钮和菜单补上浏览器里会量到的矩形。

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import FileBrowser from '../src/FileBrowser.jsx';
import { placeLaunchMenu } from '../src/menu-placement.js';
import { CLI_CMDS } from '../src/launch-config.js';
import { FakeWebSocket } from './support/dashboard-harness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const VIEWPORT = { width: 1024, height: 700 };
// 侧栏 240px 宽，路径栏的 ▶ 在侧栏右缘附近
const ANCHOR = { left: 214, right: 230, top: 120, bottom: 136, width: 16, height: 16 };
// 菜单的真实尺寸：浏览器里由内容撑开，这里按六个选项竖排的大小给
const MENU = { width: 96, height: 180 };

let host;
let root;
let origRect;
let origSize;

beforeEach(() => {
  localStorage.clear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  origRect = HTMLElement.prototype.getBoundingClientRect;
  origSize = { w: window.innerWidth, h: window.innerHeight };
  window.innerWidth = VIEWPORT.width;
  window.innerHeight = VIEWPORT.height;
  HTMLElement.prototype.getBoundingClientRect = function rect() {
    if (this.matches('button.dir-launch')) return { ...ANCHOR, x: ANCHOR.left, y: ANCHOR.top };
    if (Array.from(this.children).some(c => c.textContent === 'codex')) {
      return { left: 0, top: 0, right: MENU.width, bottom: MENU.height, x: 0, y: 0, ...MENU };
    }
    return origRect.call(this);
  };
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  HTMLElement.prototype.getBoundingClientRect = origRect;
  window.innerWidth = origSize.w;
  window.innerHeight = origSize.h;
});

async function openMenu(launches) {
  const ws = new FakeWebSocket('ws://test');
  await act(async () => {
    root.render(
      <FileBrowser ws={ws} machineId="m1" machines={[{ machineId: 'm1', defaultWorkDir: '/work' }]}
        historySessions={[]} onLaunch={(...args) => launches.push(args)} />,
    );
  });
  // 路径栏的 ▶（目录树还没回 dir_entries，页面上只有这一个）
  const play = document.querySelector('button.dir-launch');
  await act(async () => { play.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
  const codex = Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'codex');
  return codex?.parentElement;
}

describe('▶ 启动菜单', () => {
  test('每个选项都在视口内（不再向左伸出侧栏被裁掉）', async () => {
    const menu = await openMenu([]);
    expect(menu).toBeTruthy();
    expect(menu.style.position).toBe('fixed');
    expect(menu.style.visibility).toBe('visible');
    const left = parseFloat(menu.style.left);
    const top = parseFloat(menu.style.top);
    expect(left).toBeGreaterThanOrEqual(0);
    expect(left + MENU.width).toBeLessThanOrEqual(VIEWPORT.width);
    expect(top).toBeGreaterThanOrEqual(0);
    expect(top + MENU.height).toBeLessThanOrEqual(VIEWPORT.height);
    // 菜单挂在 body 上，不在侧栏的滚动 / 裁剪容器里
    expect(host.contains(menu)).toBe(false);
  });

  test('菜单里有 opencode，点了以 opencode 命令在该目录启动', async () => {
    const launches = [];
    const menu = await openMenu(launches);
    expect(document.activeElement).toBe(menu.querySelector('[role=menuitem]'));
    const labels = Array.from(menu.querySelectorAll('button')).map(b => b.textContent);
    expect(labels).toEqual(CLI_CMDS.map(c => c.label));
    expect(labels).toContain('opencode');
    const btn = Array.from(menu.querySelectorAll('button')).find(b => b.textContent === 'opencode');
    await act(async () => { btn.click(); });
    expect(launches).toEqual([['/work', ['opencode'], 'm1']]);
  });
});

describe('placeLaunchMenu', () => {
  test('默认贴在按钮下方、左边对齐按钮', () => {
    expect(placeLaunchMenu(ANCHOR, MENU, VIEWPORT)).toEqual({ left: 214, top: 140 });
  });

  test('右边放不下就往左推，留出边距', () => {
    const anchor = { ...ANCHOR, left: 1000, right: 1016 };
    expect(placeLaunchMenu(anchor, MENU, VIEWPORT).left).toBe(VIEWPORT.width - MENU.width - 8);
  });

  test('下方放不下就翻到按钮上方', () => {
    const anchor = { ...ANCHOR, top: 650, bottom: 666 };
    expect(placeLaunchMenu(anchor, MENU, VIEWPORT).top).toBe(650 - 4 - MENU.height);
  });

  test('按钮上下各自都放不下（视口很矮）时，往上挪到整份菜单落在视口里', () => {
    const anchor = { ...ANCHOR, top: 100, bottom: 116 };
    const { top } = placeLaunchMenu(anchor, MENU, { width: 1024, height: 200 });
    expect(top).toBeGreaterThanOrEqual(8);
    expect(top + MENU.height).toBeLessThanOrEqual(200 - 8);
  });
});

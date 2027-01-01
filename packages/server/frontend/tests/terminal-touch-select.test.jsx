// 手机上选几行、选一行里的一段（src/mobile/terminal-touch-select.ts）。挂真 MobileTerminal 和真 xterm，
// 派发真的 touch / pointer 事件；浏览器里一次触摸两种事件都会来，这里也成对发。
// jsdom 里 xterm 的视口不会滚，拖到边上滚历史、全屏程序的方向键在 tests/touch-layout-browser.test.mts 里测。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import MobileTerminal from '../src/mobile/MobileTerminal.jsx';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const b64 = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const CELL = { w: 8, h: 17 };   // setup-jsdom 的字宽字高
const HEIGHT = 600;

let host;
let root;
let ws;
let restore;
let copied;
let rects;

beforeEach(async () => {
  restore = installDashboardHost();
  vi.useFakeTimers();
  // HTTP 页面那条路：没有 navigator.clipboard，只能在手势里 execCommand
  copied = [];
  document.execCommand = () => { copied.push([...document.querySelectorAll('textarea')].at(-1).value); return true; };
  rects = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new window.DOMRect(0, 0, 800, HEIGHT));
  ws = new FakeWebSocket('ws://relay');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root.render(<MobileTerminal machineId="workbox" sessionId="s-1" ws={ws} command={['claude']} visible connected onClose={() => {}} />);
  });
  await advance(200);
  await output('\x1bc\x1b[0 q');   // 打开时的重放：还什么都没打印过
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  rects.mockRestore();
  delete document.execCommand;
  vi.useRealTimers();
  restore();
});

const advance = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
async function output(text) {
  await act(async () => { ws.emit({ type: 'pty_data', machineId: 'workbox', sessionId: 's-1', data: b64(text) }); });
  await advance(100);
}
const typed = () => ws.sent.filter(m => m.type === 'terminal_input').map(m => atob(m.data));

/** 第 row 行第 col 列格子的正中 */
const at = (row, col = 0) => ({ x: col * CELL.w + 4, y: row * CELL.h + 8 });
/** happened：手指动作发生的时刻；页面忙的时候，事件到得比它晚 */
function touch(type, { x, y }, happened = Date.now()) {
  const el = host.querySelector('.xterm').parentElement;
  const point = { clientX: x, clientY: y };
  const pointer = { touchstart: 'pointerdown', touchmove: 'pointermove', touchend: 'pointerup', touchcancel: 'pointercancel' }[type];
  const touches = (...points) => Object.assign(points, { item: i => points[i] });
  const down = type === 'touchend' || type === 'touchcancel' ? touches() : touches(point);
  const stamped = (event) => Object.defineProperty(event, 'timeStamp', { value: happened });
  act(() => {
    el.dispatchEvent(stamped(new window.PointerEvent(pointer, { bubbles: true, pointerId: 7, isPrimary: true, pointerType: 'touch', ...point })));
    el.dispatchEvent(stamped(Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), { touches: down, targetTouches: down, changedTouches: touches(point) })));
  });
}
async function longPress(point) {
  touch('touchstart', point);
  await advance(600);
}
const notice = () => host.textContent;

const lines = (n) => Array.from({ length: n }, (_, i) => `row ${i} text`).join('\r\n');

describe('按住接着拖', () => {
  test('往下拖选几行，往回拖收回来，松手复制', async () => {
    await output(lines(10));
    await longPress(at(2));
    touch('touchmove', at(6));
    touch('touchmove', at(4));
    expect(copied).toEqual([]);   // 松手才复制：execCommand 要在手势里
    touch('touchend', at(4));
    expect(copied).toEqual(['row 2 text\nrow 3 text\nrow 4 text']);
    expect(notice()).toContain('已复制选中内容');
  });

  test('往上拖也行', async () => {
    await output(lines(10));
    await longPress(at(5));
    touch('touchmove', at(4));
    touch('touchend', at(4));
    expect(copied).toEqual(['row 4 text\nrow 5 text']);
  });

  test('左右拖只选那一行里的一段，从右往左也行', async () => {
    await output('error: cannot open /work/app.log now');
    await longPress(at(0, 19));
    touch('touchmove', at(0, 31));
    touch('touchend', at(0, 31));
    await longPress(at(0, 12));
    touch('touchmove', at(0, 7));
    touch('touchend', at(0, 7));
    expect(copied).toEqual(['/work/app.log', 'cannot']);
  });

  test('一段的两头落在宽字符的半格上：整个字都选上', async () => {
    await output('ab权限不足cd');
    await longPress(at(0, 5));           // 「限」的后半格
    touch('touchmove', at(0, 8));        // 「足」的前半格
    touch('touchend', at(0, 8));
    expect(copied).toEqual(['限不足']);
  });

  test('只长按不拖、手抖几像素：还是整行', async () => {
    await output(lines(4));
    await longPress(at(1, 3));
    touch('touchmove', { x: at(1, 3).x + 5, y: at(1, 3).y + 9 });
    touch('touchend', at(1, 3));
    expect(copied).toEqual(['row 1 text']);
  });

  test('选的过程中来了新输出、最早的历史被挤掉：起点还是按住的那一行', async () => {
    await output(lines(3000));
    const top = 3000 - Math.floor(HEIGHT / CELL.h);
    const first = Number(/row (\d+) text/.exec(host.querySelector('.xterm-rows').textContent)[1]);
    expect(first).toBeGreaterThanOrEqual(top - 1);
    await longPress(at(5));
    await output('\r\nmore 1\r\nmore 2\r\nmore 3');   // 画面往上走了三行，按住的那行现在在第 2 行
    touch('touchmove', at(3));
    touch('touchend', at(3));
    expect(copied).toEqual([`row ${first + 5} text\nrow ${first + 6} text`]);
  });
});

describe('选择与滚动互斥', () => {
  test('开了鼠标上报的全屏程序：选的时候不往程序里发滚轮，松手后再滑照常滚', async () => {
    await output('\x1b[?1049h\x1b[?1000h\x1b[?1006h' + lines(10));
    await longPress(at(2));
    touch('touchmove', at(8));
    touch('touchend', at(8));
    expect(typed()).toEqual([]);
    expect(copied[0].split('\n')).toHaveLength(7);
    touch('touchstart', at(8));
    touch('touchmove', at(4));
    touch('touchend', at(4));
    expect(typed().join('')).toContain('\x1b[<65;');
  });

  test('普通终端：选的时候画面不跟着手指走', async () => {
    await output(lines(200));
    const rows = () => host.querySelector('.xterm-rows').textContent;
    const before = rows();
    await longPress(at(10));
    touch('touchmove', at(15));
    await advance(100);
    expect(rows()).toBe(before);
    touch('touchend', at(15));
    expect(copied[0].split('\n')).toHaveLength(6);
  });

  test('没到长按就滑动：是滚动，松手不复制', async () => {
    await output('\x1b[?1000h\x1b[?1006h' + lines(200));
    touch('touchstart', at(5));
    touch('touchmove', at(12));
    await advance(700);
    touch('touchend', at(12));
    expect(copied).toEqual([]);
    expect(typed().join('')).toContain('\x1b[<64;');
  });

  test('页面卡了一下，滑动的事件比长按的定时器晚到：照样是滚动，不选也不复制', async () => {
    await output('\x1b[?1000h\x1b[?1006h' + lines(200));
    const pressed = Date.now();
    await longPress(at(5));   // 定时器先到点
    touch('touchmove', at(12), pressed + 80);
    touch('touchend', at(12), pressed + 120);
    expect(copied).toEqual([]);
    expect(typed().join('')).toContain('\x1b[<64;');
  });

  test('页面卡了一下，点一下的抬起比长按的定时器晚到：照样是点击，不复制那一行', async () => {
    await output('\x1b[?1000h\x1b[?1006h' + lines(200));
    const pressed = Date.now();
    await longPress(at(5, 3));
    touch('touchend', at(5, 3), pressed + 90);
    await advance(100);
    expect(copied).toEqual([]);
    expect(typed().join('')).toMatch(/^\x1b\[<0;4;\dM/);
  });

  test('手抖的小移动晚到，手指其实一直按着：还是长按', async () => {
    await output(lines(10));
    const pressed = Date.now();
    await longPress(at(2));
    touch('touchmove', { x: at(2).x + 3, y: at(2).y }, pressed + 80);
    touch('touchend', at(2));
    expect(copied).toEqual(['row 2 text']);
  });

  test('系统把触摸收走：退出选择，不复制，也不再滚', async () => {
    await output(lines(200));
    await longPress(at(10));
    touch('touchmove', at(0));
    touch('touchcancel', at(0));
    const rows = host.querySelector('.xterm-rows').textContent;
    await advance(2000);
    expect(host.querySelector('.xterm-rows').textContent).toBe(rows);
    expect(copied).toEqual([]);
  });
});

// 会话列表长时拖动：每次 pointermove 的碰撞检测只量滚动区里看得见（及附近）的放置目标，
// 不对几百个会话行逐个 getBoundingClientRect（每次都强制布局读取，会话一多拖起来就卡）。
//
// SessionTabs、dnd-kit 的传感器与碰撞检测都是真的。jsdom 没有布局，也没有会真正计算相交的 IntersectionObserver：
// 这里补两样宿主能力——按 DOM 顺序给每一行一个 30px 高的位置，以及按这个位置计算相交的 IntersectionObserver。
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import SessionTabs from '../src/SessionTabs.jsx';
import { ThemeContext, DARK } from '../src/theme.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const ROW = 30;
const VIEWPORT = 600;   // 滚动区高 600：一屏 20 行
const COUNT = 300;
const sessions = Array.from({ length: COUNT }, (_, i) => ({
  machineId: 'workbox', sessionId: `s${i}`, cwd: `/w/${i}/`, folderId: 'big', folderOrder: i, isRunning: false,
}));

let host, root, calls, measured, observers, origIO;

/** 按「行」在列表里的顺序排出的纵向位置；不是行的元素放到屏幕外很远的地方。 */
function rectOf(el) {
  const rows = [...host.querySelectorAll('.folder-row, .sess-item')];
  const i = rows.indexOf(el);
  const top = i < 0 ? -10000 : i * ROW;
  const height = i < 0 ? 0 : ROW;
  return { x: 0, y: top, left: 0, top, width: 200, height, right: 200, bottom: top + height, toJSON() { return this; } };
}

/** 只认纵向 rootMargin（形如 '200px 0px'），按上面的布局算目标与滚动区可视范围是否相交。 */
class LayoutIntersectionObserver {
  constructor(callback, { rootMargin = '0px' } = {}) {
    this.callback = callback;
    this.margin = parseInt(rootMargin, 10);
    this.targets = new Set();
    observers.add(this);
  }
  observe(target) { this.targets.add(target); }
  unobserve(target) { this.targets.delete(target); }
  disconnect() { this.targets.clear(); observers.delete(this); }
  takeRecords() { return []; }
  deliver() {
    this.callback([...this.targets].map(target => {
      const r = rectOf(target);
      return { target, isIntersecting: r.height > 0 && r.bottom > -this.margin && r.top < VIEWPORT + this.margin };
    }), this);
  }
}

beforeEach(() => {
  localStorage.clear();
  calls = [];
  measured = 0;
  observers = new Set();
  origIO = window.IntersectionObserver;
  window.IntersectionObserver = LayoutIntersectionObserver;
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  vi.spyOn(window.Element.prototype, 'getBoundingClientRect').mockImplementation(function () { measured++; return rectOf(this); });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  window.IntersectionObserver = origIO;
  vi.restoreAllMocks();
  return new Promise(resolve => setTimeout(resolve, 60));   // dnd-kit 拖完 50ms 内吞 click，别拖到下一条
});

const mouse = (target, type, y) => act(() => {
  target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 20, clientY: y }));
});

test(`${COUNT} 个会话：一次拖动移动只量可视区附近的行，落点照样算对`, () => {
  act(() => root.render(
    <ThemeContext.Provider value={DARK}>
      <SessionTabs selfUsername="kai" activeSessions={sessions} projectFolders={[{ id: 'big', name: '大项目', parentId: null }]}
        openTerminals={[]} active={null} onMoveSession={(...a) => calls.push(a)} />
    </ThemeContext.Provider>
  ));
  const rows = [...host.querySelectorAll('.sess-item')];
  expect(rows).toHaveLength(COUNT);
  const from = rows[2];
  const fromTop = rectOf(from).top;
  mouse(from, 'mousedown', fromTop + 10);
  mouse(document, 'mousemove', fromTop + 18);   // 超过 5px 激活距离，开始拖
  act(() => { for (const io of observers) io.deliver(); });

  measured = 0;
  const target = rows[12];                       // 第 12 个会话行（前面还有文件夹行），在第一屏里
  mouse(document, 'mousemove', rectOf(target).top + 20);
  const visibleRows = VIEWPORT / ROW;
  expect(measured).toBeLessThan(visibleRows + 15);

  mouse(document, 'mouseup', rectOf(target).top + 20);
  expect(calls).toEqual([['workbox', 's2', 'big', 12]]);
});

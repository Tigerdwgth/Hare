// 像素小镇整条链路的真渲染测试：PixelView（集成层）→ window message → PixelApp（真的
// useExtensionMessages + OfficeState + 名牌 + 画布）。不替换任何内部模块 —— 只补 jsdom
// 缺的浏览器能力（2d context、布局尺寸），断言的是用户看得到的东西：名牌写什么、头顶挂
// 什么气泡、小人坐在哪、会话列表怎么排、点了以后打开谁的终端。
//
// 覆盖：
//  · 2026-11-06 审查发现的几处缺陷（编辑过的布局被冲掉、等权限状态不消、机器全掉线
//    再回来卡 Loading、消散中的旧小人霸占座位、名牌的「在跑」冻在第一次）；
//  · 新功能：工作中 / 干完了等你 / 等你确认 / 空闲 四个阶段的名牌与气泡，
//    点名牌和会话列表打开终端并清掉「干完了」的标记。

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { ThemeContext, DARK } from '../src/theme.js';
import { CharacterState } from '../src/pixel-office/types.js';

const { default: PixelView, __resetPixelViewStateForTest } = await import('../src/PixelView.jsx');
const { __officeStateForTest, __resetOfficeStateForTest } = await import('../src/PixelApp.tsx');

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// ── 浏览器能力补齐 ────────────────────────────────────────────
// jsdom 的布局尺寸恒为 0；小镇是「按画布尺寸生成楼层」的，必须给一块有大小的画布
const STAGE = { width: 1200, height: 800 };
const origRect = Element.prototype.getBoundingClientRect;
const origGetContext = HTMLCanvasElement.prototype.getContext;

/** 什么都接、什么都不画的 2d context（画布引擎每帧要调几十种绘图方法） */
function noopContext(canvas) {
  const store = { canvas };
  return new Proxy(store, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === 'getImageData') return () => ({ data: new Uint8ClampedArray(4) });
      if (key === 'measureText') return () => ({ width: 0 });
      if (key === 'createLinearGradient' || key === 'createRadialGradient') return () => ({ addColorStop() {} });
      return () => {};
    },
    set(target, key, value) { target[key] = value; return true; },
  });
}

let host;
let root;
let focused;

const session = (over = {}) => ({
  machineId: 'workbox', sessionId: 'a', cwd: '/work/alpha', tool: 'claude', isRunning: false, statusPhase: over.isRunning ? 'working' : 'idle', ...over,
});

function render(activeSessions, machines = [{ machineId: 'workbox' }], folders = {}) {
  act(() => {
    root.render(
      <ThemeContext.Provider value={DARK}>
        <PixelView
          activeSessions={activeSessions}
          machines={machines}
          foldersByMachine={folders}
          onFocusSession={(sessionId, machineId) => focused.push([sessionId, machineId])}
        />
      </ThemeContext.Provider>,
    );
  });
}

/** 切走视图再切回来（Dashboard 里像素视图是条件渲染的，每次切回都是重新挂载） */
function remount() {
  act(() => root.unmount());
  host.remove();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
}

const os = () => __officeStateForTest();
const labelOf = (text) => [...host.querySelectorAll('[data-phase]')]
  .find((el) => el.style.zIndex === '44' && el.textContent.includes(text));
const rosterItems = () => [...host.querySelectorAll('[data-testid="pixel-roster-item"]')];
/** 名牌上那个人在画布上的角色（名牌按 id 渲染，React key 拿不到，这里按顺序对回去） */
const characterOf = (text) => {
  const labels = [...host.querySelectorAll('[data-phase]')].filter((el) => el.style.zIndex === '44');
  const idx = labels.indexOf(labelOf(text));
  const ids = [...os().characters.keys()].filter((id) => os().characters.get(id).matrixEffect !== 'despawn');
  return os().characters.get(ids[idx]);
};

const canvas = () => host.querySelector('canvas');
const mouse = (type, x, y) => act(() => {
  canvas().dispatchEvent(new window.MouseEvent(type, { bubbles: true, clientX: x, clientY: y }));
});
/** 鼠标移到某一格上，返回当时的坐标（从画布自己报的「悬停在哪一格」反查，不重算它的换算公式） */
function moveTo(col, row) {
  const tileAt = (x, y) => { mouse('mousemove', x, y); return os().hoveredTile; };
  let [x, y] = [0, 0];
  while (!tileAt(STAGE.width / 2, y) && !tileAt(4, y) && y < STAGE.height) y += 40;   // 地图居中之后四周是空的，先找到有地图的一行
  while (tileAt(x, y)?.col !== col && x < STAGE.width) x += 4;
  y = 0;
  while (tileAt(x, y)?.row !== row && y < STAGE.height) y += 4;
  expect(os().hoveredTile).toEqual({ col, row });
  return [x, y];
}
const buttonOf = (text) => [...host.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
const clickTab = (text) => act(() => [...host.querySelectorAll('[data-testid="pixel-machine-tabs"] button')]
  .find((b) => b.textContent.includes(text)).click());
const storedLayout = (machine) => JSON.parse(localStorage.getItem(`hare:pixelLayout:${machine}`));

beforeEach(() => {
  __resetPixelViewStateForTest();
  __resetOfficeStateForTest();
  localStorage.clear();
  focused = [];
  Element.prototype.getBoundingClientRect = function () {
    return { ...STAGE, left: 0, top: 0, right: STAGE.width, bottom: STAGE.height, x: 0, y: 0, toJSON() { return this; } };
  };
  HTMLCanvasElement.prototype.getContext = function (type) { return type === '2d' ? noopContext(this) : null; };
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  Element.prototype.getBoundingClientRect = origRect;
  HTMLCanvasElement.prototype.getContext = origGetContext;
});

describe('缺陷回归', () => {
  test('首次打开小镇时名牌和跨机列表直接显示权限与提问', () => {
    render([session({ sessionId: 'review', statusPhase: 'permission' }),
      session({ sessionId: 'choice', statusPhase: 'question' })]);
    expect(labelOf('review').textContent).toContain('等你确认');
    expect(labelOf('choice').textContent).toContain('等你回答');
    expect(rosterItems().map(row => row.dataset.phase)).toEqual(['permission', 'question']);
  });
  test('编辑模式里保存的布局，切走视图再切回来还在（挂载那一轮不能按 0×0 的画布重新生成楼层）', () => {
    render([session()]);
    const saved = JSON.parse(localStorage.getItem('hare:pixelLayout:workbox'));
    const edited = { ...saved, furniture: [...saved.furniture, { uid: 'my-plant', type: 'plant', col: 1, row: 1 }] };
    const signature = localStorage.getItem('hare:pixelLayoutSig:workbox');
    act(() => {
      window.dispatchEvent(new window.CustomEvent('pixel:postMessage', { detail: { type: 'saveLayout', layout: edited, machineKey: 'workbox', signature } }));
    });
    remount();
    render([session()]);
    const after = JSON.parse(localStorage.getItem('hare:pixelLayout:workbox'));
    expect(after.furniture.some((f) => f.uid === 'my-plant')).toBe(true);
    expect(os().getLayout().furniture.some((f) => f.uid === 'my-plant')).toBe(true);
  });

  test('会话开跑 → 名牌从「空闲」变成「工作中」（原来名牌的在跑状态冻在第一次下发的值上）', () => {
    render([session({ sessionId: 'dev' })]);
    expect(labelOf('dev').dataset.phase).toBe('idle');
    render([session({ sessionId: 'dev', isRunning: true })]);
    expect(labelOf('dev').dataset.phase).toBe('working');
    expect(labelOf('dev').textContent).toContain('工作中');
  });

  test('等权限之后继续干活 → 不再挂着「等你确认」，权限气泡收掉', () => {
    render([session({ sessionId: 'dev', isRunning: true })]);
    render([session({ sessionId: 'dev', statusPhase: 'permission' })]);
    expect(labelOf('dev').dataset.phase).toBe('permission');
    expect(characterOf('dev').bubbleType).toBe('permission');
    // daemon 在 PermissionRequest 时把灯熄了；用户点了同意，下一个工具调用又把灯点亮
    render([session({ sessionId: 'dev', statusPhase: 'permission' })]);
    expect(labelOf('dev').dataset.phase).toBe('permission');
    render([session({ sessionId: 'dev', isRunning: true })]);
    expect(labelOf('dev').dataset.phase).toBe('working');
    expect(labelOf('dev').textContent).not.toContain('等你确认');
    expect(characterOf('dev').bubbleType).toBe(null);
  });

  test('机器全部掉线再回来（relay 重启）→ 重新灌人和地图，不卡在 Loading...', () => {
    render([session({ sessionId: 'dev' })]);
    expect(labelOf('dev')).toBeTruthy();
    render([], []);
    expect(host.textContent).toContain('还没有开发机连上来');
    render([session({ sessionId: 'dev' })]);
    expect(host.textContent).not.toContain('Loading...');
    expect(labelOf('dev')).toBeTruthy();
  });

  test('切机器标签页 → 新机器的人都坐在楼层计划给的座位上，消散的旧人不占座', () => {
    const sessions = [];
    for (let i = 0; i < 4; i++) sessions.push(session({ machineId: 'aaa', sessionId: `x${i}` }));
    for (let i = 0; i < 4; i++) sessions.push(session({ machineId: 'bbb', sessionId: `y${i}` }));
    render(sessions, [{ machineId: 'aaa' }, { machineId: 'bbb' }]);
    const tab = [...host.querySelectorAll('[data-testid="pixel-machine-tabs"] button')]
      .find((b) => b.textContent.includes('bbb'));
    act(() => tab.click());
    // 计划座位：每间房的工位按 0n/0w/0e/0s… 依次分，第一张桌子坐满
    const live = [...os().characters.values()].filter((c) => c.matrixEffect !== 'despawn');
    expect(live).toHaveLength(4);
    expect(live.map((c) => c.seatId.split(':').pop()).sort()).toEqual(['0e', '0n', '0s', '0w']);
    os().update(1);   // 消散动画结束，旧人被删
    const assigned = [...os().seats.values()].filter((s) => s.assigned).length;
    expect(assigned).toBe(os().characters.size);
  });
});

describe('外观与座位的存档', () => {
  const SEATS = 'hare:pixelSeats';
  const stored = () => JSON.parse(localStorage.getItem(SEATS));
  const MACHINES = [{ machineId: 'aaa' }, { machineId: 'bbb' }];
  const crowd = (machineId, n) => Array.from({ length: n }, (_, i) => session({ machineId, sessionId: `${machineId}-${i}` }));
  /** 执行 fn 期间整张座位表被写了几次 */
  function writesDuring(fn) {
    const proto = Object.getPrototypeOf(localStorage);
    const real = proto.setItem;
    let n = 0;
    proto.setItem = function setItem(k, v) { if (k === SEATS) n++; return real.call(this, k, v); };
    try { fn(); } finally { proto.setItem = real; }
    return n;
  }

  test('切到另一台机器只写一次座位表；切回来什么都没变就不写', () => {
    render([...crowd('aaa', 7), ...crowd('bbb', 6)], MACHINES);
    expect(writesDuring(() => clickTab('bbb'))).toBe(1);
    clickTab('aaa');
    expect(Object.keys(stored())).toHaveLength(13);
    expect(writesDuring(() => clickTab('bbb'))).toBe(0);
  });

  test('打开小镇和新来一个会话时外观都存得下来，刷新页面后每个人还是原来的样子', () => {
    // render 每次都传新的 onFocusSession，和 Dashboard 一样
    render(crowd('aaa', 6), MACHINES);
    expect(Object.keys(stored())).toHaveLength(6);
    render(crowd('aaa', 7), MACHINES);
    expect(Object.keys(stored())).toHaveLength(7);

    const looks = () => Array.from({ length: 7 }, (_, i) => characterOf(`aaa-${i}`)).map((c) => [c.palette, c.hueShift]);
    const before = looks();
    remount();
    __resetPixelViewStateForTest();
    __resetOfficeStateForTest();
    render(crowd('aaa', 7), MACHINES);
    expect(looks()).toEqual(before);
  });

  test('座位表有上限：扔掉最久没用到的会话，留下刚用到的', () => {
    const old = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`aaa::gone-${i}`, { palette: 1, hueShift: 0, seatId: 's' }]));
    const entries = Object.entries(old);
    entries.splice(150, 0, ['bbb::bbb-0', { palette: 4, hueShift: 30, seatId: 's' }]);
    localStorage.setItem(SEATS, JSON.stringify(Object.fromEntries(entries)));
    render([...crowd('aaa', 3), ...crowd('bbb', 2)], MACHINES);
    clickTab('bbb');
    const keys = Object.keys(stored());
    expect(keys).toHaveLength(500);
    expect(stored()['bbb::bbb-0']).toMatchObject({ palette: 4, hueShift: 30 });
    expect(keys.slice(-2).sort()).toEqual(['bbb::bbb-0', 'bbb::bbb-1']);
    expect(keys).toContain('aaa::gone-599');
    expect(keys).not.toContain('aaa::gone-0');
  });

  test('浏览器存不下时，小镇开着期间外观仍然不变：切走再切回来还是原来的样子', () => {
    const proto = Object.getPrototypeOf(localStorage);
    const real = proto.setItem;
    proto.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); };
    try {
      render([...crowd('aaa', 9), ...crowd('bbb', 2)], MACHINES);
      const looks = () => Array.from({ length: 9 }, (_, i) => characterOf(`aaa-${i}`)).map((c) => [c.palette, c.hueShift]);
      const before = looks();
      clickTab('bbb');
      clickTab('aaa');
      expect(looks()).toEqual(before);
    } finally { proto.setItem = real; }
  });
});

describe('手动换座位', () => {
  const pick = (ch, seatId) => {
    os().selectedAgentId = ch.id;
    const seat = os().seats.get(seatId);
    const at = moveTo(seat.seatCol, seat.seatRow);
    const cursor = canvas().style.cursor;
    mouse('click', ...at);
    return cursor;
  };
  const team = ['a', 'b'].map((sessionId) => session({ sessionId }));
  const stored = () => JSON.parse(localStorage.getItem('hare:pixelSeats'));

  test('换过的座位不会被后来的会话或重新打开视图挪回去；外观一起存下来', () => {
    render(team);
    const ch = characterOf('a');
    ch.hueShift = 77;
    const target = ch.seatId.replace(/.$/, 'e');
    expect(os().seats.get(target).assigned).toBe(false);
    expect(pick(ch, target)).toBe('pointer');
    expect(ch.seatId).toBe(target);
    expect(stored()['workbox::a']).toEqual({ palette: ch.palette, hueShift: 77, seatId: target });

    render([...team, session({ sessionId: 'c' })]);
    expect(characterOf('a').seatId).toBe(target);
    remount();
    render([...team, session({ sessionId: 'c' })]);
    expect(characterOf('a').seatId).toBe(target);
    expect(stored()['workbox::a'].seatId).toBe(target);
  });

  test('只能换到自己那间房的座位：别的房间下一轮就会被挪回来，不假装可以', () => {
    const folders = { workbox: [{ id: 'one', name: '甲', parentId: null }, { id: 'two', name: '乙', parentId: null }] };
    render([session({ sessionId: 'a', folderId: 'one' }), session({ sessionId: 'b', folderId: 'two' })], undefined, folders);
    const [a, b] = [characterOf('a'), characterOf('b')];
    const before = a.seatId;
    expect(pick(a, b.seatId.replace(/.$/, 'e'))).toBe('default');
    expect(a.seatId).toBe(before);
  });
});

describe('编辑布局', () => {
  const MACHINES = [{ machineId: 'aaa' }, { machineId: 'bbb' }];
  const both = [session({ machineId: 'aaa', sessionId: 'x' }), session({ machineId: 'aaa', sessionId: 'y' }), session({ machineId: 'bbb', sessionId: 'z' })];
  const settle = () => act(() => new Promise((r) => setTimeout(r, 600)));   // 保存延后 500ms
  const owners = (layout) => [...new Set(layout.places.map((p) => p.houseKey))];
  /** 进编辑模式，点选一把椅子按 Delete，返回它的 uid */
  function deleteChair() {
    const chair = os().getLayout().furniture.find((f) => f.type === 'chair');
    const at = moveTo(chair.col, chair.row);
    act(() => host.querySelector('[title="Edit office layout"]').click());
    mouse('mousemove', ...at);
    mouse('mousedown', ...at);
    mouse('mouseup', ...at);
    act(() => { window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Delete' })); });
    expect(os().getLayout().furniture.some((f) => f.uid === chair.uid)).toBe(false);
    return chair.uid;
  }
  const has = (layout, uid) => layout.furniture.some((f) => f.uid === uid);

  test('改完马上切到另一台机器：改动存在原来那台名下，不会写成另一台的楼层', async () => {
    render(both, MACHINES);
    const uid = deleteChair();
    clickTab('bbb');
    await settle();
    expect(owners(storedLayout('bbb'))).toEqual(['bbb']);
    expect(owners(storedLayout('aaa'))).toEqual(['aaa']);
    expect(has(storedLayout('aaa'), uid)).toBe(false);
    clickTab('aaa');
    expect(has(os().getLayout(), uid)).toBe(false);
  });

  test('改完马上离开像素视图：最后一笔也存下来', () => {
    render(both, MACHINES);
    const uid = deleteChair();
    act(() => root.unmount());
    expect(has(storedLayout('aaa'), uid)).toBe(false);
    root = createRoot(host);
  });

  test('改完马上因为新建文件夹重建了楼层：旧楼层不会存到新结构名下', async () => {
    render(both, MACHINES);
    deleteChair();
    const folders = { aaa: [{ id: 'one', name: '甲', parentId: null }] };
    render(both, MACHINES, folders);
    await settle();
    expect(storedLayout('aaa').places.map((p) => p.label)).toContain('甲');
    expect(os().getLayout().places.map((p) => p.label)).toContain('甲');
  });

  test('改完马上导入布局：留下的是导入的那张', async () => {
    render(both, MACHINES);
    deleteChair();
    const imported = { ...storedLayout('aaa'), furniture: [{ uid: 'only-plant', type: 'plant', col: 2, row: 2 }] };
    // 浏览器的选文件框：接住它要弹的那个 input，替用户选好文件
    const proto = HTMLInputElement.prototype;
    const realClick = proto.click;
    let picker;
    proto.click = function click() { picker = this; };
    try {
      act(() => { window.dispatchEvent(new window.CustomEvent('pixel:postMessage', { detail: { type: 'importLayout' } })); });
    } finally { proto.click = realClick; }
    Object.defineProperty(picker, 'files', { value: [new window.File([JSON.stringify(imported)], 'floor.json')] });
    await act(async () => { picker.onchange(); await new Promise((r) => setTimeout(r, 50)); });
    await settle();
    expect(storedLayout('aaa').furniture.map((f) => f.uid)).toEqual(['only-plant']);
    expect(os().getLayout().furniture.map((f) => f.uid)).toEqual(['only-plant']);
  });

  test('换了楼层就不能再撤销上一层楼的改动，仍留在编辑模式', async () => {
    render(both, MACHINES);
    deleteChair();
    expect(buttonOf('Undo')).toBeTruthy();
    clickTab('bbb');
    expect(buttonOf('Undo')).toBeUndefined();
    act(() => { window.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'z', ctrlKey: true })); });
    await settle();
    expect(owners(os().getLayout())).toEqual(['bbb']);
    expect(owners(storedLayout('bbb'))).toEqual(['bbb']);
    // 还在编辑模式：再改一笔，撤销的是这一层的
    act(() => host.querySelector('[title="Edit office layout"]').click());
    const uid = deleteChair();
    act(() => buttonOf('Undo').click());
    expect(has(os().getLayout(), uid)).toBe(true);
  });
});

describe('一眼看出谁在干、谁干完了在等你', () => {
  test('干完一轮 → 名牌标「已完成」，头顶挂常驻的完成气泡（不会两秒后自己消失）', () => {
    render([session({ sessionId: 'dev', isRunning: true })]);
    render([session({ sessionId: 'dev', statusPhase: 'done', completionUnread: true })]);
    const label = labelOf('dev');
    expect(label.dataset.phase).toBe('done');
    expect(label.textContent).toContain('✓ 已完成');
    const ch = characterOf('dev');
    expect(ch.bubbleType).toBe('waiting');
    os().update(10);
    expect(ch.bubbleType).toBe('waiting');
  });

  test('一开始就闲着的会话不算「干完了」（没人在等你去看它）', () => {
    render([session({ sessionId: 'dev' })]);
    expect(labelOf('dev').dataset.phase).toBe('idle');
    expect(characterOf('dev').bubbleType).toBe(null);
  });

  test('「干完了」的标记熬得过切走视图再切回来', () => {
    render([session({ sessionId: 'dev', isRunning: true })]);
    render([session({ sessionId: 'dev', statusPhase: 'done', completionUnread: true })]);
    remount();
    render([session({ sessionId: 'dev', statusPhase: 'done', completionUnread: true })]);
    expect(labelOf('dev').dataset.phase).toBe('done');
    expect(characterOf('dev').bubbleType).toBe('waiting');
  });

  test('点名牌打开正确的会话，完成状态仍保留', () => {
    render([session({ machineId: 'gpubox1', sessionId: 'dev', isRunning: true })], [{ machineId: 'gpubox1' }]);
    render([session({ machineId: 'gpubox1', sessionId: 'dev', statusPhase: 'done', completionUnread: true })], [{ machineId: 'gpubox1' }]);
    const chip = labelOf('dev').querySelector('button');
    act(() => chip.click());
    expect(focused).toEqual([['dev', 'gpubox1']]);
    expect(labelOf('dev').dataset.phase).toBe('done');
  });

  test('别的端读过完成事件后，小镇仍显示完成，只统计尚未读的会话', () => {
    render([session({ sessionId: 'seen', statusPhase: 'done', completionUnread: false }),
      session({ sessionId: 'pending', statusPhase: 'done', completionUnread: true })]);
    expect(labelOf('seen').dataset.phase).toBe('done');
    expect(labelOf('pending').dataset.phase).toBe('done');
    expect(host.querySelector('[title="1 个等你"]')).toBeTruthy();
  });

  test('等你确认：PermissionRequest 挂琥珀色的权限气泡、名牌标「! 等你确认」', () => {
    render([session({ sessionId: 'dev', isRunning: true })]);
    render([session({ sessionId: 'dev', statusPhase: 'permission' })]);
    expect(labelOf('dev').textContent).toContain('! 等你确认');
    expect(characterOf('dev').bubbleType).toBe('permission');
  });

  test('空闲的人坐回工位歇着时不播打字帧（定格坐姿），工作中的才打字', () => {
    render([session({ sessionId: 'busy', isRunning: true }), session({ sessionId: 'lazy' })]);
    const busy = characterOf('busy');
    const lazy = characterOf('lazy');
    // 都让他们坐在工位上
    lazy.state = CharacterState.TYPE;
    lazy.seatTimer = 100;
    const busyFrames = new Set();
    const lazyFrames = new Set();
    for (let i = 0; i < 20; i++) {
      os().update(0.1);
      busyFrames.add(busy.frame);
      lazyFrames.add(lazy.frame);
    }
    expect(busy.state).toBe(CharacterState.TYPE);
    expect(busyFrames.size).toBe(2);
    expect([...lazyFrames]).toEqual([0]);
  });
});

describe('会话列表', () => {
  test('按「等你确认 / 干完了 → 工作中 → 空闲」排，列出所有机器的会话', () => {
    const before = [
      session({ sessionId: 'idle-1' }),
      session({ sessionId: 'run-1', isRunning: true }),
      session({ sessionId: 'done-1', isRunning: true }),
      session({ sessionId: 'perm-1', isRunning: true }),
      session({ machineId: 'gpubox1', sessionId: 'far-run', isRunning: true }),
    ];
    render(before, [{ machineId: 'workbox' }, { machineId: 'gpubox1' }]);
    render(before.map(s => s.sessionId === 'done-1' ? { ...s, statusPhase: 'done', completionUnread: true }
      : s.sessionId === 'perm-1' ? { ...s, statusPhase: 'permission' } : s),
      [{ machineId: 'workbox' }, { machineId: 'gpubox1' }]);
    const rows = rosterItems();
    expect(rows.map((r) => r.dataset.phase)).toEqual(['permission', 'done', 'working', 'working', 'idle']);
    expect(rows[0].textContent).toContain('perm-1');
    expect(rows[1].textContent).toContain('done-1');
    expect(rows.some((r) => r.textContent.includes('far-run') && r.textContent.includes('gpubox1'))).toBe(true);
  });

  test('点列表里的一行 → 打开那个会话的终端（别的机器上的也行），保留完成标记', () => {
    const machines = [{ machineId: 'workbox' }, { machineId: 'gpubox1' }];
    render([session({ sessionId: 'here' }), session({ machineId: 'gpubox1', sessionId: 'far', isRunning: true })], machines);
    render([session({ sessionId: 'here' }), session({ machineId: 'gpubox1', sessionId: 'far', statusPhase: 'done', completionUnread: true })], machines);
    const far = rosterItems().find((r) => r.textContent.includes('far'));
    expect(far.dataset.phase).toBe('done');
    act(() => far.click());
    expect(focused).toEqual([['far', 'gpubox1']]);
    expect(rosterItems().find((r) => r.textContent.includes('far')).dataset.phase).toBe('done');
  });

  test('可以收起，收起后还看得到有几个在等你；选择记在 localStorage', () => {
    render([session({ sessionId: 'dev', isRunning: true })]);
    render([session({ sessionId: 'dev', statusPhase: 'done', completionUnread: true })]);
    const toggle = () => host.querySelector('[data-testid="pixel-roster-toggle"]');
    expect(host.querySelector('[data-testid="pixel-roster"]').dataset.open).toBe('true');
    act(() => toggle().click());
    const roster = host.querySelector('[data-testid="pixel-roster"]');
    expect(roster.dataset.open).toBe('false');
    expect(rosterItems()).toHaveLength(0);
    expect(roster.querySelector('[title="1 个等你"]')).toBeTruthy();
    expect(localStorage.getItem('hare:pixelRosterOpen')).toBe('0');
    remount();
    render([session({ sessionId: 'dev' })]);
    expect(host.querySelector('[data-testid="pixel-roster"]').dataset.open).toBe('false');
  });
});

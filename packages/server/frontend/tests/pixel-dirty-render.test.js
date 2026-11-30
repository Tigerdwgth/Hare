// 像素小镇「场景没变就不重画」。
//
// 1) 游戏循环本身：摘要不变跳过 render、变了才画、null 每帧画、invalidate 强制下一帧画。
// 2) 摘要的正确性（关键）：真 OfficeState + 真 renderFrame，按 60Hz 模拟半分钟（走路、打字、
//    气泡淡出、生成/消散特效、选中/悬停、换座位、重建地图都走一遍），每一帧都把 renderFrame 的
//    全部绘制调用录下来。断言：**相邻两帧摘要相同时，两帧的绘制调用逐条相同** —— 也就是被跳过的那一帧
//    画出来与屏幕上留着的那一帧一模一样，动画一帧不少。
// jsdom 没有 2d context，这里只补一个录制调用的 context；被测的引擎、渲染器都是原样代码。

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { startGameLoop } from '../src/pixel-office/engine/gameLoop.ts';
import { computeSceneKey } from '../src/pixel-office/engine/sceneKey.ts';
import { getSceneVersion } from '../src/pixel-office/engine/sceneVersion.ts';
import { setStatusPalette, getStatusPalette } from '../src/pixel-office/statusPalette.ts';
import { OfficeState } from '../src/pixel-office/engine/officeState.js';
import { renderFrame } from '../src/pixel-office/engine/renderer.js';
import { buildTownSpec, buildFloor } from '../src/pixel-office/layout/townLayout.js';

// ── 录制 context ───────────────────────────────────────────────
// 同一张精灵缓存画布（同一个对象）画出来的像素一定相同，所以按对象身份编号即可比较
const objIds = new WeakMap();
let nextObjId = 1;
const norm = (v) => {
  if (v && typeof v === 'object') {
    if (!objIds.has(v)) objIds.set(v, nextObjId++);
    return `#${objIds.get(v)}`;
  }
  return v;
};

function recordingContext(canvas) {
  const store = { canvas, log: null };
  return new Proxy(store, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === 'getImageData') return () => ({ data: new Uint8ClampedArray(4) });
      if (key === 'measureText') return () => ({ width: 0 });
      if (key === 'createLinearGradient' || key === 'createRadialGradient') return () => ({ addColorStop() {} });
      return (...args) => { target.log?.push([key, ...args.map(norm)]); };
    },
    set(target, key, value) {
      target[key] = value;
      if (key !== 'log') target.log?.push(['=', key, norm(value)]);
      return true;
    },
  });
}

const origGetContext = HTMLCanvasElement.prototype.getContext;
let rafQueue;
let origRaf;
let origCancel;
beforeEach(() => {
  HTMLCanvasElement.prototype.getContext = function (type) { return type === '2d' ? recordingContext(this) : null; };
  rafQueue = new Map();
  let id = 0;
  origRaf = globalThis.requestAnimationFrame;
  origCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => { rafQueue.set(++id, cb); return id; };
  globalThis.cancelAnimationFrame = (i) => { rafQueue.delete(i); };
});
afterEach(() => {
  HTMLCanvasElement.prototype.getContext = origGetContext;
  globalThis.requestAnimationFrame = origRaf;
  globalThis.cancelAnimationFrame = origCancel;
});

let now = 0;
const runFrame = () => { now += 1000 / 60; const cbs = [...rafQueue.values()]; rafQueue.clear(); cbs.forEach((cb) => cb(now)); };

describe('startGameLoop', () => {
  test('摘要不变跳过 render，变了才画；update 每帧都跑', () => {
    const canvas = document.createElement('canvas');
    let key = 'a';
    let updates = 0;
    let renders = 0;
    const loop = startGameLoop(canvas, { update: () => { updates++; }, render: () => { renders++; }, sceneKey: () => key });
    runFrame(); runFrame(); runFrame();
    expect(updates).toBe(3);
    expect(renders).toBe(1);          // 第一帧必画，之后摘要没变
    key = 'b';
    runFrame(); runFrame();
    expect(renders).toBe(2);
    loop.stop();
  });

  test('摘要为 null（编辑模式）每帧都画', () => {
    const canvas = document.createElement('canvas');
    let renders = 0;
    const loop = startGameLoop(canvas, { update: () => {}, render: () => { renders++; }, sceneKey: () => null });
    runFrame(); runFrame(); runFrame();
    expect(renders).toBe(3);
    loop.stop();
  });

  test('invalidate（画布尺寸被重设、位图被清空）后下一帧无条件重画一次', () => {
    const canvas = document.createElement('canvas');
    let renders = 0;
    const loop = startGameLoop(canvas, { update: () => {}, render: () => { renders++; }, sceneKey: () => 'same' });
    runFrame(); runFrame();
    expect(renders).toBe(1);
    loop.invalidate();
    runFrame(); runFrame();
    expect(renders).toBe(2);
    loop.stop();
  });

  test('stop 之后不再排帧', () => {
    const canvas = document.createElement('canvas');
    const loop = startGameLoop(canvas, { update: () => {}, render: () => {}, sceneKey: () => 'k' });
    runFrame();
    loop.stop();
    expect(rafQueue.size).toBe(0);
  });
});

describe('模块级素材换了要重画', () => {
  test('setStatusPalette 推进场景版本号，摘要随之改变', () => {
    const os = new OfficeState();
    const view = { width: 100, height: 100, zoom: 2, panX: 0, panY: 0 };
    const before = computeSceneKey(os, view);
    const v = getSceneVersion();
    const prev = getStatusPalette();
    setStatusPalette({ working: '#123456' });
    expect(getSceneVersion()).toBe(v + 1);
    expect(computeSceneKey(os, view)).not.toBe(before);
    setStatusPalette(prev);
  });
});

describe('摘要相同 ⇒ 画面相同（真 OfficeState + 真 renderFrame，模拟 30 秒）', () => {
  function floorState() {
    const sessions = [0, 1, 2, 3, 4, 5].map((i) => ({ machineId: 'workbox', sessionId: `s${i}`, cwd: '/w', folderId: `f${i % 2}` }));
    const folders = { workbox: [{ id: 'f0', name: '甲', parentId: null }, { id: 'f1', name: '乙', parentId: null }] };
    const town = buildFloor(buildTownSpec(sessions, [], folders)[0], { width: 1200, height: 800 });
    return { os: new OfficeState(town.layout), town };
  }

  test('相邻两帧摘要相同时绘制调用逐条相同；静止期确实跳过了大部分帧，走路/打字/特效期照常每次都画', () => {
    const { os, town } = floorState();
    const seat = (i) => town.plan.seatOfSession[`workbox::s${i}`];
    // 1、2 在打字（翻帧动画），3 空闲（会起身闲逛），4 带生成特效进场
    os.addAgent(1, 0, 0, seat(0), true);
    os.addAgent(2, 1, 0, seat(1), true);
    os.addAgent(3, 2, 0, seat(2), true);
    os.setAgentActive(1, true); os.setAgentPhase(1, 'working');
    os.setAgentActive(2, true); os.setAgentPhase(2, 'working');
    os.setAgentPhase(3, 'idle');

    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d');
    const view = { width: 1200, height: 800, zoom: 2, panX: 0, panY: 0 };
    const draw = () => {
      ctx.log = [];
      renderFrame(ctx, view.width, view.height, os.tileMap, os.furniture, os.getCharacters(), view.zoom, view.panX, view.panY,
        { selectedAgentId: os.selectedAgentId, hoveredAgentId: os.hoveredAgentId, hoveredTile: os.hoveredTile, seats: os.seats, characters: os.characters },
        undefined, os.getLayout().tileColors, os.getLayout().cols, os.getLayout().rows);
      const log = JSON.stringify(ctx.log);
      ctx.log = null;
      return log;
    };

    // 按时间点触发的事件：各种会改画面的操作都来一遍
    const events = new Map([
      [60, () => os.addAgent(4, 3, 0, seat(3))],                        // 生成特效
      [120, () => os.showWaitingBubble(2)],                              // 等待气泡（之后淡出）
      [300, () => { os.setAgentActive(1, false); os.setAgentPhase(1, 'done'); }],
      [420, () => { os.selectedAgentId = 3; }],
      [430, () => { os.hoveredAgentId = 2; }],
      [440, () => { os.hoveredTile = { col: 2, row: 2 }; }],
      [460, () => { os.hoveredAgentId = null; os.hoveredTile = null; }],
      [600, () => os.removeAgent(2)],                                    // 消散特效
      [700, () => { view.panX = 10.2; }],
      [701, () => { view.panX = 10.4; }],                                // 取整后与上一帧相同
      [760, () => { os.showPermissionBubble(3); }],
      [900, () => { view.zoom = 3; }],
      [1000, () => os.rebuildFromLayout(os.getLayout())],                // 地图重建（新对象）
      [1200, () => os.setAgentActive(1, true)],
    ]);

    let prevKey = null;
    let prevLog = null;
    let same = 0;
    let changed = 0;
    const FRAMES = 1800;   // 30 秒 @60Hz
    for (let f = 0; f < FRAMES; f++) {
      events.get(f)?.();
      os.update(1 / 60);
      const key = computeSceneKey(os, view);
      const log = draw();
      if (key === prevKey) {
        same++;
        expect(log, `第 ${f} 帧：摘要没变但画面变了`).toBe(prevLog);
      } else {
        changed++;
      }
      prevKey = key;
      prevLog = log;
    }
    // 打字翻帧、走路、特效之外的大部分帧都能省掉；但也确实有大量帧在画（动画没停）
    expect(same).toBeGreaterThan(FRAMES * 0.3);
    expect(changed).toBeGreaterThan(30);
  });
});

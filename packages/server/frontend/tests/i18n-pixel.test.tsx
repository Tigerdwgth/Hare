// 像素小镇的英文界面（docs/i18n.md）。
//
// 全是真组件、真事件：像素小镇走整条链路（PixelView → window message → PixelApp 的真 OfficeState、名牌、画布），
// 只补 jsdom 缺的浏览器能力（2d context、布局尺寸）。
// 断言的是用户看得到的文字：英文词条、带数量的复数、没有残留的汉字，以及「换语言 = 同一棵树立即换成英文」——
// 小镇的房间名牌换语言时只重画名牌，楼层不重建（编辑模式里摆过的家具不能被冲掉）。
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { ThemeContext, DARK } from '../src/theme.js';
import { chooseLocale } from '../src/i18n';
import PixelView, { __resetPixelViewStateForTest } from '../src/PixelView.jsx';
import { __officeStateForTest, __resetOfficeStateForTest } from '../src/PixelApp.tsx';
import { buildTownSpec, buildFloorPlan } from '../src/pixel-office/layout/townLayout.ts';
import { $, $$, must } from './support/dom';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const HAN = /[一-鿿]/;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => chooseLocale('en'));
afterEach(() => chooseLocale('zh-CN'));

function mount(): void {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
}

function unmount(): void {
  act(() => root.unmount());
  host.remove();
}

// ── 像素小镇 ──────────────────────────────────────────────────

const STAGE = { width: 1200, height: 800 };
const origRect = Element.prototype.getBoundingClientRect;
const origGetContext = HTMLCanvasElement.prototype.getContext;

/** 什么都接、什么都不画的 2d context（画布引擎每帧要调几十种绘图方法） */
function noopContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const store: Record<string | symbol, unknown> = { canvas };
  return new Proxy(store, {
    get(target, key) {
      if (key in target) return target[key];
      if (key === 'getImageData') return () => ({ data: new Uint8ClampedArray(4) });
      if (key === 'measureText') return () => ({ width: 0 });
      if (key === 'createLinearGradient' || key === 'createRadialGradient') return () => ({ addColorStop() {} });
      return () => {};
    },
    set(target, key, value) { target[key] = value; return true; },
  }) as unknown as CanvasRenderingContext2D;
}

interface TownSession { machineId: string; sessionId: string; cwd: string; tool: string; isRunning: boolean; statusPhase: string; folderId?: string }
const session = (over: Partial<TownSession> = {}): TownSession => ({
  machineId: 'workbox', sessionId: 'alpha', cwd: '/work/alpha', tool: 'claude', isRunning: false, statusPhase: over.isRunning ? 'working' : 'idle', ...over,
});

function renderTown(sessions: TownSession[], machines = [{ machineId: 'workbox' }]): void {
  act(() => {
    root.render(
      <ThemeContext.Provider value={DARK}>
        <PixelView
          activeSessions={sessions}
          machines={machines}
          foldersByMachine={{}}
          onFocusSession={() => {}}
          onCloseSession={() => {}}
        />
      </ThemeContext.Provider>,
    );
  });
}

/** 小人头顶的名牌（zIndex 44 那层） */
const agentLabels = () => $$(host, '[data-phase]').filter((el) => el.style.zIndex === '44');
/** 房间名牌（zIndex 42 那层） */
const placeLabels = () => $$(host, 'div').filter((el) => el.style.zIndex === '42');
const rosterRows = () => $$(host, '[data-testid="pixel-roster-item"]');
const machineTab = () => $(host, '[data-testid="pixel-machine-tabs"] button');

describe('像素小镇：英文界面', () => {
  beforeEach(() => {
    __resetPixelViewStateForTest();
    __resetOfficeStateForTest();
    localStorage.clear();
    Element.prototype.getBoundingClientRect = function () {
      return { ...STAGE, left: 0, top: 0, right: STAGE.width, bottom: STAGE.height, x: 0, y: 0, toJSON() { return this; } };
    };
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string) {
      return type === '2d' ? noopContext(this) : null;
    } as typeof HTMLCanvasElement.prototype.getContext;
    mount();
  });

  afterEach(() => {
    unmount();
    Element.prototype.getBoundingClientRect = origRect;
    HTMLCanvasElement.prototype.getContext = origGetContext;
  });

  test('名牌、房间名、会话列表、标签页、工具条都是英文，没有汉字', () => {
    renderTown([session({ sessionId: 'alpha', isRunning: true }), session({ sessionId: 'beta' })]);

    const alpha = must(agentLabels().find((el) => el.textContent?.includes('alpha')), 'alpha 的名牌');
    expect(alpha.textContent).toContain('Working');
    expect($(alpha, 'button').title).toBe('alpha\nworkbox\n/work/alpha\nClick to open the terminal');

    expect(placeLabels().map((el) => el.textContent)).toEqual(['Uncategorized']);
    expect(placeLabels()[0].title).toBe('Uncategorized');

    // 标签页的悬停说明：复数（2 sessions）与单数（1 folder）
    expect(machineTab().title).toBe('workbox · 1 folder · 2 sessions');

    const roster = $(host, '[data-testid="pixel-roster"]');
    expect(roster.textContent).toContain('Sessions');
    expect(rosterRows().map((el) => el.textContent)).toEqual(['alphaWorking · workbox', 'betaIdle · workbox']);
    expect(rosterRows()[0].title).toBe('alpha\nworkbox/alpha\nClick to open the terminal');
    expect($(roster, '[title="1 working"]')).toBeTruthy();
    expect($(roster, '[data-testid="pixel-roster-toggle"]').title).toBe('Hide the session list');

    const buttons = $$(host, 'button').map((b) => b.textContent);
    expect(buttons).toContain('Layout');
    expect(buttons).toContain('Settings');

    expect(host.textContent).not.toMatch(HAN);
  });

  test('等你确认 / 干完了 / 离线机器：名牌与会话列表的英文状态', () => {
    renderTown([session({ sessionId: 'alpha', statusPhase: 'permission' })], []);
    const alpha = must(agentLabels().find((el) => el.textContent?.includes('alpha')), 'alpha 的名牌');
    expect(alpha.textContent).toContain('! Needs approval');
    expect(rosterRows()[0].textContent).toContain('Needs approval');
    expect($(host, '[data-testid="pixel-roster"] [title="1 waiting for you"]')).toBeTruthy();
    // 不在 machines 里 = relay 认为它离线
    expect(machineTab().title).toBe('workbox (offline) · 1 folder · 1 session');
    expect(host.textContent).not.toMatch(HAN);
  });

  test('一台开发机都没有：英文的空状态', () => {
    renderTown([], []);
    expect(host.textContent).toContain('No dev machines connected yet');
    expect(host.textContent).not.toMatch(HAN);
  });

  test('先中文渲染，换成英文后同一棵树立即变英文；楼层不重建，存档的签名不变', () => {
    act(() => chooseLocale('zh-CN'));
    renderTown([session({ sessionId: 'alpha', isRunning: true })]);
    expect(placeLabels().map((el) => el.textContent)).toEqual(['未归类']);
    expect(agentLabels()[0].textContent).toContain('工作中');
    expect($(host, '[data-testid="pixel-roster"]').textContent).toContain('会话');
    const layoutBefore = __officeStateForTest().getLayout();
    const sigBefore = localStorage.getItem('hare:pixelLayoutSig:workbox');

    act(() => chooseLocale('en'));
    expect(placeLabels().map((el) => el.textContent)).toEqual(['Uncategorized']);
    expect(agentLabels()[0].textContent).toContain('Working');
    expect($(host, '[data-testid="pixel-roster"]').textContent).toContain('Sessions');
    expect(host.textContent).not.toMatch(HAN);
    // 同一张地图（没有因为换语言重新生成楼层），存档签名也没动
    expect(__officeStateForTest().getLayout()).toBe(layoutBefore);
    expect(localStorage.getItem('hare:pixelLayoutSig:workbox')).toBe(sigBefore);
  });

  test('楼层签名与界面语言无关（内置房间名按房间键显示，不进签名）', () => {
    const spec = buildTownSpec([session()], [{ machineId: 'workbox' }])[0];
    const enSig = buildFloorPlan(spec, STAGE).plan.signature;
    act(() => chooseLocale('zh-CN'));
    const zhSpec = buildTownSpec([session()], [{ machineId: 'workbox' }])[0];
    expect(buildFloorPlan(zhSpec, STAGE).plan.signature).toBe(enSig);
  });
});

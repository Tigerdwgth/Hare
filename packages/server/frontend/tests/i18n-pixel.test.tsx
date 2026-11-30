// 像素小镇与会话间消息 / 提问卡片的英文界面（docs/i18n.md）。
//
// 全是真组件、真事件：像素小镇走整条链路（PixelView → window message → PixelApp 的真 OfficeState、名牌、画布），
// 只补 jsdom 缺的浏览器能力（2d context、布局尺寸）；消息抽屉、提问浮层、会话间消息的 hook 直接挂真组件。
// 断言的是用户看得到的文字：英文词条、带数量的复数、没有残留的汉字，以及「换语言 = 同一棵树立即换成英文」——
// 小镇的房间名牌换语言时只重画名牌，楼层不重建（编辑模式里摆过的家具不能被冲掉）。
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { ThemeContext, DARK } from '../src/theme.js';
import { chooseLocale } from '../src/i18n';
import PixelView, { __resetPixelViewStateForTest } from '../src/PixelView.jsx';
import { __officeStateForTest, __resetOfficeStateForTest } from '../src/PixelApp.tsx';
import MessagesPanel from '../src/MessagesPanel.jsx';
import QuestionStack from '../src/QuestionStack.jsx';
import useSessionMessages from '../src/useSessionMessages.js';
import { groupThreads } from '../src/session-messages.js';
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

interface TownSession { machineId: string; sessionId: string; cwd: string; tool: string; isRunning: boolean; folderId?: string }
const session = (over: Partial<TownSession> = {}): TownSession => ({
  machineId: 'workbox', sessionId: 'alpha', cwd: '/work/alpha', tool: 'claude', isRunning: false, ...over,
});

function renderTown(sessions: TownSession[], machines = [{ machineId: 'workbox' }]): void {
  act(() => {
    root.render(
      <ThemeContext.Provider value={DARK}>
        <PixelView
          activeSessions={sessions}
          machines={machines}
          foldersByMachine={{}}
          activeSession={null}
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
    expect(alpha.textContent).toContain('claude working');
    expect($(alpha, 'button').title).toBe('alpha\nworkbox\n/work/alpha\nClick to open the terminal');

    expect(placeLabels().map((el) => el.textContent)).toEqual(['Uncategorized']);
    expect(placeLabels()[0].title).toBe('Uncategorized');

    // 标签页的悬停说明：复数（2 sessions）与单数（1 folder）
    expect(machineTab().title).toBe('workbox · 1 folder · 2 sessions');

    const roster = $(host, '[data-testid="pixel-roster"]');
    expect(roster.textContent).toContain('Sessions');
    expect(rosterRows().map((el) => el.textContent)).toEqual(['alphaclaude working · workbox', 'betaIdle · workbox']);
    expect(rosterRows()[0].title).toBe('alpha · workbox\nClick to open the terminal');
    expect($(roster, '[title="1 working"]')).toBeTruthy();
    expect($(roster, '[data-testid="pixel-roster-toggle"]').title).toBe('Hide the session list');

    const buttons = $$(host, 'button').map((b) => b.textContent);
    expect(buttons).toContain('Layout');
    expect(buttons).toContain('Settings');

    expect(host.textContent).not.toMatch(HAN);
  });

  test('等你确认 / 干完了 / 离线机器：名牌与会话列表的英文状态', () => {
    renderTown([session({ sessionId: 'alpha', isRunning: true })], []);
    act(() => {
      window.dispatchEvent(new window.CustomEvent('hook:event', {
        detail: { hookEvent: 'PermissionRequest', machineId: 'workbox', tmuxSession: 'alpha' },
      }));
    });
    const alpha = must(agentLabels().find((el) => el.textContent?.includes('alpha')), 'alpha 的名牌');
    expect(alpha.textContent).toContain('! Needs your confirmation');
    expect(rosterRows()[0].textContent).toContain('Needs your confirmation');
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
    expect(placeLabels().map((el) => el.textContent)).toEqual(['未分类']);
    expect(agentLabels()[0].textContent).toContain('claude 工作中');
    expect($(host, '[data-testid="pixel-roster"]').textContent).toContain('会话');
    const layoutBefore = __officeStateForTest().getLayout();
    const sigBefore = localStorage.getItem('hare:pixelLayoutSig:workbox');

    act(() => chooseLocale('en'));
    expect(placeLabels().map((el) => el.textContent)).toEqual(['Uncategorized']);
    expect(agentLabels()[0].textContent).toContain('claude working');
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

// ── 会话间消息与提问卡片 ──────────────────────────────────────

interface Ref { machineId: string; sessionId: string }
interface Message {
  id: string; threadId: string; from: Ref; to: Ref; text: string; createdAt: number; status: string;
  reason: string | null; auto: boolean; expectReply: boolean; replyId: string | null; replyTo: string | null; seen: boolean;
}

const A: Ref = { machineId: 'workbox', sessionId: 'api' };
const B: Ref = { machineId: 'gpubox1', sessionId: 'train' };
const NOW = Date.now();
const LONG_AGO = new Date(2025, 10, 5, 9, 3).getTime();   // 2025-11-05 09:03

let seq = 0;
function message(over: Partial<Message> = {}): Message {
  seq += 1;
  return {
    id: `m${seq}`, threadId: `t${seq}`, from: A, to: B, text: `hello ${seq}`, createdAt: NOW - 1000 + seq,
    status: 'delivered', reason: null, auto: false, expectReply: true, replyId: null, replyTo: null, seen: false,
    ...over,
  };
}

/** 「机器/会话」：组件的 JSDoc 把会话引用标成 object，这里按 Ref 读 */
const label = (ref: object) => {
  const { machineId, sessionId } = ref as Ref;
  return `${machineId}/${sessionId}`;
};

function threadFixture() {
  return groupThreads([
    // 一问一答：对方的回复是自动回复（没有显式回复，这一轮的最后输出）
    message({ threadId: 'tq', createdAt: LONG_AGO }),
    message({ threadId: 'tq', from: B, to: A, status: 'replied', replyTo: 'm1', auto: true, expectReply: false, createdAt: LONG_AGO + 60_000 }),
    message({ threadId: 'tb', status: 'queued', reason: 'target_running' }),
    message({ threadId: 'tx', status: 'undeliverable', reason: 'session_gone' }),
  ]);
}

function renderPanel(threads: ReturnType<typeof groupThreads>, hasMore = false): void {
  act(() => {
    root.render(
      <ThemeContext.Provider value={DARK}>
        <MessagesPanel
          threads={threads} hasMore={hasMore}
          sessionFilter={A} onClearSessionFilter={() => {}}
          sessionLabel={label} canSee={() => true}
          onSeen={() => {}} onOpenSession={() => {}} onClose={() => {}}
        />
      </ThemeContext.Provider>,
    );
  });
}

describe('会话间消息与提问卡片：英文界面', () => {
  beforeEach(mount);
  afterEach(unmount);

  test('消息抽屉：标题、筛选、状态、排队原因、条数（复数）、日期都是英文', () => {
    renderPanel(threadFixture(), true);
    const panel = $(host, '[role="dialog"]');
    expect(panel.getAttribute('aria-label')).toBe('Session messages');
    expect(panel.textContent).toContain("Read-only · Messages live only in the relay's memory and disappear once handled");
    expect($$(host, '.view-pill').map((b) => b.textContent)).toEqual(['All', 'Awaiting reply', 'Failed']);
    expect(panel.textContent).toContain('Only workbox/api');

    const chips = $$(host, '[data-thread-state]').map((el) => [el.dataset.threadState, el.textContent]);
    expect(chips).toEqual(expect.arrayContaining([['failed', 'Not delivered'], ['pending', 'Queued'], ['awaiting', 'Awaiting reply']]));
    expect(panel.textContent).toContain('2 messages');
    expect(panel.textContent).toContain('The recipient is busy; queued');
    expect(panel.textContent).toContain('The recipient session no longer exists');
    expect(panel.textContent).toContain('Auto');
    expect(panel.textContent).toContain('Delivered, awaiting reply');
    expect(panel.textContent).toContain('Nov 5 09:04');
    expect(panel.textContent).toContain('Showing the latest 500 messages; older ones are not loaded');
    const link = must($$(host, '.msg-session-link')[0], '会话名链接');
    expect(link.title).toBe('Open the terminal of workbox:api');
    expect(panel.textContent).not.toMatch(HAN);
  });

  test('先中文渲染，换成英文后同一个抽屉立即变英文', () => {
    act(() => chooseLocale('zh-CN'));
    renderPanel(threadFixture());
    const panel = $(host, '[role="dialog"]');
    expect(panel.textContent).toContain('会话间消息');
    expect(panel.textContent).toContain('对方在忙，排队中');
    expect(panel.textContent).toContain('11月5日 09:04');

    act(() => chooseLocale('en'));
    expect(panel.getAttribute('aria-label')).toBe('Session messages');
    expect(panel.textContent).toContain('The recipient is busy; queued');
    expect(panel.textContent).toContain('Nov 5 09:04');
    expect(panel.textContent).not.toMatch(HAN);
  });

  test('没有消息时的空状态', () => {
    renderPanel([]);
    expect(host.textContent).toContain('No session messages yet');
    expect(host.textContent).not.toMatch(HAN);
  });

  test('提问浮层：卡片外壳是英文，问题与选项（agent 写的）原样显示；回答失败的原因按码翻译，不认识的码原样附上', () => {
    const questions = [
      { id: 'q1', from: B, question: 'Which experiment first?', options: ['baseline', 'new method'], createdAt: 1 },
      { id: 'q2', from: A, question: 'Ship it?', options: [], createdAt: 2 },
    ];
    const answering = new Map([['q1', { error: 'already_answered' }], ['q2', { error: 'mystery_code' }]]);
    act(() => {
      root.render(
        <ThemeContext.Provider value={DARK}>
          <QuestionStack questions={questions} answering={answering} onAnswer={() => {}} sessionLabel={label} onOpenSession={() => {}} />
        </ThemeContext.Provider>,
      );
    });
    expect($(host, 'button[aria-expanded]').textContent).toBe('2 questions waiting for you');
    expect(host.querySelector('button[aria-expanded] [data-icon="chevron-down"]')).toBeTruthy();
    const cards = $$(host, '[role="group"]');
    expect(cards.map((c) => c.getAttribute('aria-label'))).toEqual(['Question from gpubox1/train', 'Question from workbox/api']);
    expect(cards[0].textContent).toContain('gpubox1/trainasks you');
    expect(cards[0].textContent).toContain('Which experiment first?');
    expect($$(cards[0], 'button').map((b) => b.textContent)).toEqual(['gpubox1/train', 'baseline', 'new method', 'Send']);
    expect($(cards[0], 'input', HTMLInputElement).placeholder).toBe('Or write a reply…');
    expect($(cards[1], 'input', HTMLInputElement).placeholder).toBe('Write your answer…');
    expect($(cards[0], '[role="alert"]').textContent).toBe('Someone has already answered this question');
    expect($(cards[1], '[role="alert"]').textContent).toBe('The answer was not sent: mystery_code');
    expect(host.textContent).not.toMatch(HAN);

    // 收起：单数
    act(() => $(host, 'button[aria-expanded]').click());
    act(() => {
      root.render(
        <ThemeContext.Provider value={DARK}>
          <QuestionStack questions={questions.slice(0, 1)} answering={new Map()} onAnswer={() => {}} sessionLabel={label} onOpenSession={() => {}} />
        </ThemeContext.Provider>,
      );
    });
    expect($(host, 'button[aria-expanded]').textContent).toBe('1 question waiting for you');
    expect(host.querySelector('button[aria-expanded] [data-icon="chevron-right"]')).toBeTruthy();
  });

  test('会话行徽标里的排队原因：换语言后跟着重新取词', () => {
    const sessions = [{ machineId: B.machineId, sessionId: B.sessionId }];
    const send = () => true;
    let feed: ((msg: object) => boolean) | null = null;
    function Probe() {
      const m = useSessionMessages(send, true, sessions);
      useEffect(() => { feed = m.handleMessage; }, [m.handleMessage]);
      return <output>{[...m.badges.values()].flatMap((b) => b.queuedReasons).join(' | ')}</output>;
    }
    act(() => chooseLocale('zh-CN'));
    act(() => root.render(<Probe />));
    act(() => {
      must(feed, 'handleMessage')({
        type: 'session_messages', machineId: null, sessionId: null, hasMore: false, unread: [],
        messages: [message({ status: 'queued', reason: 'human_typing' })],
      });
    });
    expect(host.textContent).toBe('有人正在对方终端里打字，排队中');
    act(() => chooseLocale('en'));
    expect(host.textContent).toBe("Someone is typing in the recipient's terminal; queued");
  });
});

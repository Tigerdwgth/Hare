// agent 向人提问（relay 的 agent-questions.js，docs/session-messaging.md 3.7 节）的前端接线：
// relay 推来的 session_questions / session_question → 桌面版主区顶上的提问条、手机版内容区顶上的卡片；
// 点选项 / 写一句 → answer_session_question；会话带 askOpen 时状态灯变红「等你回答」；答完（removed）卡片消失。
// App / MobileShell 全是真组件，替身只有宿主 API（tests/support/dashboard-harness.js）。问题的形状照 wireQuestion()。

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import App from '../src/App.jsx';
import MobileShell from '../src/mobile/MobileShell.jsx';
import { ThemeContext, DARK } from '../src/theme.js';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let restoreHost;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  localStorage.clear();
  localStorage.setItem('token', 'tok-alice');
  restoreHost = installDashboardHost();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  restoreHost();
});

const ws = () => FakeWebSocket.instances.at(-1);
const sent = (type) => ws().sent.filter(m => m.type === type);
const cards = () => Array.from(host.querySelectorAll('[role="group"][aria-label$="的提问"]'));
const pill = () => Array.from(host.querySelectorAll('[data-question-dock] button')).find(b => b.textContent.includes('个问题等你回答'));
const shownQuestion = card => card.querySelector('[data-question]').textContent;
const buttonIn = (el, text) => Array.from(el.querySelectorAll('button')).find(b => b.textContent === text);
const click = async (el) => {
  await act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
};
/** 卡片刚挪过的半秒内点击不算：等它过去 */
const settle = () => act(async () => new Promise(resolve => setTimeout(resolve, 520)));
async function typeInto(input, value) {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}

const sessions = (askOpen) => [
  { sessionId: 'api', cwd: '/w/api', tool: 'claude' },
  { sessionId: 'train', cwd: '/w/train', tool: 'claude', askOpen, statusPhase: askOpen ? 'question' : 'idle' },
];
function question(over = {}) {
  return {
    id: 'q_1', from: { machineId: 'mA', sessionId: 'train' }, question: '先跑哪个实验？\n第二行说明', options: ['A：基线', 'B：新方法'],
    status: 'open', createdAt: 1_700_000_000_000, answer: null, answeredBy: null, answeredAt: null, ...over,
  };
}

async function bootDesktop() {
  await act(async () => { root.render(<App />); });
  await act(async () => { ws().open(); });
  await act(async () => {
    ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }] });
    ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: sessions(false) });
  });
}

describe('桌面版', () => {
  test('回答回执丢失后重连，仍开放的问题可再次提交原草稿', async () => {
    await bootDesktop();
    await act(async () => ws().emit({ type: 'session_questions', questions: [question()] }));
    await settle();
    expect(cards()[0].querySelector('input')).toBeNull();   // 有选项时输入框先收着，提问条只占两行
    await click(buttonIn(cards()[0], '写一句…'));
    await typeInto(cards()[0].querySelector('input'), '重连后的回答');
    await click(buttonIn(cards()[0], '发送'));
    expect(cards()[0].querySelector('input').disabled).toBe(true);
    await act(async () => ws().close());
    await act(async () => new Promise(resolve => setTimeout(resolve, 1100)));
    await act(async () => ws().open());
    await act(async () => ws().emit({ type: 'session_questions', questions: [question()] }));
    expect(cards()[0].querySelector('input').value).toBe('重连后的回答');
    expect(buttonIn(cards()[0], '发送').disabled).toBe(false);
  });

  test('连上就拉问题列表；问题显示成卡片，会话灯变红；点选项发 answer_session_question；答完卡片消失、灯恢复', async () => {
    await bootDesktop();
    expect(sent('list_session_questions')).toEqual([{ type: 'list_session_questions' }]);
    expect(cards()).toHaveLength(0);

    await act(async () => {
      ws().emit({ type: 'session_questions', questions: [question()] });
      ws().emit({ type: 'session_messages', messages: [] });
      ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: sessions(true) });
    });
    expect(cards()).toHaveLength(1);
    const card = cards()[0];
    expect(card.closest('[data-question-dock]')?.nextElementSibling?.querySelector('[data-docs-shell], .xterm, button')).toBeTruthy();
    expect(card.textContent).toContain('先跑哪个实验？');
    expect(card.textContent).toContain('mA/train');
    // 摊开时不再多占一行写「1 个问题等你回答」，收起后才有
    expect(Array.from(host.querySelectorAll('button')).some(b => b.textContent.includes('个问题等你回答'))).toBe(false);
    const light = Array.from(host.querySelectorAll('.sess-item')).find(d => d.textContent.includes('train')).querySelector('span[title="等你回答"]');
    expect(light).toBeTruthy();

    await settle();
    await click(buttonIn(card, 'B：新方法'));
    expect(sent('answer_session_question')).toEqual([{
      type: 'answer_session_question', requestId: 'q_1', machineId: 'mA', sessionId: 'train', questionId: 'q_1', choice: 1,
    }]);
    expect(buttonIn(cards()[0], 'A：基线').disabled).toBe(true);   // 等回执期间不能再点

    await act(async () => {
      ws().emit({ type: 'session_question_result', requestId: 'q_1', questionId: 'q_1' });
      ws().emit({ type: 'session_question', question: question({ status: 'answered', answer: 'B：新方法' }), removed: true });
      ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: sessions(false) });
    });
    expect(cards()).toHaveLength(0);
    expect(host.querySelector('span[title="等你回答"]')).toBeNull();
  });

  test('卡片是自己弹出来的：不写 agent 的标题，和通知一样只写会话名；列表里照样显示标题', async () => {
    const titled = [{ sessionId: 'new-claude-17', cwd: '/w/train', tool: 'claude', title: '给客户报价涨三成', titleSource: 'auto', agentTitle: '给客户报价涨三成' }];
    await bootDesktop();
    await act(async () => {
      ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: titled });
      ws().emit({ type: 'session_questions', questions: [question({ from: { machineId: 'mA', sessionId: 'new-claude-17' } })] });
    });
    expect(host.querySelector('.sess-item .sess-name').textContent).toBe('给客户报价涨三成');
    expect(cards()[0].getAttribute('aria-label')).toContain('mA/train');
    expect(cards()[0].outerHTML).not.toContain('报价');
  });

  test('写一句话回答（回车提交，输入法组字中不提交）；relay 回错误时卡片上说人话；都收起后来了新问题，只摊开新的', async () => {
    await bootDesktop();
    await act(async () => { ws().emit({ type: 'session_question', question: question({ options: [] }) }); });
    const input = cards()[0].querySelector('input');
    expect(input.placeholder).toBe('写下你的回答…');
    expect(document.activeElement).not.toBe(input);   // 自己冒出来的输入框不抢焦点
    await typeInto(input, '先别跑，等我看日志');
    await act(async () => { input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true })); });
    expect(sent('answer_session_question')).toHaveLength(0);
    await act(async () => { input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(sent('answer_session_question')[0].text).toBe('先别跑，等我看日志');
    await act(async () => { ws().emit({ type: 'session_question_result', requestId: 'q_1', questionId: 'q_1', error: 'already_answered' }); });
    expect(cards()[0].querySelector('[role="alert"]').textContent).toBe('这个问题已经有人答过了');

    await settle();
    await click(host.querySelector('button[aria-label="收起问题"]'));
    expect(cards()).toHaveLength(0);
    expect(pill().textContent).toBe('1 个问题等你回答');
    await act(async () => { ws().emit({ type: 'session_question', question: question({ id: 'q_2', question: '第二个', createdAt: 1_700_000_001_000 }) }); });
    expect(cards().map(shownQuestion)).toEqual(['第二个']);
    expect(pill().textContent).toBe('1 个问题等你回答');   // 收起的那一个还在
    await settle();
    await click(pill());
    expect(cards().map(shownQuestion)).toEqual(['第二个', '先跑哪个实验？\n第二行说明']);   // 新的在前
    expect(pill()).toBeUndefined();
    await act(async () => { ws().emit({ type: 'session_question', question: question({ id: 'q_3', question: '第三个', createdAt: 1_700_000_002_000 }) }); });
    expect(cards().map(shownQuestion)).toEqual(['第二个', '先跑哪个实验？\n第二行说明', '第三个']);   // 摊开之后来的排在最后
  });

  test('正在看一个问题时又来一个：新的排在后面，原来的不挪地方；重连后整份列表重发，次序也不变', async () => {
    await bootDesktop();
    await act(async () => { ws().emit({ type: 'session_questions', questions: [question()] }); });
    const first = cards()[0], second = question({ id: 'q_2', question: '第二个', createdAt: 1_700_000_001_000 });
    await act(async () => { ws().emit({ type: 'session_question', question: second }); });
    expect(cards()[0]).toBe(first);
    expect(cards().map(shownQuestion)).toEqual(['先跑哪个实验？\n第二行说明', '第二个']);
    await act(async () => { ws().emit({ type: 'session_questions', questions: [question(), second] }); });
    expect(cards().map(shownQuestion)).toEqual(['先跑哪个实验？\n第二行说明', '第二个']);
  });

  test('答完一个，下一张卡片补上来：双击的第二下不会把它也答了', async () => {
    await bootDesktop();
    await act(async () => { ws().emit({ type: 'session_questions', questions: [question(), question({ id: 'q_2', question: '第二个', createdAt: 1_700_000_001_000 })] }); });
    await settle();
    await click(buttonIn(cards()[0], 'A：基线'));
    await act(async () => { ws().emit({ type: 'session_question', question: question({ status: 'answered' }), removed: true }); });
    await click(buttonIn(cards()[0], 'A：基线'));
    expect(sent('answer_session_question').map(m => m.questionId)).toEqual(['q_1']);
    await settle();
    await click(buttonIn(cards()[0], 'A：基线'));
    expect(sent('answer_session_question').map(m => m.questionId)).toEqual(['q_1', 'q_2']);
  });

  test('长问题先显示两行，点一下看全文；全文是普通文字，再点不收回去，整条收起再打开又是两行', async () => {
    await bootDesktop();
    await act(async () => { ws().emit({ type: 'session_question', question: question() }); });
    await settle();
    const text = () => cards()[0].querySelector('[data-question]');
    const shape = () => [text().getAttribute('role'), text().getAttribute('aria-expanded'), text().style.webkitLineClamp];
    expect(shape()).toEqual(['button', 'false', '2']);
    await click(text());
    expect(shape()).toEqual([null, null, '']);
    await click(text());
    expect(shape()).toEqual([null, null, '']);
    await click(host.querySelector('button[aria-label="收起问题"]'));
    await settle();
    await click(pill());
    expect(shape()).toEqual(['button', 'false', '2']);
    await act(async () => { text().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(shape()).toEqual([null, null, '']);
  });
});

describe('手机版', () => {
  const later = { ...question({ id: 'q_2', question: '发布说明写不写？', options: [] }), createdAt: 1_700_000_100_000 };
  const ours = question({ id: 'q_3', from: { machineId: 'mA', sessionId: 'api' }, question: '接口要不要改名？' });
  const badge = () => host.querySelector('.mobile-question-count');
  const texts = () => cards().map(card => card.textContent).map(text => ['先跑哪个', '发布说明', '接口要不要'].find(start => text.includes(start)));
  const emit = message => act(async () => { ws().emit(message); });
  const report = list => emit({ type: 'active_sessions', machineId: 'mA', sessions: list });
  const row = name => Array.from(host.querySelectorAll('.mobile-session-row')).find(el => el.textContent.includes(name));
  // jsdom 不排版：问题一个挨一个排下来，都在眼前。被别的页面盖住、在边缘下面的情形在 tests/phone-stays-put-browser.test.mts 里用真 Chrome 看
  const questionTexts = () => [...host.querySelectorAll('[data-question-dock] [data-question]')];
  const layout = Element.prototype.getBoundingClientRect;
  beforeEach(() => {
    Element.prototype.getBoundingClientRect = function () { return questionTexts().includes(this) ? new DOMRect(0, questionTexts().indexOf(this) * 100, 390, 100) : layout.call(this); };
    document.elementFromPoint = (_x, y) => questionTexts()[Math.floor(y / 100)] ?? null;
  });
  afterEach(() => {
    Element.prototype.getBoundingClientRect = layout;
    delete document.elementFromPoint;
  });
  async function bootPhone(questions = []) {
    await act(async () => {
      root.render(
        <ThemeContext.Provider value={DARK}>
          <MobileShell token="tok" onAuthFailed={async () => null} isDark onToggleTheme={() => {}} />
        </ThemeContext.Provider>
      );
    });
    await act(async () => { ws().open(); });
    await emit({ type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }] });
    await report(sessions(true));
    await emit({ type: 'session_questions', questions });
  }

  test('正看着一个终端：别的会话来的问题收着，数字变红；点开它在最前，看过就不红了', async () => {
    await bootPhone([question()]);
    await click(row('api'));
    expect(texts()).toEqual([]);   // 列表页上看过的，也不跟到别的终端上来
    expect(badge().getAttribute('aria-label')).toBe('1 个问题等你回答');
    await emit({ type: 'session_question', question: later });
    expect(texts()).toEqual([]);
    expect(badge().getAttribute('aria-label')).toBe('2 个问题等你回答，有新的');
    // 红的是没看过，不是没回答
    const red = badge().firstChild.style.background;
    await click(badge());
    expect(texts()).toEqual(['发布说明', '先跑哪个']);
    expect(badge().getAttribute('aria-label')).toBe('2 个问题等你回答');
    expect(badge().firstChild.style.background).not.toBe(red);
    await click(badge());
    expect(texts()).toEqual([]);
  });

  test('正看着的会话自己的问题直接摊开，收着的旧问题不跟着出来；去到提问的会话，它的问题在那里', async () => {
    await bootPhone();
    await click(row('api'));
    await emit({ type: 'session_question', question: question() });
    await emit({ type: 'session_question', question: ours });
    expect(texts()).toEqual(['接口要不要']);
    await click(host.querySelector('header button[aria-label="会话列表"]'));
    await click(row('train'));
    expect(texts()).toEqual(['先跑哪个']);
    expect(badge().getAttribute('aria-label')).toBe('2 个问题等你回答');
  });

  test('还有没看过的：点数字是打开，不是收起正摊着的那个', async () => {
    await bootPhone();
    await click(row('api'));
    await emit({ type: 'session_question', question: ours });
    await emit({ type: 'session_question', question: question() });
    await click(badge());
    expect(texts()).toEqual(['先跑哪个', '接口要不要']);
  });

  test('回答写了一半：收起再打开、换个会话看看再回来，字都还在；发送失败也留着', async () => {
    await bootPhone([question()]);
    const field = () => cards()[0].querySelector('input');
    await typeInto(field(), '先跑基线');
    await click(badge());
    await click(badge());
    expect(field().value).toBe('先跑基线');
    await click(badge());
    await click(row('api'));
    await click(host.querySelector('header button[aria-label="会话列表"]'));
    await click(row('train'));
    await click(badge());
    expect(field().value).toBe('先跑基线');
    await click(buttonIn(cards()[0], '发送'));
    await emit({ type: 'session_question_result', questionId: 'q_1', error: 'boom' });
    await click(badge());
    await click(badge());
    expect(field().value).toBe('先跑基线');
  });

  test('手机放在口袋里时来的问题：拿出来看见了才不红', async () => {
    await bootPhone();
    const phoneIs = visibility => act(async () => {
      Object.defineProperty(document, 'visibilityState', { value: visibility, configurable: true });
      document.dispatchEvent(new window.Event('visibilitychange'));
    });
    await phoneIs('hidden');
    await emit({ type: 'session_question', question: question() });
    expect(badge().getAttribute('aria-label')).toBe('1 个问题等你回答，有新的');
    await phoneIs('visible');
    delete document.visibilityState;
    expect(badge().getAttribute('aria-label')).toBe('1 个问题等你回答');
  });

  test('列表页上新来的照旧摊开，收起过的留着', async () => {
    await bootPhone([question()]);
    await click(badge());
    expect(texts()).toEqual([]);
    await emit({ type: 'session_question', question: later });
    expect(texts()).toEqual(['发布说明']);
  });

  test('提问的会话已经结束：点它的名字说一声，问题留着', async () => {
    await bootPhone([question()]);
    await report(sessions(true).filter(s => s.sessionId !== 'train'));
    await click(cards()[0].querySelector('button'));
    expect(host.textContent).toContain('这个会话已经不在了');
    expect(texts()).toEqual(['先跑哪个']);
    expect(host.querySelector('.mobile-header[data-terminal="true"]')).toBeNull();
  });

  test('顶栏徽标可收起和展开问题，点选项发回答；会话列表里灯变红', async () => {
    await act(async () => {
      root.render(
        <ThemeContext.Provider value={DARK}>
          <MobileShell token="tok" onAuthFailed={async () => null} isDark onToggleTheme={() => {}} />
        </ThemeContext.Provider>
      );
    });
    await act(async () => { ws().open(); });
    await act(async () => {
      ws().emit({ type: 'machine_list', machines: [{ machineId: 'mA', defaultWorkDir: '/w' }] });
      ws().emit({ type: 'active_sessions', machineId: 'mA', sessions: sessions(true) });
      ws().emit({ type: 'session_questions', questions: [question()] });
    });
    expect(sent('list_session_questions')).toHaveLength(1);
    expect(cards()).toHaveLength(1);
    const badge = host.querySelector('header button[aria-label="1 个问题等你回答"]');
    expect(badge.textContent).toBe('1');
    await click(badge);
    expect(cards()).toHaveLength(0);
    await click(badge);
    expect(cards()).toHaveLength(1);
    expect(host.querySelector('span[title="等你回答"]')).toBeTruthy();
    await settle();
    await click(buttonIn(cards()[0], 'A：基线'));
    expect(sent('answer_session_question')[0]).toMatchObject({ questionId: 'q_1', choice: 0, machineId: 'mA', sessionId: 'train' });
    await act(async () => { ws().emit({ type: 'session_question', question: question({ status: 'answered' }), removed: true }); });
    expect(cards()).toHaveLength(0);
  });
});

// agent 向人提问（relay 的 agent-questions.js，docs/session-messaging.md 3.7 节）的前端接线：
// relay 推来的 session_questions / session_question → 桌面版右上角浮层、手机版内容区顶上的卡片；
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
const buttonIn = (el, text) => Array.from(el.querySelectorAll('button')).find(b => b.textContent === text);
const click = async (el) => {
  await act(async () => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
};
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
    expect(card.textContent).toContain('问你');
    expect(Array.from(host.querySelectorAll('button')).some(b => b.textContent.startsWith('1 个问题等你回答'))).toBe(true);
    const light = Array.from(host.querySelectorAll('.sess-item')).find(d => d.textContent.includes('train')).querySelector('span[title="等你回答"]');
    expect(light).toBeTruthy();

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

  test('写一句话回答（回车提交，输入法组字中不提交）；relay 回错误时卡片上说人话；收起后新问题进来自动展开', async () => {
    await bootDesktop();
    await act(async () => { ws().emit({ type: 'session_question', question: question({ options: [] }) }); });
    const input = cards()[0].querySelector('input');
    expect(input.placeholder).toBe('写下你的回答…');
    await typeInto(input, '先别跑，等我看日志');
    await act(async () => { input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true })); });
    expect(sent('answer_session_question')).toHaveLength(0);
    await act(async () => { input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    expect(sent('answer_session_question')[0].text).toBe('先别跑，等我看日志');
    await act(async () => { ws().emit({ type: 'session_question_result', requestId: 'q_1', questionId: 'q_1', error: 'already_answered' }); });
    expect(cards()[0].querySelector('[role="alert"]').textContent).toBe('这个问题已经有人答过了');

    const toggle = () => Array.from(host.querySelectorAll('button')).find(b => b.textContent.includes('个问题等你回答'));
    await click(toggle());
    expect(cards()).toHaveLength(0);
    await act(async () => ws().emit({ type: 'session_questions', questions: [] }));
    await act(async () => { ws().emit({ type: 'session_question', question: question({ id: 'q_2', question: '第二个', createdAt: 1_700_000_001_000 }) }); });
    expect(cards().map(c => c.textContent.includes('第二个'))).toEqual([true]);
  });
});

describe('手机版', () => {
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
    await click(buttonIn(cards()[0], 'A：基线'));
    expect(sent('answer_session_question')[0]).toMatchObject({ questionId: 'q_1', choice: 0, machineId: 'mA', sessionId: 'train' });
    await act(async () => { ws().emit({ type: 'session_question', question: question({ status: 'answered' }), removed: true }); });
    expect(cards()).toHaveLength(0);
  });
});

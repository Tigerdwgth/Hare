// 终端面板重新打开时的画面，以及手机上隐藏久了的终端不再收输出。挂真面板、真 xterm；
// relay 用 FakeWebSocket 扮演，开发机的回放按 zmx 的真实格式给：最后一个观众走后再附着时，
// 开头只有 ESC[0m ESC[2J ESC[H，后面是整份历史，没有 ESC c（还有别的观众时开发机才会先发它）；最后总是光标的样式。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Terminal } from '@xterm/xterm';
import TerminalPanel from '../src/TerminalPanel.jsx';
import MobileTerminal from '../src/mobile/MobileTerminal.jsx';
import { FakeWebSocket, installDashboardHost } from './support/dashboard-harness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const b64 = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const HISTORY = Array.from({ length: 60 }, (_, i) => `line-${i + 1};`);
const REPLAY = '\x1b[0m\x1b[2J\x1b[H' + HISTORY.join('\r\n') + '\x1b[0 q';

let host;
let root;
let restore;
let copied;
let props;

beforeEach(() => {
  restore = installDashboardHost();
  vi.useFakeTimers();
  copied = [];
  Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
  Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text) => { copied.push(text); } }, configurable: true });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  props = { machineId: 'workbox', sessionId: 'build', command: ['claude'], visible: true, connected: true, onClose() {} };
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete navigator.clipboard;
  delete window.isSecureContext;
  vi.useRealTimers();
  vi.restoreAllMocks();
  restore();
});

async function render(Panel, change = {}) {
  props = { ...props, ...change };
  await act(async () => { root.render(<Panel {...props} />); });
}
const advance = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const output = (ws, text) => act(async () => {
  ws.emit({ type: 'pty_data', machineId: 'workbox', sessionId: 'build', data: b64(text) });
});
const types = (ws) => ws.sent.map(m => m.type);

/** 「复制」按钮：没有选区时给出整个缓冲区，包括滚上去的历史 */
async function wholeBuffer() {
  const button = [...host.querySelectorAll('button')].find(b => b.textContent === '复制' || b.getAttribute('aria-label') === '复制');
  await act(async () => { button.click(); });
  return copied.at(-1);
}

test.each([['桌面', TerminalPanel], ['手机', MobileTerminal]])('%s：选着字时，终端自己回答程序的话不算打字，选区还在；从输入框发出一行才取消', async (_, Panel) => {
  const ws = new FakeWebSocket('ws://relay'), opened = vi.spyOn(Terminal.prototype, 'open');
  await render(Panel, { ws });
  await advance(200);
  await output(ws, '\x1b[0m\x1b[2J\x1b[Hwords to keep\x1b[0 q');
  await advance(200);
  const [term] = opened.mock.contexts, sent = () => ws.sent.filter(m => m.type === 'terminal_input').map(m => atob(m.data));
  term.select(0, 0, 5);
  await output(ws, '\x1b[6n');   // 光标在哪？
  await advance(200);
  expect([sent(), term.getSelection()]).toEqual([['\x1b[1;14R'], 'words']);
  const box = host.querySelector('[data-terminal-composer]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(box, 'go on');
    box.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
  await act(async () => { box.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
  await advance(200);
  expect([sent().slice(1).join(''), term.hasSelection()]).toEqual(['go on\r', false]);
});

describe.each([['桌面', TerminalPanel], ['手机', MobileTerminal]])('%s：重新打开', (_, Panel) => {
  test('断线重连后历史只有一份，断线前最后一刻的输出也不会留在重放前面', async () => {
    const first = new FakeWebSocket('ws://relay');
    await render(Panel, { ws: first });
    await advance(200);
    expect(types(first)).toContain('open_terminal');
    await output(first, REPLAY);
    await advance(200);
    expect((await wholeBuffer()).match(/line-1;/g)).toHaveLength(1);

    // 这一段还排在写入队列里，连接就换了
    await output(first, '\r\nlast words before the drop');
    first.close();
    const second = new FakeWebSocket('ws://relay');
    await render(Panel, { ws: second });
    expect(types(second)).toContain('open_terminal');
    await output(second, REPLAY);
    await advance(200);
    const text = await wholeBuffer();
    for (const line of HISTORY) expect(text.split(line)).toHaveLength(2);
    expect(text).not.toContain('last words');
  });

  test('重新打开后没有重放（会话已经结束、开发机离线）：最后一屏还在', async () => {
    const first = new FakeWebSocket('ws://relay');
    await render(Panel, { ws: first });
    await advance(200);
    await output(first, REPLAY);
    await advance(200);
    first.close();
    const second = new FakeWebSocket('ws://relay');
    await render(Panel, { ws: second, connected: false, ended: true });
    await advance(5000);
    expect(types(second)).toContain('open_terminal');
    expect(host.querySelector('.xterm-rows').textContent).toContain('line-60;');
  });

  test('开发机重启、连接没断：relay 替它重新打开，历史也只有一份', async () => {
    const ws = new FakeWebSocket('ws://relay');
    await render(Panel, { ws });
    await advance(200);
    await output(ws, REPLAY);
    await advance(200);
    // 掉线前最后一段输出还没写进终端：它不是重放，不能拿它清屏
    await output(ws, '\r\nlast words');
    await render(Panel, { connected: false, machineOffline: true });
    await advance(200);
    expect(host.querySelector('.xterm-rows').textContent).toContain('line-60;last words');
    await render(Panel, { connected: true, machineOffline: false });
    await output(ws, REPLAY);
    await advance(200);
    expect((await wholeBuffer()).match(/line-1;/g)).toHaveLength(1);
    expect(types(ws).filter(type => type === 'open_terminal')).toHaveLength(1);
  });
});

describe('手机：隐藏的终端', () => {
  const typeDirectly = () => act(() => host.querySelector('[role=switch]').click());
  async function openAndHide() {
    const ws = new FakeWebSocket('ws://relay');
    await render(MobileTerminal, { ws });
    await advance(200);
    await output(ws, REPLAY);
    await advance(200);
    await render(MobileTerminal, { visible: false });
    return ws;
  }

  test('满一分钟就退掉观众身份；再显示时重新打开，历史只有一份，草稿还在', async () => {
    const ws = new FakeWebSocket('ws://relay');
    await render(MobileTerminal, { ws });
    await advance(200);
    await output(ws, REPLAY);
    const box = host.querySelector('textarea[aria-label="终端输入框"]');
    box.value = 'half a sentence';
    await render(MobileTerminal, { visible: false });
    await advance(59_000);
    expect(types(ws)).not.toContain('close_terminal');
    await advance(1000);
    expect(ws.sent.filter(m => m.type === 'close_terminal')).toEqual([{ type: 'close_terminal', machineId: 'workbox', sessionId: 'build' }]);
    await advance(300_000);
    expect(types(ws).filter(type => type === 'close_terminal')).toHaveLength(1);

    await render(MobileTerminal, { visible: true });
    await advance(200);
    expect(types(ws).filter(type => type === 'open_terminal')).toHaveLength(2);
    await output(ws, REPLAY);
    await advance(200);
    expect((await wholeBuffer()).match(/line-1;/g)).toHaveLength(1);
    expect(box.value).toBe('half a sentence');
  });

  test('一分钟内切回来：不断开，也不重新打开', async () => {
    const ws = await openAndHide();
    await advance(59_000);
    await render(MobileTerminal, { visible: true });
    await advance(120_000);
    expect(types(ws)).not.toContain('close_terminal');
    expect(types(ws).filter(type => type === 'open_terminal')).toHaveLength(1);
  });

  test.each([['直连模式：路径敲进终端', true], ['挂成卡片', false]])('有上传在等回执：等传完之后再断开（%s）', async (_, direct) => {
    const ws = new FakeWebSocket('ws://relay');
    await render(MobileTerminal, { ws });
    await advance(200);
    if (direct) typeDirectly();
    const input = host.querySelector('input[type="file"]');
    Object.defineProperty(input, 'files', { value: [new File(['x'], 'shot.png', { type: 'image/png' })], configurable: true });
    await act(async () => { input.dispatchEvent(new window.Event('change', { bubbles: true })); });
    await advance(100);   // 读文件
    expect(types(ws)).toContain('upload_file');
    await render(MobileTerminal, { visible: false });
    await advance(130_000);
    expect(types(ws)).not.toContain('close_terminal');

    const { uploadId } = ws.sent.find(m => m.type === 'upload_file');
    await act(async () => { ws.emit({ type: 'file_uploaded', uploadId, path: '/work/shot.png' }); });
    expect(ws.sent.filter(m => m.type === 'terminal_input').map(m => m.data)).toEqual(direct ? [b64('/work/shot.png ')] : []);
    await advance(60_000);
    expect(types(ws).at(-1)).toBe('close_terminal');
    await render(MobileTerminal, { visible: true });
    expect(!!host.querySelector('[data-status=ready]')).toBe(!direct);
  });

  test('直连模式下等连接的上传，在切走之后才传完：路径留到终端重新打开才敲进去', async () => {
    const first = new FakeWebSocket('ws://relay');
    await render(MobileTerminal, { ws: first });
    await advance(200);
    typeDirectly();
    first.close();
    await render(MobileTerminal, { connected: false });
    const input = host.querySelector('input[type="file"]');
    Object.defineProperty(input, 'files', { value: [new File(['x'], 'shot.png', { type: 'image/png' })], configurable: true });
    await act(async () => { input.dispatchEvent(new window.Event('change', { bubbles: true })); });
    await render(MobileTerminal, { visible: false });

    const second = new FakeWebSocket('ws://relay');
    await render(MobileTerminal, { ws: second, connected: true });
    await advance(100);
    const { uploadId } = second.sent.find(m => m.type === 'upload_file');
    await act(async () => { second.emit({ type: 'file_uploaded', uploadId, path: '/work/shot.png' }); });
    // 这条连接上还没打开过终端：开发机那边没有 PTY，现在发过去过几秒就丢了
    await advance(30_000);
    expect(types(second)).toEqual(['upload_file']);
    await render(MobileTerminal, { visible: true });
    await advance(200);
    expect(types(second).filter(type => type !== 'terminal_resize')).toEqual(['upload_file', 'open_terminal', 'terminal_input']);
    expect(second.sent.find(m => m.type === 'terminal_input').data).toBe(b64('/work/shot.png '));
  });

  test('整页切到后台：正在看的终端只撤销尺寸，不断开', async () => {
    const ws = new FakeWebSocket('ws://relay');
    await render(MobileTerminal, { ws });
    await advance(200);
    const spy = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await advance(300_000);
    expect(types(ws).at(-1)).toBe('release_size');
    expect(types(ws)).not.toContain('close_terminal');
    spy.mockRestore();
  });
});

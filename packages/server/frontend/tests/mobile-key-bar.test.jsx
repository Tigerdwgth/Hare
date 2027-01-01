// 手机版工具条：点每个键真的发出了对应的字节吗。
// 渲染真组件、派发真 click，断言的是「这条工具条的全部契约」——
// 手机上没有物理键盘，Esc / Tab / 方向键 / Ctrl-C 只有这一个入口，发错了就没有别的路能补。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import MobileKeyBar, { MobileSendKeys } from '../src/mobile/MobileKeyBar.jsx';
import { REPEAT_DELAY_MS, REPEAT_EVERY_MS } from '../src/mobile/useKeyRepeat';
import { KEY_SEQUENCES } from '../src/mobile/key-sequences.js';
import TerminalMoreKeys from '../src/TerminalMoreKeys';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let calls;

function render(overrides = {}) {
  const props = {
    onSendText: (t) => calls.push(['text', t]),
    onSendToProgram: (text) => calls.push(['program', text]),
    onInsertNewline: () => calls.push(['newline']),
    onPickFiles: () => calls.push(['files']),
    onCopyAll: () => calls.push(['copy']),
    onCopyCommand: () => calls.push(['copyCommand']),
    onScrollToBottom: () => calls.push(['bottom']),
    onPaste: () => calls.push(['paste']),
    onSlashCommand: (cmd) => calls.push(['slash', cmd]),
    directKeyboard: false,
    onToggleDirectKeyboard: () => calls.push(['toggle']),
    ...overrides,
  };
  act(() => { root.render(<MobileKeyBar {...props} />); });
}

/** 按可见文字找按钮，只有图标的按名字（title）找 */
function button(label) {
  const found = Array.from(host.querySelectorAll('button')).find(b => (b.textContent || b.title) === label);
  if (!found) throw new Error(`工具条上没有「${label}」按钮，现有：${Array.from(host.querySelectorAll('button')).map(b => b.textContent || b.title).join(' / ')}`);
  return found;
}

const direct = () => host.querySelector('[role=switch]');

function click(label) {
  act(() => { button(label).dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  calls = [];
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('按键发出的字节', () => {
  test('等待确认时优先显示单字符回答，离开等待后立即收起', () => {
    render({ permissionPending: true, options: [] });
    for (const key of ['1', '2', '3', 'y', 'n']) click(key);
    expect(calls).toEqual(['1', '2', '3', 'y', 'n'].map(key => ['program', key]));
    render({ permissionPending: false, options: [] });
    expect(Array.from(host.querySelectorAll('button')).some(b => b.textContent === '1')).toBe(false);
  });

  test('断线时要回答的选项还在、只是按不动；「更多」里只有换行能用，会话结束了连它也不能', () => {
    const usable = () => Array.from(host.querySelectorAll('button')).filter(b => !b.matches(':disabled')).map(b => b.textContent || b.title);
    render({ permissionPending: true, options: ['1. Yes', '2. No'], disabled: true });
    expect(button('1. Yes').matches(':disabled')).toBe(true);
    expect(usable()).toEqual(['更多', '换行']);
    click('换行');
    expect(calls).toEqual([['newline']]);
    render({ disabled: true, ended: true });
    expect(usable()).toEqual([]);
  });

  test('常用键的顺序：Esc、^C、Tab，连成一组的 ← ↓ ↑ →，回到最新，更多；低频操作收在更多里', () => {
    render();
    const bar = Array.from(host.querySelectorAll('button')).filter(b => !b.closest('[popover]'));
    expect(bar.map(b => b.title)).toEqual(['Escape', 'Ctrl+C（中断当前命令）', 'Tab', '左方向键', '下方向键', '上方向键', '右方向键', '回到最新输出', '更多']);
    expect(bar.map(b => b.getAttribute('aria-label'))).toEqual(bar.map(b => b.title));
    const arrows = host.querySelector('[role=group][aria-label="方向键"]');
    expect(Array.from(arrows.children)).toEqual(bar.slice(3, 7));
    expect(direct().closest('[popover]')).toBeTruthy();
  });

  test('「更多」分组：控制键、助手命令、剪贴板与文件；命令行会话没有助手命令', () => {
    const groups = () => Object.fromEntries(Array.from(host.querySelectorAll('[popover] [role=group]')).map(group =>
      [document.getElementById(group.getAttribute('aria-labelledby')).textContent, Array.from(group.querySelectorAll('button')).map(b => b.textContent)]));
    render();
    expect(groups()).toEqual({ 控制键: ['Shift ←', '换行'], 助手命令: ['继续', '/clear', '/compact'], 剪贴板与文件: ['复制', '复制命令', '粘贴', '图片/文件'] });
    for (const key of host.querySelectorAll('[popover] button')) expect(key.querySelector('svg')).toBeTruthy();
    render({ harness: 'shell' });
    expect(Object.keys(groups())).toEqual(['控制键', '剪贴板与文件']);
  });
  const cases = [
    ['Esc', KEY_SEQUENCES.esc],
    ['Tab', KEY_SEQUENCES.tab],
    ['上方向键', KEY_SEQUENCES.up],
    ['下方向键', KEY_SEQUENCES.down],
    ['左方向键', KEY_SEQUENCES.left],
    ['Shift ←', '\x1b[1;2D'],
    ['右方向键', KEY_SEQUENCES.right],
    ['^C', KEY_SEQUENCES.ctrlC],
  ];
  for (const [label, seq] of cases) {
    test(`${label} → ${JSON.stringify(seq)}`, () => {
      render();
      click(label);
      expect(calls).toEqual([['text', seq]]);
    });
  }

  test('继续通过整行发送操作交给程序', () => {
    render();
    click('继续');
    expect(calls).toEqual([['program', '继续\r']]);
  });

  test('序列本身就是终端认的那几条转义码', () => {
    // 写死期望值，避免「组件和常量一起改错还互相印证」的假绿
    expect(KEY_SEQUENCES.esc).toBe('\x1b');
    expect(KEY_SEQUENCES.up).toBe('\x1b[A');
    expect(KEY_SEQUENCES.down).toBe('\x1b[B');
    expect(KEY_SEQUENCES.left).toBe('\x1b[D');
    expect(KEY_SEQUENCES.right).toBe('\x1b[C');
    expect(KEY_SEQUENCES.ctrlC).toBe('\x03');
    expect(KEY_SEQUENCES.tab).toBe('\t');
  });
});

describe('非字节类的动作', () => {
  test('「图片/文件」打开选择框', () => {
    render();
    click('图片/文件');
    expect(calls).toEqual([['files']]);
  });

  test('复制 调的是复制入口', () => {
    render();
    click('复制');
    expect(calls).toEqual([['copy']]);
  });

  test('复制命令 调的是复制命令入口，不是普通复制', () => {
    render();
    click('复制命令');
    expect(calls).toEqual([['copyCommand']]);
  });

  test('直连是个开关：切换按键直达模式，读得出、看得见现在开没开', () => {
    render({ directKeyboard: false });
    expect(direct().getAttribute('aria-checked')).toBe('false');
    expect(direct().title).toMatch(/输入框模式/);
    act(() => direct().click());
    expect(calls).toEqual([['toggle']]);

    render({ directKeyboard: true });
    expect(direct().getAttribute('aria-checked')).toBe('true');
    expect(direct().title).toMatch(/按键直达终端/);
  });
});

// 按键多大、排成一行、让开手势条，在真浏览器里量（tests/native-bridge-browser.test.mts）
describe('手机上的可点性', () => {
  // iPadOS 26 的 WebKit 上，拦下 pointerdown 之后 mousedown 照样来，焦点在那时走掉
  test.each(['pointerdown', 'mousedown'])('%s 被 preventDefault —— 否则一点按键，输入框失焦、键盘就收了', type => {
    render();
    for (const key of [button('Esc'), button('上方向键')]) {
      const ev = new window.MouseEvent(type, { bubbles: true, cancelable: true });
      act(() => { key.dispatchEvent(ev); });
      expect(ev.defaultPrevented).toBe(true);
    }
  });
});

describe('发送键（输入框右端）', () => {
  const send = (props) => act(() => root.render(<MobileSendKeys hasText={false} harness="claude" disabled={false}
    onSend={(...args) => calls.push(['line', ...args])} onSendNow={(...args) => calls.push(['now', ...args])} {...props} />));
  const icon = () => host.querySelector('.mobile-send svg').dataset.icon;

  test('框里没字画回车、有字画发送，名字不变，点了都走整行发送', () => {
    const name = '发送输入框里的内容，留空时只发回车';
    send({ hasText: false });
    expect([icon(), button(name).classList.contains('has-text')]).toEqual(['corner-down-left', false]);
    click(name);
    send({ hasText: true });
    expect([icon(), button(name).classList.contains('has-text')]).toEqual(['arrow-up', true]);
    click(name);
    expect(calls.map(([what]) => what)).toEqual(['line', 'line']);
  });

  test('断线时点不动', () => {
    send({ hasText: true, harness: 'agy', disabled: true });
    for (const key of host.querySelectorAll('button')) act(() => key.click());
    expect(calls).toEqual([]);
  });

  test('Alt M 只在 AGY 会话里有', () => {
    send({});
    expect(host.textContent).toBe('');
    send({ harness: 'agy' });
    click('Alt M');
    expect(calls.map(([what]) => what)).toEqual(['now']);
  });
});

describe('按住方向键连发', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const UP = '上方向键';
  const pointer = (type, init = {}, label = UP) => act(() => { button(label).dispatchEvent(new window.PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, ...init })); });
  /** 手指松开以后浏览器跟着给的那个 click */
  const fingerClick = (label = UP) => act(() => { button(label).dispatchEvent(new window.MouseEvent('click', { bubbles: true, detail: 1 })); });
  const wait = (ms) => act(() => { vi.advanceTimersByTime(ms); });
  const sent = () => calls.length;

  test('点一下正好发一个', () => {
    render();
    pointer('pointerdown');
    wait(REPEAT_DELAY_MS - 1);
    expect(sent()).toBe(0);
    pointer('pointerup');
    fingerClick();
    wait(5000);
    expect(calls).toEqual([['text', '\x1b[A']]);
  });

  test('按住 400 毫秒开始，每 60 毫秒一个，松手就停，松手带来的 click 不再多发', () => {
    expect([REPEAT_DELAY_MS, REPEAT_EVERY_MS]).toEqual([400, 60]);
    render();
    pointer('pointerdown');
    wait(400);
    expect(sent()).toBe(1);
    wait(60 * 5);
    expect(sent()).toBe(6);
    pointer('pointerup');
    fingerClick();
    wait(5000);
    expect(calls).toEqual(Array(6).fill(['text', '\x1b[A']));
    // 下一次点照常发；长按之后浏览器不一定给 click，读屏的点击（detail 为 0）也不能被吞掉
    pointer('pointerdown'); pointer('pointerup'); fingerClick();
    expect(sent()).toBe(7);
    pointer('pointerdown'); wait(400); pointer('pointerup');
    act(() => button(UP).click());
    expect(sent()).toBe(9);
  });

  test('手指在键里挪远了，浏览器不给 click，松手照样发一个', () => {
    render();
    pointer('pointerdown');
    pointer('pointerup');
    expect(sent()).toBe(1);
    // 手指滑出去、系统取消，都不算点
    pointer('pointerdown'); pointer('pointermove', { clientX: 200, clientY: 5 }); pointer('pointerup');
    pointer('pointerdown'); pointer('pointercancel'); pointer('pointerup');
    expect(sent()).toBe(1);
  });

  test('鼠标右键不发', () => {
    render();
    pointer('pointerdown', { button: 2 });
    wait(5000);
    pointer('pointerup', { button: 2 });
    expect(sent()).toBe(0);
  });

  test('断线时按下的不算：不亮，连上以后也不自己发起来；焦点仍留在输入框', () => {
    render({ disabled: true });
    const down = new window.PointerEvent('pointerdown', { bubbles: true, cancelable: true, pointerId: 7 });
    act(() => { button(UP).dispatchEvent(down); });
    expect([down.defaultPrevented, button(UP).hasAttribute('data-pressed')]).toEqual([true, false]);
    render();
    wait(5000);
    pointer('pointerup');
    expect(sent()).toBe(0);
  });

  const stops = {
    '系统取消': () => pointer('pointercancel'),
    '鼠标离开按钮': () => pointer('pointerout', { relatedTarget: document.body }),
    '手指滑出按钮': () => pointer('pointermove', { clientX: 200, clientY: 5 }),
    '断线': () => render({ disabled: true }),
    '切走会话': () => render({ visible: false }),
    '页面切到后台': () => act(() => { document.dispatchEvent(new Event('visibilitychange')); }),
    '卸载': () => act(() => root.render(null)),
  };
  for (const [name, stop] of Object.entries(stops)) test(`${name}就停`, () => {
    render();
    pointer('pointerdown');
    wait(400 + 60);
    expect(sent()).toBe(2);
    stop();
    wait(5000);
    expect(sent()).toBe(2);
  });

  test('别的手指动了不影响按着的这一个', () => {
    render();
    pointer('pointerdown');
    pointer('pointermove', { pointerId: 8, clientX: 200, clientY: 200 });
    wait(400);
    expect(sent()).toBe(1);
  });

  test('只有方向键连发', () => {
    render();
    for (const key of ['Esc', '^C', 'Tab', '换行', '粘贴']) {
      pointer('pointerdown', {}, key);
      wait(2000);
      pointer('pointerup', {}, key);
    }
    expect(sent()).toBe(0);
  });

  test('按着的键看得出来，长按不出系统菜单', () => {
    render();
    for (const key of [UP, 'Esc']) {
      pointer('pointerdown', {}, key);
      wait(1000);
      expect(button(key).hasAttribute('data-pressed')).toBe(true);
      const menu = new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true });
      button(key).dispatchEvent(menu);
      expect(menu.defaultPrevented).toBe(true);
      pointer('pointerup', {}, key);
      expect(button(key).hasAttribute('data-pressed')).toBe(false);
    }
  });
});

test('「回到最新」不往 PTY 发字节；终端往上滚过时才亮', () => {
  render();
  click('回到最新输出');
  expect(calls).toEqual([['bottom']]);
  expect(button('回到最新输出').classList.contains('on')).toBe(false);
  render({ scrolledUp: true });
  expect(button('回到最新输出').classList.contains('on')).toBe(true);
});

// 手机版工具条一度比桌面版少了三个键（/clear、/compact、粘贴）。
// 手机上没有别的入口 —— 少一个键就是少一件能做的事，所以这里把「两边键位对齐」钉死。
describe('与桌面版对齐的那几个键', () => {
  test('/clear 与 /compact 都在，点了走共用的斜杠命令通路', () => {
    render();
    click('/clear');
    click('/compact');
    expect(calls).toEqual([['slash', '/clear'], ['slash', '/compact']]);
  });

  test('斜杠命令不是直接往 PTY 敲字节 —— 它得先发 Ctrl+C 打断', () => {
    render();
    click('/clear');
    // 走 onSlashCommand 而不是 onSendText：打断的时序由 slash-commands.js 统一负责
    expect(calls.some(c => c[0] === 'text')).toBe(false);
  });

  test('「粘贴」在，且调的是粘贴回调', () => {
    render();
    click('粘贴');
    expect(calls).toEqual([['paste']]);
  });

  test('换行键只在输入框里换行，不往终端发任何字节', () => {
    render();
    click('换行');
    expect(calls).toEqual([['newline']]);
  });

  test('按键条和「更多」覆盖桌面版快捷键栏的全部按键（⏎ 在输入框里）', () => {
    render();
    const labels = Array.from(host.querySelectorAll('button')).map(b => b.textContent || b.title);
    for (const expected of ['上方向键', '下方向键', '左方向键', '右方向键', '回到最新输出', '换行', '继续', '^C', 'Tab', 'Esc', '/clear', '/compact', '复制', '复制命令', '粘贴']) {
      expect(labels).toContain(expected);
    }
  });
});

describe('「更多」开着时按 Esc', () => {
  test.each([['手机版', true], ['桌面版', false]])('%s：只收起它，不给还拿着键盘的输入框，不然会打断 agent；输入法在用的那一下、收起以后的都照常', (_name, mobile) => {
    act(() => { root.render(<div className="mobile-terminal-dock"><textarea data-terminal-composer /><TerminalMoreKeys mobile={mobile}>{() => null}</TerminalMoreKeys></div>); });
    const panel = host.querySelector('[popover]'), field = host.querySelector('textarea');
    const turn = (newState) => act(() => { panel.dispatchEvent(Object.assign(new window.Event('toggle'), { newState })); });   // jsdom 没有 popover
    panel.hidePopover = vi.fn();
    const heard = vi.fn(), page = vi.fn();
    field.addEventListener('keydown', heard);
    window.addEventListener('keydown', page);
    const escape = (more) => { const event = new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...more }); field.dispatchEvent(event); return event.defaultPrevented; };
    try {
      turn('open');
      expect([escape(), heard.mock.calls.length, page.mock.calls.length, panel.hidePopover.mock.calls.length]).toEqual([true, 0, 0, 1]);
      expect([escape({ isComposing: true }), heard.mock.calls.length, panel.hidePopover.mock.calls.length]).toEqual([false, 1, 1]);
      turn('closed');
      expect([escape(), heard.mock.calls.length, panel.hidePopover.mock.calls.length]).toEqual([false, 2, 1]);
    } finally { window.removeEventListener('keydown', page); }
  });
});

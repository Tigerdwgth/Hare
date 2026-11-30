// 输入诊断的留痕（src/ime-trace.js）。
//
// 两件事必须锁死：
//  1. 只记形状不记内容 —— 终端里会敲密码，导出的文件里不能出现任何打过的字符、按过的字符键；
//  2. 记到的顺序与细节够定位问题 —— 同一次按键派发的几个事件、谁被取消了、最后给终端发了什么。
// 用的是真 DOM 事件（jsdom 原生就有 KeyboardEvent / InputEvent / CompositionEvent）。

import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import {
  createImeTrace, installImeTrace, textShape, sendShape, buildDiagnosticReport,
} from '../src/ime-trace.js';

let trace;
let uninstall;
let termBox;
let composerBox;
let clock;

function makeTextarea(setup) {
  const el = document.createElement('textarea');
  setup(el);
  document.body.appendChild(el);
  return el;
}

function fire(el, ev, stamp) {
  if (stamp !== undefined) Object.defineProperty(ev, 'timeStamp', { value: stamp });
  el.dispatchEvent(ev);
  return ev;
}

const keydown = (el, init, stamp) => fire(el, new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }), stamp);

beforeEach(() => {
  clock = 0;
  trace = createImeTrace({ now: () => clock });
  uninstall = installImeTrace(document, trace);
  termBox = makeTextarea((el) => el.classList.add('xterm-helper-textarea'));
  composerBox = makeTextarea((el) => el.setAttribute('aria-label', '终端输入框'));
});

afterEach(() => {
  uninstall();
  termBox.remove();
  composerBox.remove();
});

describe('只记形状，不记内容', () => {
  test('文字只留类别', () => {
    expect(textShape('你好ab12 +')).toBe('"字字aa99_#"');
    expect(textShape('')).toBe('""');
  });

  test('超长的文字只留末尾并报总长度', () => {
    expect(textShape('a'.repeat(30))).toBe(`…${'a'.repeat(24)}(共30)`);
  });

  test('发给终端的内容：控制字符留名字，其余只留类别', () => {
    expect(sendShape('\x7f')).toBe('[DEL]');
    expect(sendShape('你好\r')).toBe('字字[CR]');
    expect(sendShape('\x1b[A')).toBe('[ESC]#a');
    expect(sendShape('\x04')).toBe('[^]');
  });

  test('敲进终端的密码、按过的字符键都不会出现在导出里', () => {
    for (const ch of 'Pw9$') {
      termBox.value += ch;
      keydown(termBox, { key: ch, code: ch === '9' ? 'Digit9' : ch === '$' ? 'Digit4' : `Key${ch.toUpperCase()}`, keyCode: ch.charCodeAt(0) });
      fire(termBox, new window.InputEvent('input', { bubbles: true, inputType: 'insertText', data: ch }));
      trace.recordSend('终端', ch);
    }
    const out = trace.dump();
    expect(out).not.toMatch(/Pw9\$|KeyP|KeyW|Digit|key=P|key=w|data="[Pw$]/);
    expect(out).toContain('code=字符键');
    expect(out).toContain('框="aa9#"');
  });

  test('功能键的名字照留 —— 排查要靠它', () => {
    keydown(composerBox, { key: 'Backspace', code: 'Backspace', keyCode: 8 });
    keydown(composerBox, { key: ' ', code: 'Space', keyCode: 32 });
    const out = trace.dump();
    expect(out).toContain('key=Backspace code=Backspace');
    expect(out).toContain('key=Space code=Space');
  });
});

describe('只认终端的两个输入框', () => {
  test('别的输入框（登录、改密码……）一律不记', () => {
    const other = makeTextarea(() => {});
    const password = document.createElement('input');
    document.body.appendChild(password);
    keydown(other, { key: 'a', code: 'KeyA', keyCode: 65 });
    keydown(password, { key: 'a', code: 'KeyA', keyCode: 65 });
    expect(trace.size).toBe(0);
    other.remove();
    password.remove();
  });

  test('记下事件发生在哪个框', () => {
    keydown(termBox, { key: 'Enter', code: 'Enter', keyCode: 13 });
    keydown(composerBox, { key: 'Enter', code: 'Enter', keyCode: 13 });
    const [first, second] = trace.dump().split('\n');
    expect(first).toContain('终端 keydown');
    expect(second).toContain('输入框 keydown');
  });

  test('卸载后不再记', () => {
    uninstall();
    keydown(termBox, { key: 'Enter', code: 'Enter', keyCode: 13 });
    expect(trace.size).toBe(0);
  });
});

describe('够定位问题', () => {
  // 「删最后一个拼音字母」在 macOS Chrome 上的那个序列：同一次按键两个 keydown，第二个被页面取消
  test('同一次按键派发的几个事件：顺序、键码、时间戳、组合状态、谁被取消了', () => {
    composerBox.value = '你好n';
    composerBox.addEventListener('keydown', (e) => { if (e.keyCode === 8) e.preventDefault(); });
    keydown(composerBox, { key: 'Backspace', code: 'Backspace', keyCode: 229, isComposing: true }, 1000);
    composerBox.value = '你好';
    fire(composerBox, new window.CompositionEvent('compositionend', { bubbles: true, data: '' }));
    fire(composerBox, new window.KeyboardEvent('keyup', { bubbles: true, key: 'Backspace', code: 'Backspace', keyCode: 8 }), 1000);
    keydown(composerBox, { key: 'Backspace', code: 'Backspace', keyCode: 8 }, 1000);
    const lines = trace.dump().split('\n');
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('输入框 keydown 键码=229 key=Backspace code=Backspace 戳=1000.0 组合中 框="字字a"');
    expect(lines[0]).not.toContain('已取消');
    expect(lines[1]).toContain('compositionend data="" 框="字字"');
    expect(lines[2]).toContain('keyup 键码=8');
    expect(lines[3]).toContain('keydown 键码=8 key=Backspace code=Backspace 戳=1000.0 框="字字" →已取消');
  });

  test('发给终端的内容按先后夹在事件之间', () => {
    keydown(termBox, { key: 'Backspace', code: 'Backspace', keyCode: 8 });
    trace.recordSend('终端', '\x7f');
    const lines = trace.dump().split('\n');
    expect(lines[1]).toContain('⇒ 发给终端（经终端） [DEL]');
  });

  test('鼠标上报不记（滚一下滚轮就是几十条，会把按键冲掉）', () => {
    trace.recordSend('终端', '\x1b[<64;10;5M');
    expect(trace.size).toBe(0);
  });

  test('每行开头是距上一条的毫秒数', () => {
    clock = 100;
    keydown(termBox, { key: 'Enter', code: 'Enter', keyCode: 13 });
    clock = 137;
    keydown(termBox, { key: 'Enter', code: 'Enter', keyCode: 13 });
    const lines = trace.dump().split('\n');
    expect(lines[0]).toMatch(/^\s+\+0ms/);
    expect(lines[1]).toMatch(/^\s+\+37ms/);
  });

  test('只留最近的若干条', () => {
    const small = createImeTrace({ max: 3, now: () => 0 });
    for (let i = 0; i < 5; i++) small.recordSend('终端', String(i));
    expect(small.size).toBe(3);
  });
});

describe('诊断报告', () => {
  test('带上环境：屏幕倍率、页面缩放、页面高度 —— 页面被放大、换屏之类的问题看这几项', () => {
    const vv = { width: 1176, height: 688, scale: 1.25 };
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true });
    document.documentElement.style.setProperty('--app-height', '860px');
    keydown(termBox, { key: 'Enter', code: 'Enter', keyCode: 13 });
    const report = buildDiagnosticReport(window, trace);
    expect(report).toContain('页面缩放 1.25');
    expect(report).toContain('页面高度 860px');
    expect(report).toContain(`屏幕倍率 ${window.devicePixelRatio}`);
    expect(report).toContain('最近 1 条输入事件');
    expect(report).toContain('终端 keydown 键码=13');
    Object.defineProperty(window, 'visualViewport', { value: undefined, configurable: true });
    document.documentElement.style.removeProperty('--app-height');
  });
});

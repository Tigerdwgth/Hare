// 「输入法开着时 Shift+= 打不出 +、偶尔删不掉」的回归测试（豆包输入法）。
//
// 输入法接管的按键 keydown 是 keyCode 229，字符随后由输入法写进 xterm 的 textarea：
//  · 直接上屏（insertText）：xterm 只在 keydown 后 setTimeout(0) 比对一次 textarea，写得晚就丢字；
//  · 符号挂成待定文字（composition，豆包「符号自动替换」）：下一键才提交，表现为第一下打不出来。
// 这里用真 xterm（jsdom）按真实事件顺序回放。「失焦时 Chrome 同步结束组合」这一步 jsdom 不会做，
// 测试里在失焦之后补派 compositionend —— 这一顺序已在真 Chrome（CDP Input.imeSetComposition）里实测。

import { test, expect, beforeEach, afterEach } from 'vitest';
import { Terminal } from '@xterm/xterm';
import { attachImeCommitInput, isImeProcessKeydown, isLetterFreeComposition } from '../src/terminal-ime';
import { fireKey } from './setup-jsdom.js';

let term, container, handle, sent;
const textarea = () => container.querySelector('.xterm-helper-textarea');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/** 输入法往 textarea 里写字：先改值，再派发 input（与浏览器顺序一致）。 */
function imeWrite(data, { inputType = 'insertText', isComposing = false } = {}) {
  const ta = textarea();
  if (inputType === 'deleteContentBackward') ta.value = ta.value.slice(0, -1);
  else ta.value += data;
  ta.dispatchEvent(new window.InputEvent('input', { bubbles: true, composed: true, data, inputType, isComposing }));
}

async function imeKey(data, { delayMs }) {
  fireKey(textarea(), 'keydown', { key: 'Process', code: 'Equal', keyCode: 229, shiftKey: true });
  if (delayMs) await sleep(delayMs);
  imeWrite(data);
  fireKey(textarea(), 'keyup', { key: data, code: 'Equal', keyCode: 187, shiftKey: true });
  await sleep(20);   // 让 xterm 的 setTimeout(0) 比对有机会跑（若它还在跑就会多发一份）
}

function setup({ withFix, forceCommitSymbols = true }) {
  term = new Terminal({ cols: 80, rows: 24 });
  term.open(container);
  sent = [];
  term.onData((d) => sent.push(d));
  if (withFix) {
    term.attachCustomKeyEventHandler((e) => !isImeProcessKeydown(e));
    handle = attachImeCommitInput(term, container, { forceCommitSymbols });
  }
}

const compositionEvent = (type, data = '') =>
  textarea().dispatchEvent(new window.CompositionEvent(type, { bubbles: true, data }));

/** 输入法把 text 挂成待定文字：keydown(229) → compositionstart → compositionupdate → input(insertCompositionText)。 */
function imeMark(text, code = 'Equal') {
  fireKey(textarea(), 'keydown', { key: 'Process', code, keyCode: 229, shiftKey: true });
  compositionEvent('compositionstart');
  compositionEvent('compositionupdate', text);
  imeWrite(text, { inputType: 'insertCompositionText', isComposing: true });
}

/** 输入法以 beforeinput(insertText) 直接上屏；返回 beforeinput 是否被取消。 */
function imeBeforeInput(data) {
  const ev = new window.InputEvent('beforeinput', { bubbles: true, cancelable: true, composed: true, data, inputType: 'insertText' });
  textarea().dispatchEvent(ev);
  if (!ev.defaultPrevented) imeWrite(data);
  return ev.defaultPrevented;
}

/** 记录 textarea 上真实发生的失焦/聚焦（document 捕获阶段，早于一切拦截）。 */
function recordFocusChanges() {
  const seen = [];
  const rec = (e) => { if (e.target === textarea()) seen.push(e.type); };
  document.addEventListener('blur', rec, true);
  document.addEventListener('focus', rec, true);
  return { seen, stop: () => { document.removeEventListener('blur', rec, true); document.removeEventListener('focus', rec, true); } };
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  handle = null;
  term = null;
});

afterEach(() => {
  // jsdom does not end IME composition when the terminal loses focus. End it
  // before disposal so queued composition-view updates no longer use the renderer.
  if (container.querySelector('.composition-view.active')) compositionEvent('compositionend');
  handle?.dispose();
  term?.dispose();
  container.remove();
});

test('根因：不接修复时，输入法写得比 xterm 的定时比对晚，字就丢了', async () => {
  setup({ withFix: false });
  await imeKey('+', { delayMs: 10 });
  expect(sent).toEqual([]);
});

test('输入法写得晚（豆包）：+ 照样发出，且只发一次', async () => {
  setup({ withFix: true });
  await imeKey('+', { delayMs: 10 });
  expect(sent).toEqual(['+']);
});

test('输入法写得快（微软拼音）：同样只发一次，不会和 xterm 的比对重复', async () => {
  setup({ withFix: true });
  await imeKey('！', { delayMs: 0 });
  expect(sent).toEqual(['！']);
});

test('连续几个符号各发一次，顺序不乱', async () => {
  setup({ withFix: true });
  await imeKey('+', { delayMs: 10 });
  await imeKey('！', { delayMs: 0 });
  await imeKey('（', { delayMs: 10 });
  expect(sent).toEqual(['+', '！', '（']);
});

test('输入法处理的退格（未在组合中）→ 发 DEL', async () => {
  setup({ withFix: true });
  fireKey(textarea(), 'keydown', { key: 'Process', code: 'Backspace', keyCode: 229 });
  imeWrite(null, { inputType: 'deleteContentBackward' });
  expect(sent).toEqual(['\x7f']);
});

test('打拼音选字的组合输入不归这里管（交给 xterm 的 composition 处理）', async () => {
  setup({ withFix: true });
  fireKey(textarea(), 'keydown', { key: 'Process', code: 'KeyN', keyCode: 229 });
  textarea().dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true, data: '' }));
  imeWrite('n', { inputType: 'insertCompositionText', isComposing: true });
  expect(sent).toEqual([]);
});

test('普通按键（不经输入法）照旧由 xterm 处理', async () => {
  setup({ withFix: true });
  fireKey(textarea(), 'keydown', { key: '+', code: 'Equal', keyCode: 187, shiftKey: true });
  await sleep(20);
  expect(sent).toEqual(['+']);
});

// 浏览器的真实顺序（真 Chrome 实测）：keydown → keypress → beforeinput(insertText)。
// xterm 把大写 A–Z 留到 keypress 才发，且不取消默认动作，所以 beforeinput 照样来。
function typeViaKeypress(char, code, keyCode, modifiers = {}) {
  fireKey(textarea(), 'keydown', { key: char, code, keyCode, ...modifiers });
  fireKey(textarea(), 'keypress', { key: char, code, keyCode: char.charCodeAt(0), charCode: char.charCodeAt(0), ...modifiers });
  return imeBeforeInput(char);
}

test('大写字母（xterm 在 keypress 里发）只发一次，随后的 insertText 被拦下', async () => {
  setup({ withFix: true });
  const cancelled = typeViaKeypress('A', 'KeyA', 65, { shiftKey: true });
  await sleep(20);
  expect(sent).toEqual(['A']);
  expect(cancelled).toBe(true);
  expect(textarea().value).toBe('');
});

test('连续大写字母与其它键混打，每个键各发一次、顺序不乱', async () => {
  setup({ withFix: true });
  typeViaKeypress('H', 'KeyH', 72, { shiftKey: true });
  fireKey(textarea(), 'keydown', { key: 'i', code: 'KeyI', keyCode: 73 });
  typeViaKeypress('Z', 'KeyZ', 90, { shiftKey: true });
  typeViaKeypress('Z', 'KeyZ', 90, { shiftKey: true });
  await imeKey('+', { delayMs: 0 });
  expect(sent).toEqual(['H', 'i', 'Z', 'Z', '+']);
});

test('isLetterFreeComposition：只有符号/数字才算；拼音、汉字、假名都有字母', () => {
  expect(['+', '->', '！', '12', '（）'].every(isLetterFreeComposition)).toBe(true);
  expect(['', 'n', 'ni1', '你', 'に', null].some(isLetterFreeComposition)).toBe(false);
});

test('符号被挂成待定文字（豆包第一下打不出 +）：立刻失焦再聚焦让输入法提交，+ 当场发出', async () => {
  setup({ withFix: true });
  term.focus();
  term.write('\x1b[?1004h');          // 开焦点上报：强制提交的失焦/聚焦不能漏给程序
  await sleep(20);
  sent.length = 0;
  const focus = recordFocusChanges();
  imeMark('+');
  await Promise.resolve();             // 强制提交在微任务里
  focus.stop();
  expect(focus.seen).toEqual(['blur', 'focus']);
  expect(document.activeElement).toBe(textarea());
  compositionEvent('compositionend', '+');   // Chrome 在失焦时同步派发
  await sleep(20);
  expect(sent).toEqual(['+']);         // xterm 的失焦处理没跑：它会先清空 textarea，这里就什么都发不出来
  expect(textarea().value).toBe('');   // 发完即清（terminal-ime.js ⑤）
});

test('拼音组合里有字母：不强制提交', async () => {
  setup({ withFix: true });
  term.focus();
  const focus = recordFocusChanges();
  imeMark('ni', 'KeyI');
  await Promise.resolve();
  focus.stop();
  expect(focus.seen).toEqual([]);
  expect(sent).toEqual([]);
});

test('手机/平板（forceCommitSymbols:false）不做失焦，免得收起软键盘', async () => {
  setup({ withFix: true, forceCommitSymbols: false });
  term.focus();
  const focus = recordFocusChanges();
  imeMark('+');
  await Promise.resolve();
  focus.stop();
  expect(focus.seen).toEqual([]);
});

test('强制提交后、下一键之前输入法又交一遍同一符号：不重复发', async () => {
  setup({ withFix: true });
  term.focus();
  imeMark('+');
  await Promise.resolve();
  compositionEvent('compositionend', '+');
  expect(imeBeforeInput('+')).toBe(true);
  await sleep(20);
  expect(sent).toEqual(['+']);
  // 下一次按键之后同样的符号是新输入，照发
  fireKey(textarea(), 'keydown', { key: 'Process', code: 'Equal', keyCode: 229, shiftKey: true });
  imeBeforeInput('+');
  await sleep(20);
  expect(sent).toEqual(['+', '+']);
});

test('直接上屏在 beforeinput 上处理并取消：字不进 textarea，不会被 xterm 的组合读取再读一遍', async () => {
  setup({ withFix: true });
  fireKey(textarea(), 'keydown', { key: 'Process', code: 'Comma', keyCode: 229 });
  expect(imeBeforeInput('，')).toBe(true);
  expect(textarea().value).toBe('');
  await sleep(20);
  expect(sent).toEqual(['，']);
});

test('拼音提交后紧跟直接上屏的标点：先「你」后「，」，不乱序', async () => {
  setup({ withFix: true });
  term.focus();
  imeMark('ni', 'KeyI');
  fireKey(textarea(), 'keydown', { key: 'Process', code: 'Space', keyCode: 229, isComposing: true });
  textarea().value = '你';
  compositionEvent('compositionend', '你');
  fireKey(textarea(), 'keydown', { key: 'Process', code: 'Comma', keyCode: 229 });
  imeBeforeInput('，');
  await sleep(20);
  expect(sent.join('')).toBe('你，');
});

test('输入法接管的 Backspace、textarea 为空（浏览器不派发删除事件）：keydown 时就发 DEL', async () => {
  setup({ withFix: true });
  fireKey(textarea(), 'keydown', { key: 'Process', code: 'Backspace', keyCode: 229 });
  await sleep(20);
  expect(sent).toEqual(['\x7f']);
});

test('组合中的 Backspace（删拼音字母）不发 DEL', async () => {
  setup({ withFix: true });
  imeMark('ni', 'KeyI');
  fireKey(textarea(), 'keydown', { key: 'Process', code: 'Backspace', keyCode: 229, isComposing: true });
  await sleep(20);
  expect(sent).toEqual([]);
});

test.each([
  [8, true],
  [8, false],
  [229, true],
])('退格只删待选拼音、不删已输入文字（keyCode=%i, isComposing=%s）', async (keyCode, isComposing) => {
  setup({ withFix: true });
  imeBeforeInput('已有');
  imeMark('n', 'KeyN');
  await sleep(20);
  const ev = fireKey(textarea(), 'keydown', {
    key: keyCode === 229 ? 'Process' : 'Backspace', code: 'Backspace', keyCode, isComposing,
  });
  expect(sent.join('')).toBe('已有');
  expect(ev.defaultPrevented).toBe(false); // 浏览器仍须让输入法删除待选文字
  compositionEvent('compositionupdate', '');
  imeWrite(null, { inputType: 'deleteContentBackward' });
  compositionEvent('compositionend');
  await sleep(20);
  expect(sent.join('')).toBe('已有');

  // 下一次退格已经不在组合中，只删除一个已输入的字。
  fireKey(textarea(), 'keydown', { key: 'Backspace', code: 'Backspace', keyCode: 8 });
  expect(sent.join('')).toBe('已有\x7f');
});

test('删空拼音后才到达的删除通知仍属于输入法，不删除已输入文字', async () => {
  setup({ withFix: true });
  imeBeforeInput('已有');
  imeMark('n', 'KeyN');
  fireKey(textarea(), 'keydown', { key: 'Process', code: 'Backspace', keyCode: 229, isComposing: true });
  textarea().value = '';
  compositionEvent('compositionend');
  textarea().dispatchEvent(new window.InputEvent('input', {
    bubbles: true, inputType: 'deleteContentBackward', data: null, isComposing: false,
  }));
  await sleep(20);
  expect(sent.join('')).toBe('已有');

  fireKey(textarea(), 'keydown', { key: 'Process', code: 'Backspace', keyCode: 229 });
  expect(sent.join('')).toBe('已有\x7f');
});

// ── 一次 Backspace 按键派发多个事件（删最后一个拼音字母时把已输入的字多删一个）──

/** 带指定 timeStamp 的按键事件：同一个系统按键事件派生出的 DOM 事件 timeStamp 相同。 */
function keyAt(type, stamp, init) {
  const ev = new window.KeyboardEvent(type, { bubbles: true, cancelable: true, code: 'Backspace', ...init });
  Object.defineProperty(ev, 'timeStamp', { value: stamp });
  textarea().dispatchEvent(ev);
  return ev;
}

test('删最后一个拼音字母：组合被删空后补发的真实退格（同一次按键）不删已输入文字', async () => {
  setup({ withFix: true });
  imeBeforeInput('已有');
  imeMark('n', 'KeyN');
  await sleep(20);
  // macOS Chromium：229 的 keydown → 组合取消 → 假 keyup → 真实键码的 keydown，timeStamp 都相同
  keyAt('keydown', 1000, { key: 'Process', keyCode: 229, isComposing: true });
  textarea().value = '';
  compositionEvent('compositionupdate', '');
  compositionEvent('compositionend', '');
  keyAt('keyup', 1000, { key: 'Backspace', keyCode: 8 });
  const real = keyAt('keydown', 1000, { key: 'Backspace', keyCode: 8 });
  await sleep(20);
  expect(sent.join('')).toBe('已有');
  expect(real.defaultPrevented).toBe(true);   // 附带的 deleteBackward 不再去删 textarea
  keyAt('keyup', 1080, { key: 'Backspace', keyCode: 8 });

  // 再按一次才是普通退格，只删一个字
  keyAt('keydown', 1500, { key: 'Backspace', keyCode: 8 });
  expect(sent.join('')).toBe('已有\x7f');
});

test('输入法把剩下的字母上屏后再交回退格：发出字母并退格一次，净效果不变', async () => {
  setup({ withFix: true });
  imeBeforeInput('已有');
  imeMark('n', 'KeyN');
  await sleep(20);
  keyAt('keydown', 2000, { key: 'Process', keyCode: 229, isComposing: true });
  compositionEvent('compositionend', 'n');
  keyAt('keyup', 2000, { key: 'Backspace', keyCode: 8 });
  keyAt('keydown', 2000, { key: 'Backspace', keyCode: 8 });
  await sleep(20);
  expect(sent.join('')).toBe('已有n\x7f');
});

test('一次退格的删除通知来几次都不转发，直到下一次按键', async () => {
  setup({ withFix: true });
  imeBeforeInput('已有');
  imeMark('n', 'KeyN');
  keyAt('keydown', 3000, { key: 'Process', keyCode: 229, isComposing: true });
  imeWrite(null, { inputType: 'deleteContentBackward', isComposing: true });
  compositionEvent('compositionend', '');
  imeWrite(null, { inputType: 'deleteContentBackward' });
  imeWrite(null, { inputType: 'deleteContentBackward' });
  await sleep(20);
  expect(sent.join('')).toBe('已有');
});

test('真正松开之后的退格是新的按键，即使 timeStamp 碰巧相同也照常删除', async () => {
  setup({ withFix: true });
  imeBeforeInput('已有');
  imeMark('n', 'KeyN');
  keyAt('keydown', 4000, { key: 'Process', keyCode: 229, isComposing: true });
  compositionEvent('compositionend', '');
  keyAt('keyup', 4050, { key: 'Backspace', keyCode: 8 });
  keyAt('keydown', 4000, { key: 'Backspace', keyCode: 8 });
  await sleep(20);
  expect(sent.join('')).toBe('已有\x7f');
});

// ── 出口把关（terminal-ime.js ④）：不管输入法走哪条事件序列，退格删空待选文字后紧跟的 DEL 都不发 ──
// 用户实机（豆包）在上面那组按序列识别的修复上线后仍报多删，所以这里覆盖序列识别管不到的情形，
// 并且全部经过出口（filterOutgoing）—— 与 TerminalPanel 里 term.onData 的接法一致。时钟注入，窗口可控。

let clock = 0;
let strays = 0;
function setupGuarded() {
  term = new Terminal({ cols: 80, rows: 24 });
  term.open(container);
  sent = [];
  strays = 0;
  clock = 10_000;
  term.attachCustomKeyEventHandler((e) => !isImeProcessKeydown(e));
  handle = attachImeCommitInput(term, container, {
    forceCommitSymbols: true,
    onStrayDelete: () => { strays += 1; },
    now: () => clock,
  });
  term.onData((d) => { const out = handle.filterOutgoing(d); if (out) sent.push(out); });
}

/** 打了「已有」，又打了一个拼音字母 n，然后按退格把它删空（输入法吃掉这一下）。 */
async function typeThenEmptyComposition(stamp) {
  imeBeforeInput('已有');
  imeMark('n', 'KeyN');
  await sleep(20);
  keyAt('keydown', stamp, { key: 'Process', keyCode: 229, isComposing: true });
  textarea().value = '';
  compositionEvent('compositionupdate', '');
  compositionEvent('compositionend', '');
}

test('根因：补发的真实退格 timeStamp 与 229 那下不同时，按序列识别认不出，不加出口把关就多删一个字', async () => {
  setup({ withFix: true });
  await typeThenEmptyComposition(5000);
  keyAt('keyup', 5000, { key: 'Backspace', keyCode: 8 });
  keyAt('keydown', 5003, { key: 'Backspace', keyCode: 8 });   // 时间戳不同的补发
  await sleep(20);
  expect(sent.join('')).toBe('已有\x7f');
});

test('出口把关：同样的序列，删空后紧跟的 DEL 被拦下，已输入的字不动', async () => {
  setupGuarded();
  await typeThenEmptyComposition(5000);
  keyAt('keyup', 5000, { key: 'Backspace', keyCode: 8 });
  clock += 3;
  keyAt('keydown', 5003, { key: 'Backspace', keyCode: 8 });
  await sleep(20);
  expect(sent.join('')).toBe('已有');
  expect(strays).toBe(1);
});

test('出口把关：组合结束后才到、且没有按键的删除（直接一个 DEL）同样拦下', async () => {
  setupGuarded();
  await typeThenEmptyComposition(6000);
  clock += 40;
  term.input('\x7f');   // 不论从哪条路产生，只要经过出口
  expect(sent.join('')).toBe('已有');
  expect(strays).toBe(1);
});

test('出口把关：窗口过后再按退格，是新的按键，照常删一个字', async () => {
  setupGuarded();
  await typeThenEmptyComposition(7000);
  keyAt('keyup', 7080, { key: 'Backspace', keyCode: 8 });
  clock += 150;
  keyAt('keydown', 7300, { key: 'Backspace', keyCode: 8 });
  expect(sent.join('')).toBe('已有\x7f');
  expect(strays).toBe(0);
});

test('出口把关：删空后紧接着打了别的键，窗口立即关闭，之后的退格照常', async () => {
  setupGuarded();
  await typeThenEmptyComposition(8000);
  clock += 30;
  fireKey(textarea(), 'keydown', { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 });
  clock += 30;
  keyAt('keydown', 8070, { key: 'Backspace', keyCode: 8 });
  expect(sent.join('')).toBe('已有\x1b[D\x7f');
});

test('出口把关：只是删掉一个拼音字母（组合还在）不开窗，删空才开', async () => {
  setupGuarded();
  imeBeforeInput('已有');
  imeMark('ni', 'KeyI');
  keyAt('keydown', 9000, { key: 'Process', keyCode: 229, isComposing: true });
  textarea().value = 'n';   // 输入法删掉了 i
  compositionEvent('compositionupdate', 'n');
  compositionEvent('compositionend', 'n');   // 输入法把剩下的 n 上屏
  await sleep(20);
  clock += 20;
  keyAt('keydown', 9100, { key: 'Backspace', keyCode: 8 });
  expect(sent.join('')).toBe('已有n\x7f');
});

test('出口把关：不在组合中的 229 退格，自己发的那个 DEL 放行，同一下多出来的第二个拦下', async () => {
  setupGuarded();
  imeBeforeInput('已有');
  keyAt('keydown', 9500, { key: 'Process', keyCode: 229 });
  clock += 2;
  keyAt('keydown', 9502, { key: 'Backspace', keyCode: 8 });   // 同一次按键又来一个真实键码
  await sleep(20);
  expect(sent.join('')).toBe('已有\x7f');
  expect(strays).toBe(1);
});

test('出口把关：删空后按住退格连发（repeat），连发出来的每一下都照常删', async () => {
  setupGuarded();
  await typeThenEmptyComposition(9600);
  clock += 5;
  keyAt('keydown', 9605, { key: 'Backspace', keyCode: 8, repeat: true });
  clock += 5;
  keyAt('keydown', 9610, { key: 'Backspace', keyCode: 8, repeat: true });
  expect(sent.join('')).toBe('已有\x7f\x7f');
  expect(strays).toBe(0);
});

test('出口把关：没有输入法参与的普通退格从不拦', async () => {
  setupGuarded();
  imeBeforeInput('已有');
  keyAt('keydown', 9800, { key: 'Backspace', keyCode: 8 });
  clock += 1;
  keyAt('keydown', 9801, { key: 'Backspace', keyCode: 8, repeat: true });
  expect(sent.join('')).toBe('已有\x7f\x7f');
});

test('出口把关：删空拼音后松开、紧接着又按一次退格，是用户在删字，照常发', async () => {
  // 38 份实机诊断里的共同序列：compositionend 后 27ms 松键，再过 63ms 又按下，都在窗口之内
  setupGuarded();
  await typeThenEmptyComposition(5000);
  clock += 27;
  keyAt('keyup', 5045, { key: 'Backspace', keyCode: 8 });
  clock += 63;
  keyAt('keydown', 5108, { key: 'Backspace', keyCode: 8 });
  await sleep(20);
  expect(sent.join('')).toBe('已有\x7f');
  expect(strays).toBe(0);
});

test('框里有残留（右键放进来的选中文字、粘贴的内容）：打的字完整发出，残留不混进来', async () => {
  setup({ withFix: true });
  textarea().value = '终端里选中的一段旧文字';
  imeMark('nihao', 'KeyN');
  expect(textarea().value).toBe('nihao');
  textarea().value = '你好';
  compositionEvent('compositionend', '你好');
  await sleep(20);
  expect(sent.join('')).toBe('你好');
  expect(textarea().value).toBe('');
});

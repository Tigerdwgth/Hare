// 终端输入框（composer）的行为回归。桌面版 TerminalPanel 与手机版 MobileTerminal
// 共用这一个组件，所以这里挂的是**真组件 + 真 React 渲染 + 真 DOM 事件**：
// jsdom 原生就有 CompositionEvent / KeyboardEvent，不需要任何替身。
//
// 重点锁死 2026-08-17 那条教训：Android 中文输入法按「发送」时 keydown Enter 先于
// compositionend 到达，处理顺序错了就表现为「点一下发不出去，要按两次」。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createRef } from 'react';
import TerminalComposer from '../src/TerminalComposer.jsx';
import { SkillMenuList } from '../src/ComposerSkillMenu';
import { draftOf } from '../src/composer-draft';
import { createDraftStore } from '../src/composer-drafts';
import { NO_ATTACHMENTS } from './support/composer';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host;
let root;
let sent;

const newDraft = () => { sessionStorage.clear(); return draftOf(createDraftStore(), 'workbox', 'notes'); };

function render(props = {}) {
  const ref = createRef();
  act(() => {
    root.render(
      <TerminalComposer
        ref={ref}
        draft={newDraft()}
        onSendText={(t) => sent.push(t)}
        onBeforeSendLine={() => {}}
        isBracketedPaste={() => true}
        {...NO_ATTACHMENTS}
        {...props}
      />,
    );
  });
  return { input: host.querySelector('textarea'), ref };
}

function key(input, k, extra = {}) {
  const ev = new window.KeyboardEvent('keydown', {
    key: k, bubbles: true, cancelable: true, ...extra,
  });
  act(() => { input.dispatchEvent(ev); });
  return ev;
}

function composition(input, type, data) {
  act(() => {
    input.dispatchEvent(new window.CompositionEvent(type, { bubbles: true, data }));
  });
}

describe('a line for Codex', () => {
  test('is a paste followed by Enter, however short; other programs get it as typed', () => {
    const to = harness => ({ harness, machineId: 'workbox', sessionId: 'notes', supportsSkills: false });
    for (const [harness, line] of [['codex', '\x1b[200~看一下测试\x1b[201~'], ['claude', '看一下测试']]) {
      sent = [];
      const { input } = render({ skillContext: to(harness) });
      input.value = '看一下测试';
      key(input, 'Enter');
      expect(sent).toEqual([line, '\r']);
    }
  });
});

describe('composer skill menu', () => {
  const agent = { harness: 'claude', machineId: 'workbox', sessionId: 'notes', supportsSkills: false };
  function type(input, value, caret = value.length) {
    act(() => {
      input.focus();
      input.value = value;
      input.setSelectionRange(caret, caret);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  }

  test('opens at a word boundary, filters bilingual names and inserts only the token at the caret', () => {
    const { input } = render({ skillContext: agent });
    type(input, 'work/path');
    expect(host.querySelector('[role=listbox]')).toBeNull();
    type(input, 'before /whoami after', 14);
    expect(host.querySelectorAll('[role=option]')).toHaveLength(1);
    key(input, 'Tab');
    expect(input.value).toContain('hare_whoami');
    expect(input.value).toContain('hare msg whoami');
    expect(input.value.startsWith('before ')).toBe(true);
    expect(input.value.endsWith(' after')).toBe(true);
    expect(sent).toEqual([]);
    key(input, 'Enter');
    expect(sent.at(-1)).toBe('\r');
    expect(sent).not.toContain('\x03');
    type(input, '/会话');
    expect(host.querySelectorAll('[role=option]').length).toBeGreaterThan(0);
  });

  test('arrow keys move the selection, Escape closes the list without interrupting', () => {
    const { input } = render({ skillContext: agent });
    type(input, '/');
    const selected = () => host.querySelector('[aria-selected=true]');
    const first = selected();
    expect(first).not.toBeNull();
    key(input, 'ArrowDown');
    expect(selected()).not.toBe(first);
    key(input, 'ArrowUp');
    expect(selected()).toBe(first);
    key(input, 'Escape');
    expect(host.querySelector('[role=listbox]')).toBeNull();
    expect(input.value).toBe('/');
    expect(sent).toEqual([]);
  });

  test('shell disables Hare actions and hides agent commands; older daemons explain missing commands', () => {
    const { input } = render({ skillContext: { ...agent, harness: 'shell' } });
    type(input, '/');
    expect(host.querySelectorAll('[role=option][aria-disabled=true]').length).toBeGreaterThan(0);
    expect(host.textContent).toMatch(/命令行|shell/i);
    expect(host.querySelector('[data-skill-group=agent]')).toBeNull();
    render({ skillContext: agent });
    expect(host.querySelector('[data-skill-group=agent]').textContent).toMatch(/请更新|too old/i);
    expect(host.querySelector('[role=option][aria-disabled=true]')).toBeNull();
  });

  function listResponse(trigger, query, reply) {
    const ref = createRef();
    act(() => root.render(<SkillMenuList context={{ ...agent, supportsSkills: true }}
      token={{ trigger, query, start: 0, end: query.length + 1 }} ref={ref} id="choices" reply={reply}
      onInsert={(text) => sent.push(text)} onClose={() => {}} />));
    return ref;
  }

  test('clicking a filtered @ session inserts the full, shell-quoted address; Tab selects a machine', () => {
    const targets = { sessions: [{ machineId: 'laptop-a', sessionId: "kai's notes" }], machines: ['workbox', 'laptop-a'] };
    listResponse('@', 'notes', targets);
    const session = host.querySelector('[role=option]');
    expect(session.textContent).toBe("laptop-a/kai's notes");
    act(() => session.click());
    expect(sent[0]).toBe("'laptop-a/kai'\\''s notes'");
    const ref = listResponse('#', 'work', targets);
    act(() => ref.current.handleKey('Tab'));
    expect(sent[1]).toBe('workbox');
  });

  test('the target picker consumes Tab while its relay response is pending; Enter is left to send', () => {
    const ref = listResponse('@', '', null);
    expect(ref.current.handleKey('Enter')).toBe(false);
    expect(ref.current.handleKey('Tab')).toBe(true);
    expect(sent).toEqual([]);
  });

  test('Enter sends a typed slash command as is, even when the menu has a match; only Tab picks', () => {
    const { input } = render({ skillContext: agent });
    type(input, '/whoami');
    expect(host.querySelector('[aria-selected=true]')).not.toBeNull();
    key(input, 'Enter');
    expect(sent).toEqual(['/whoami', '\r']);
    expect(input.value).toBe('');
  });

  test('with the menu open, Enter during IME composition sends the committed line like it does without a menu', () => {
    const { input } = render({ skillContext: agent });
    type(input, '/');
    expect(host.querySelector('[role=listbox]')).not.toBeNull();
    composition(input, 'compositionstart');
    input.value = '/会话';
    key(input, 'Enter', { isComposing: true });
    composition(input, 'compositionend', '会话');
    key(input, 'Enter');                   // 输入法补发的那一下回车不能再发一行
    expect(sent).toEqual(['/会话', '\r']);
  });

  test('picking a row while the IME is composing ends the composition: the next Enter sends', () => {
    const { input } = render({ skillContext: agent });
    composition(input, 'compositionstart');
    type(input, '/whoami');
    act(() => host.querySelector('[role=option]').click());
    expect(input.value).toContain('hare_whoami');
    key(input, 'Enter');
    expect([sent.at(-1), input.value]).toEqual(['\r', '']);
  });

  test('agent rows preserve namespaced slash commands and distinguish a native skill with the same name', () => {
    const skills = [
      { name: 'review', description: 'Review changes' },
      { name: 'review', description: 'Inspect a patch', invocation: 'codex-skill' },
      { name: 'tools:check', description: 'Check a project' },
    ];
    listResponse('/', 'review', { skills });
    const rows = host.querySelectorAll('[data-skill-group=agent] [role=option]');
    act(() => rows[0].click());
    act(() => rows[1].click());
    const ref = listResponse('/', 'tools:check', { skills });
    expect(ref.current.handleKey('Enter')).toBe(false);
    act(() => ref.current.handleKey('Tab'));
    expect(sent).toEqual(['/review ', '$review ', '/tools:check ']);
  });
});

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  sent = [];
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('文字不能丢', () => {
  const SCROLL = '<回到最新输出>';
  const withScroll = () => ({ onBeforeSendLine: () => sent.push(SCROLL) });

  test('发送整行前先滚动到最新输出', () => {
    const { input } = render(withScroll());
    input.value = '你好';
    key(input, 'Enter');
    expect(sent).toEqual([SCROLL, '你好', '\r']);
  });

  test('输入法组合中按回车，提交时先滚动到最新输出', () => {
    const { input } = render(withScroll());
    composition(input, 'compositionstart');
    input.value = '继续';
    key(input, 'Enter', { isComposing: true });
    composition(input, 'compositionend', '继续');
    expect(sent).toEqual([SCROLL, '继续', '\r']);
  });

  test('空输入框只发回车，保留当前位置', () => {
    const { input } = render(withScroll());
    key(input, 'Enter');
    expect(sent).toEqual(['\r']);
  });

  test('连接断开时文字留在框里，也不发回车', () => {
    const { input } = render({
      onSendText: (t) => { sent.push(t); return false; },
    });
    input.value = '别丢';
    key(input, 'Enter');
    expect(sent).toEqual(['别丢']);
    expect(input.value).toBe('别丢');
  });
});

describe('整行发送', () => {
  test('打字后回车 = 内容 + 回车一次发出，并清空输入框', () => {
    const { input } = render();
    input.value = 'ls -la';
    key(input, 'Enter');
    expect(sent).toEqual(['ls -la', '\r']);
    expect(input.value).toBe('');
  });

  test('空框回车 = 只发一个回车', () => {
    const { input } = render();
    key(input, 'Enter');
    expect(sent).toEqual(['\r']);
  });

  test('外部按钮可以通过 ref 触发整行发送（工具条上的 ⏎）', () => {
    const { input, ref } = render();
    input.value = 'echo hi';
    act(() => { ref.current.sendLine(); });
    expect(sent).toEqual(['echo hi', '\r']);
    expect(input.value).toBe('');
  });
});

describe('中文输入法（Android 的回车竞态）', () => {
  test('组合中按回车：先扣住，等 compositionend 把文字和回车一起发', () => {
    const { input } = render();
    composition(input, 'compositionstart');
    input.value = '你好世界';
    // 这一下 keydown 早于 compositionend 到达 —— 输入法还没提交文字
    const ev = key(input, 'Enter', { isComposing: true });
    expect(ev.defaultPrevented).toBe(true);
    expect(sent).toEqual([]);              // 此刻什么都不能发，否则文字会掉

    composition(input, 'compositionend', '你好世界');
    expect(sent).toEqual(['你好世界', '\r']);  // 一次发完，用户不必再按第二下
    expect(input.value).toBe('');
  });

  test('Android 在组合提交后补发的那次 Enter 被吞掉，不会整行发两遍', () => {
    const { input } = render();
    composition(input, 'compositionstart');
    input.value = '继续';
    key(input, 'Enter', { isComposing: true });
    composition(input, 'compositionend', '继续');
    expect(sent).toEqual(['继续', '\r']);

    key(input, 'Enter');                   // 补发的重复 keydown
    expect(sent).toEqual(['继续', '\r']);   // 没有多出来的一轮

    // 吞掉只针对紧随其后的那一次，之后回车照常工作
    key(input, 'Enter');
    expect(sent).toEqual(['继续', '\r', '\r']);
  });

  // Mac Chrome / iOS 不会补发那次 Enter。旧实现「吞下一次 Enter」的标记会一直挂着，
  // 把用户下一条消息的真回车吃掉（2026-11-06 复现）。补发只会紧跟着到，过了时间窗照常发。
  test('没有补发 Enter 的平台：下一条消息的回车照常发出', async () => {
    const { input } = render();
    composition(input, 'compositionstart');
    input.value = '你好';
    key(input, 'Enter', { isComposing: true });
    composition(input, 'compositionend', '你好');
    expect(sent).toEqual(['你好', '\r']);

    await act(async () => { await new Promise(r => setTimeout(r, 350)); });
    input.value = 'ls';
    const ev = key(input, 'Enter');
    expect(ev.defaultPrevented).toBe(true);
    expect(sent).toEqual(['你好', '\r', 'ls', '\r']);
    expect(input.value).toBe('');
  });

  test('没按回车的普通中文输入不会自己发出去', () => {
    const { input } = render();
    composition(input, 'compositionstart');
    input.value = '中文';
    composition(input, 'compositionend', '中文');
    expect(sent).toEqual([]);
    expect(input.value).toBe('中文');
  });

  // 脚本改框里的字会让浏览器直接结束组合，不给 compositionend（真 Chrome 里的样子见 tests/mobile-keys-browser.test.mts）
  const writes = {
    '点发送键': ref => ref.current.sendLine(),
    '点 Alt M': ref => ref.current.sendNow(),
    '点换行键': ref => ref.current.insertNewline(),
    '分享来的文字': ref => ref.current.insertText('链接'),
  };
  for (const [name, write] of Object.entries(writes)) test(`组合中${name}：组合到此为止，下一次回车照常发`, () => {
    const { input, ref } = render();
    composition(input, 'compositionstart');
    input.value = '你好';
    key(input, 'Enter', { isComposing: true });
    act(() => write(ref));
    sent.length = 0;
    key(input, 'Enter');
    expect([sent.at(-1), input.value]).toEqual(['\r', '']);

    composition(input, 'compositionstart');
    input.value = '再';
    composition(input, 'compositionend', '再');
    expect(input.value).toBe('再');
  });

  test('断线时点发送：字没发出去，组合还在，扣住的回车等它上屏', () => {
    let connected = false;
    const { input, ref } = render({ onSendText: text => connected && sent.push(text) });
    composition(input, 'compositionstart');
    input.value = '你好';
    act(() => { ref.current.sendLine(); });
    expect(input.value).toBe('你好');
    connected = true;
    key(input, 'Enter', { isComposing: true });
    expect(sent).toEqual([]);
    composition(input, 'compositionend', '你好');
    expect(sent).toEqual(['你好', '\r']);
  });
});

describe('空框时工具键透传给终端', () => {
  const cases = [
    ['Tab', '\t'],
    ['Escape', '\x1b'],
    ['ArrowUp', '\x1b[A'],
    ['ArrowDown', '\x1b[B'],
    ['ArrowLeft', '\x1b[D'],
    ['ArrowRight', '\x1b[C'],
    ['Backspace', '\x7f'],
    ['Delete', '\x1b[3~'],
  ];
  for (const [k, seq] of cases) {
    test(`${k} → ${JSON.stringify(seq)}`, () => {
      const { input } = render();
      const ev = key(input, k);
      expect(sent).toEqual([seq]);
      expect(ev.defaultPrevented).toBe(true);
    });
  }

  // 非 Mac 上 Ctrl+V 是浏览器粘贴。往框里第一次粘贴时框必然是空的，
  // 从前这一下被当成 ^V 发给了终端、原生粘贴也被拦掉（2026-11-06 复现）。
  describe('空框时浏览器编辑快捷键', () => {
    const realPlatform = Object.getOwnPropertyDescriptor(window.navigator, 'platform');
    const setPlatform = (value) => Object.defineProperty(window.navigator, 'platform', { value, configurable: true });
    afterEach(() => {
      if (realPlatform) Object.defineProperty(window.navigator, 'platform', realPlatform);
      else delete window.navigator.platform;
    });

    test('Windows / Linux：Ctrl+V 留给浏览器粘贴，不发 ^V', () => {
      setPlatform('Win32');
      const { input } = render();
      const ev = key(input, 'v', { ctrlKey: true });
      expect(sent).toEqual([]);
      expect(ev.defaultPrevented).toBe(false);
    });

    test('Windows / Linux：空框 Ctrl+C 仍是打断，Ctrl+A 仍是行首', () => {
      setPlatform('Win32');
      const { input } = render();
      const evs = ['c', 'a'].map(k => key(input, k, { ctrlKey: true }));
      expect(sent).toEqual(['\x03', '\x01']);
      expect(evs.every(ev => ev.defaultPrevented)).toBe(true);
    });

    test('Mac：粘贴是 Cmd+V，Ctrl+C 照旧是打断', () => {
      setPlatform('MacIntel');
      const { input } = render();
      const ev = key(input, 'c', { ctrlKey: true });
      expect(sent).toEqual(['\x03']);
      expect(ev.defaultPrevented).toBe(true);
    });
  });

  test('Ctrl+字母 → 对应控制字符（Ctrl+D = \\x04）', () => {
    const { input } = render();
    key(input, 'd', { ctrlKey: true });
    key(input, 'l', { ctrlKey: true });
    expect(sent).toEqual(['\x04', '\x0c']);
  });
});

describe('框里有字时是编辑，不是透传', () => {
  test('退格/方向键走浏览器默认编辑，不发给终端', () => {
    const { input } = render();
    input.value = 'abc';
    const back = key(input, 'Backspace');
    const left = key(input, 'ArrowLeft');
    expect(sent).toEqual([]);
    expect(back.defaultPrevented).toBe(false);
    expect(left.defaultPrevented).toBe(false);
  });

  test('框里有字时 Esc 照样发给终端，字不清空', () => {
    const { input } = render();
    input.value = '写了一大段';
    const ev = key(input, 'Escape');
    expect(ev.defaultPrevented).toBe(true);
    expect(input.value).toBe('写了一大段');
    expect(sent).toEqual(['\x1b']);
  });

  test('输入法组合中的 Esc 归输入法，不发给终端', () => {
    const { input } = render();
    composition(input, 'compositionstart');
    input.value = 'ni';
    const ev = key(input, 'Escape', { isComposing: true });
    expect(ev.defaultPrevented).toBe(false);
    expect(sent).toEqual([]);
  });

  test('Shift+Tab 空框、有字都发给程序，框里的字和光标不动；断线时、打拼音时不发', () => {
    const { input } = render();
    key(input, 'Tab', { shiftKey: true });
    type(input, '写到一半', 2);
    key(input, 'Tab', { shiftKey: true });
    expect([sent, input.value, input.selectionStart]).toEqual([['\x1b[Z', '\x1b[Z'], '写到一半', 2]);
    key(input, 'Tab', { shiftKey: true, isComposing: true });
    render({ offline: true });
    key(input, 'Tab', { shiftKey: true });
    expect([sent.length, input.value]).toEqual([2, '写到一半']);
  });

  test('Tab 在框里是插入制表符，不是补全', () => {
    const { input } = render();
    input.value = 'a';
    input.setSelectionRange(1, 1);
    key(input, 'Tab');
    expect(input.value).toBe('a\t');
    expect(sent).toEqual([]);
  });
});

// macOS 的 Chrome：输入法删空待选文字、又把这次退格交回给应用时，同一次按键派发两个 keydown
// （组合中的 229 → 组合结束 → 假 keyup → 真实键码 8），四个事件的 timeStamp 相同。
// 真 Chrome 回放：框里「你好」+ 拼音 n，退格后只剩「你」；空框则给终端多发一个退格。
describe('删最后一个拼音字母', () => {
  function keyAt(input, type, stamp, extra = {}) {
    const ev = new window.KeyboardEvent(type, {
      key: 'Backspace', code: 'Backspace', bubbles: true, cancelable: true, ...extra,
    });
    Object.defineProperty(ev, 'timeStamp', { value: stamp });
    act(() => { input.dispatchEvent(ev); });
    return ev;
  }

  // 拼音 n 还在待选里（待选文字就写在框的 value 里），按下退格：输入法删空它并结束组合，这次按键还没松开
  function deleteLastLetter(input, stamp, committed = '') {
    const before = input.value;
    composition(input, 'compositionstart', '');
    input.value = `${before}n`;
    composition(input, 'compositionupdate', 'n');
    keyAt(input, 'keydown', stamp, { keyCode: 229, isComposing: true });
    input.value = before + committed;
    composition(input, 'compositionend', committed);
    keyAt(input, 'keyup', stamp, { keyCode: 8 });   // 补发的假 keyup
  }

  test('框里有字：补发的退格被吞掉，已经打好的字不会被多删一个', () => {
    const { input } = render();
    input.value = '你好';
    deleteLastLetter(input, 1000);
    const echoed = keyAt(input, 'keydown', 1000, { keyCode: 8 });
    expect(echoed.defaultPrevented).toBe(true);
    expect(sent).toEqual([]);
  });

  test('空框：补发的退格不会被当成透传键发给终端', () => {
    const { input } = render();
    deleteLastLetter(input, 1000);
    const echoed = keyAt(input, 'keydown', 1000, { keyCode: 8 });
    expect(echoed.defaultPrevented).toBe(true);
    expect(sent).toEqual([]);
  });

  test('输入法把剩下的字母上屏后再交回退格：照常让浏览器删掉那个字母', () => {
    const { input } = render();
    input.value = '你好';
    deleteLastLetter(input, 1000, 'n');
    const echoed = keyAt(input, 'keydown', 1000, { keyCode: 8 });
    expect(echoed.defaultPrevented).toBe(false);
    expect(sent).toEqual([]);
  });

  test('松开之后再按的退格是新的一次按键：框里有字照常编辑，空框照常透传', () => {
    const { input } = render();
    input.value = '你好';
    deleteLastLetter(input, 1000);
    keyAt(input, 'keydown', 1000, { keyCode: 8 });
    keyAt(input, 'keyup', 1250, { keyCode: 8 });   // 真正松开
    expect(keyAt(input, 'keydown', 1500, { keyCode: 8 }).defaultPrevented).toBe(false);
    expect(sent).toEqual([]);
    input.value = '';
    keyAt(input, 'keyup', 1750, { keyCode: 8 });
    keyAt(input, 'keydown', 2000, { keyCode: 8 });
    expect(sent).toEqual(['\x7f']);
  });

  test('按住退格连删：删空拼音后的重复按键继续删前面的字', () => {
    const { input } = render();
    input.value = '你好';
    composition(input, 'compositionstart', '');
    input.value = '你好n';
    composition(input, 'compositionupdate', 'n');
    keyAt(input, 'keydown', 1000, { keyCode: 229, isComposing: true });
    input.value = '你好';
    composition(input, 'compositionend', '');
    // 没松开，系统的重复按键是新的事件（timeStamp 不同）
    expect(keyAt(input, 'keydown', 1500, { keyCode: 8, repeat: true }).defaultPrevented).toBe(false);
    expect(sent).toEqual([]);
  });
});

describe('长文字', () => {
  const PASTE_START = '\x1b[200~';
  const PASTE_END = '\x1b[201~';

  test('Shift+Enter 留给浏览器换行，不发送', () => {
    const { input } = render();
    input.value = '第一行';
    const ev = key(input, 'Enter', { shiftKey: true });
    expect(ev.defaultPrevented).toBe(false);
    expect(sent).toEqual([]);
    expect(input.value).toBe('第一行');
  });

  test('输入法组合中的 Shift+Enter 也不发送', () => {
    const { input } = render();
    composition(input, 'compositionstart');
    key(input, 'Enter', { shiftKey: true, isComposing: true });
    composition(input, 'compositionend', '字');
    expect(sent).toEqual([]);
  });

  test('多行内容整段发出，最后才有一个回车', () => {
    const { input } = render();
    input.value = '第一行\n第二行';
    key(input, 'Enter');
    expect(sent).toEqual([`${PASTE_START}第一行\r第二行${PASTE_END}`, '\r']);
    expect(input.value).toBe('');
  });

  test('程序没开 bracketed paste 时，换行转成终端的回车', () => {
    const { input } = render({ isBracketedPaste: () => false });
    input.value = 'a\nb';
    key(input, 'Enter');
    expect(sent).toEqual(['a\rb', '\r']);
  });

  test('单行内容不加粘贴标记', () => {
    const { input } = render();
    input.value = '很长'.repeat(500);
    key(input, 'Enter');
    expect(sent).toEqual(['很长'.repeat(500), '\r']);
  });

  test('框高跟内容走，发送后恢复单行', () => {
    const { input } = render();
    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 120 });
    input.value = '第一行\n第二行\n第三行';
    act(() => { input.dispatchEvent(new window.Event('input', { bubbles: true })); });
    expect(input.style.height).toBe('120px');
    key(input, 'Enter');
    expect(input.style.height).toBe('');
  });

  test('隐藏面板量不出高度时不把框压成 0', () => {
    const { input } = render();
    input.value = '第一行\n第二行';
    act(() => { input.dispatchEvent(new window.Event('input', { bubbles: true })); });
    expect(input.style.height).toBe('auto');
  });

  test('换行键在光标处插入换行，不发送，焦点留在框里', () => {
    const { input, ref } = render();
    Object.defineProperty(input, 'scrollHeight', { configurable: true, value: 64 });
    input.value = '前半后半';
    input.setSelectionRange(2, 2);
    act(() => ref.current.insertNewline());
    expect(input.value).toBe('前半\n后半');
    expect(input.selectionStart).toBe(3);
    expect(document.activeElement).toBe(input);
    expect(input.style.height).toBe('64px');
    expect(sent).toEqual([]);
  });

  test('换行后回车，多行内容整段发出', () => {
    const { input, ref } = render();
    input.value = '第一行';
    input.setSelectionRange(3, 3);
    act(() => ref.current.insertNewline());
    input.value += '第二行';
    key(input, 'Enter');
    expect(sent).toEqual([`${PASTE_START}第一行\r第二行${PASTE_END}`, '\r']);
  });
});

// AGY：Alt+M 发出的消息不排队。Mac 上 Option+M 打出来的字是 µ，所以按键位认
describe('AGY 的 Alt+M', () => {
  const session = harness => ({ skillContext: { harness, machineId: 'workbox', sessionId: 'notes', supportsSkills: false } });
  const altM = { code: 'KeyM', altKey: true };

  test('发出框里的内容，结尾是 Alt+M 而不是回车', () => {
    const { input, ref } = render(session('agy'));
    input.value = 'stop, use the other file';
    expect(key(input, 'µ', altM).defaultPrevented).toBe(true);
    expect(sent).toEqual(['stop, use the other file', '\x1bm']);
    expect(input.value).toBe('');
    sent.length = 0;
    input.value = 'again';
    act(() => ref.current.sendNow());
    expect(sent).toEqual(['again', '\x1bm']);
  });

  test('别的会话里、或者还按着别的修饰键时，照常打字', () => {
    const { input } = render(session('claude'));
    input.value = 'x';
    expect(key(input, 'µ', altM).defaultPrevented).toBe(false);
    render(session('agy'));
    expect(key(input, 'Â', { ...altM, shiftKey: true }).defaultPrevented).toBe(false);
    expect(sent).toEqual([]);
  });
});

const notice = () => host.querySelector('[data-composer-notice]')?.textContent;
const type = (input, value, caret = value.length) => act(() => {
  input.value = value;
  input.setSelectionRange(caret, caret);
  input.dispatchEvent(new window.Event('input', { bubbles: true }));
});

describe('没连上的时候', () => {
  test('照样能打字；回车和发送键不发，字留着并说一句', () => {
    const { input, ref } = render({ offline: true });
    expect([input.readOnly, input.hasAttribute('aria-disabled')]).toEqual([false, false]);
    act(() => { ref.current.insertText('一行'); ref.current.insertNewline(); });
    type(input, input.value + '两行');
    key(input, 'Enter');
    expect([sent, input.value, notice()]).toEqual([[], '一行\n两行', '没连上，连上后再发']);
    act(() => ref.current.sendLine());
    expect([sent, input.value]).toEqual([[], '一行\n两行']);
  });

  test('打拼音时按回车：词留在框里，之后连上了也不自己发出去', () => {
    const draft = newDraft();
    const { input } = render({ offline: true, draft });
    composition(input, 'compositionstart');
    input.value = '你好';
    expect(key(input, 'Enter', { isComposing: true }).defaultPrevented).toBe(true);
    render({ offline: false, draft });
    composition(input, 'compositionend', '你好');
    expect([sent, input.value, notice()]).toEqual([[], '你好', '没连上，连上后再发']);
  });

  test('空框透传的键不发，留给浏览器自己的动作', () => {
    const { input } = render({ offline: true });
    expect(['Tab', 'ArrowUp', 'Backspace'].map(k => key(input, k).defaultPrevented)).toEqual([false, false, false]);
    key(input, 'c', { ctrlKey: true });
    expect(sent).toEqual([]);
  });

  test('会话结束了才是只读', () => {
    const { input, ref } = render({ ended: true, offline: true });
    act(() => { ref.current.insertText('字'); ref.current.sendLine(); });
    key(input, 'Enter');
    expect([input.readOnly, input.value, notice(), sent]).toEqual([true, '', undefined, []]);
  });
});

describe('这一行现在还不能发', () => {
  let settle;
  const checking = { whenSendable: (_line, callback) => { settle = callback; return true; } };
  const settled = (outcome) => act(() => { const callback = settle; settle = undefined; callback(outcome); });

  test('行扣在框里，确认了正好发一次；多按几下回车也是一次', () => {
    const { input } = render(checking);
    type(input, '发一次');
    key(input, 'Enter');
    key(input, 'Enter');
    expect([sent, input.value]).toEqual([[], '发一次']);
    checking.whenSendable = () => false;
    render(checking);
    settled('answered');
    expect([sent, input.value]).toEqual([['发一次', '\r'], '']);
    checking.whenSendable = (_line, callback) => { settle = callback; return true; };
  });

  test('Alt+M 的行确认之后仍按 Alt+M 发', () => {
    let doubtful = true;
    const { input, ref } = render({ whenSendable: (_line, callback) => { settle = callback; return doubtful; } });
    type(input, '插队');
    act(() => ref.current.sendNow());
    doubtful = false;
    settled('answered');
    expect(sent).toEqual(['插队', '\x1bm']);
  });

  test('等的时候改了字：不发', () => {
    const { input } = render(checking);
    type(input, '改之前');
    key(input, 'Enter');
    type(input, '改之前，再想想');
    settled('answered');
    expect([sent, input.value]).toEqual([[], '改之前，再想想']);
  });

  test('等的时候手机上另一页把这些字发走了：框空了，不补发一个空回车', () => {
    const elsewhere = newDraft();
    elsewhere.text = '那边写的';
    const draft = draftOf(createDraftStore(), 'workbox', 'notes');
    const { input } = render({ ...checking, draft });
    key(input, 'Enter');
    elsewhere.text = '';
    act(() => { window.dispatchEvent(new Event('storage')); });
    render({ draft });
    settled('answered');
    expect([input.value, sent]).toEqual(['', []]);
  });

  test('连接已经断了：字留着并说没连上；页面自己断开的不说', () => {
    const { input } = render(checking);
    type(input, '留着');
    key(input, 'Enter');
    settled('left');
    expect([sent, input.value, notice()]).toEqual([[], '留着', undefined]);
    key(input, 'Enter');
    settled('lost');
    expect([sent, input.value, notice()]).toEqual([[], '留着', '没连上，连上后再发']);
  });

  test('空框的回车不等', () => {
    const { input } = render(checking);
    key(input, 'Enter');
    expect(sent).toEqual(['\r']);
  });
});

describe('没送到的行放回输入框', () => {
  let settles;
  const props = () => { settles = []; return { onSendText: (text, settle) => { sent.push(text); if (settle) settles.push(settle); return true; } }; };
  const settle = (outcome, ...which) => act(async () => { for (const i of which) settles[i](outcome); });
  const LOST = '刚才那句可能没送到，已放回输入框，看一眼再发';

  test('原文排在后来打的字前面，先后不变，光标还在原来的字上，不自己重发，不抢焦点', async () => {
    const { input } = render(props());
    for (const line of ['第一句', '第二句\n有两行']) { type(input, line); key(input, 'Enter'); }
    sent.length = 0;
    type(input, '后来打的', 2);
    act(() => input.focus());
    await settle('lost', 0, 1);
    expect(input.value).toBe('第一句\n第二句\n有两行\n后来打的');
    expect(input.value.slice(input.selectionStart)).toBe('打的');
    expect([sent, notice()]).toEqual([[], LOST]);

    act(() => input.blur());
    type(input, '再来');
    key(input, 'Enter');
    await settle('lost', 2);
    expect([input.value, document.activeElement === input]).toEqual(['再来', false]);
  });

  test('有回话的、页面自己断开的都不放回；空回车和透传的键不跟踪', async () => {
    const { input } = render(props());
    key(input, 'Enter');
    key(input, 'ArrowUp');
    expect(settles).toEqual([]);
    for (const line of ['到了', '自己断开']) { type(input, line); key(input, 'Enter'); }
    await settle('answered', 0);
    await settle('left', 1);
    expect([input.value, notice()]).toEqual(['', undefined]);
  });

  test('正在打拼音时等这个词上屏', async () => {
    const { input } = render(props());
    type(input, '丢的');
    key(input, 'Enter');
    composition(input, 'compositionstart');
    input.value = 'xin';
    await settle('lost', 0);
    expect(input.value).toBe('xin');
    input.value = '新';
    composition(input, 'compositionend', '新');
    expect([input.value, notice()]).toEqual(['丢的\n新', LOST]);
  });

  test('附件跟着回来；会话藏着的时候放回，提示等看得见了才开始计时', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const returned = [];
    const draft = Object.assign(newDraft(), { attachments: [{ id: 'a', status: 'ready', path: '/up/a.png' }] });
    const common = { ...props(), draft, composeLine: text => `/up/a.png ${text}`, onAttachmentsReturned: back => returned.push(...back) };
    const { input } = render(common);
    type(input, '看图');
    key(input, 'Enter');
    draft.attachments = [];
    render({ ...common, visible: false });
    await settle('lost', 0);
    act(() => vi.advanceTimersByTime(60_000));
    expect([input.value, returned.map(a => a.id), draft.text]).toEqual(['看图', ['a'], '看图']);
    render(common);
    expect(notice()).toBe(LOST);
    act(() => vi.advanceTimersByTime(4000));
    expect(notice()).toBeUndefined();
    vi.useRealTimers();
  });

  test('刷新时还没得到确认的行：在框里，说一句；手机上另一页确认了它，这边没动过就跟着清掉', () => {
    const sentBefore = newDraft();
    sentBefore.unconfirmed.push({ text: '刷新前发的', attachments: [] });
    sentBefore.save();
    const { input } = render({ draft: draftOf(createDraftStore(), 'workbox', 'notes') });
    expect([input.value, notice()]).toEqual(['刷新前发的', LOST]);
    sentBefore.unconfirmed.length = 0;
    sentBefore.save();
    act(() => { window.dispatchEvent(new Event('storage')); });
    expect(input.value).toBe('');
  });

  test('行还等着放回时面板重建了（打着拼音时会话改名）：放在已有的字前面，不顶掉它', () => {
    const draft = Object.assign(newDraft(), { text: '后来打的', returned: [{ text: '丢的', attachments: [] }] });
    const { input } = render({ draft });
    expect([input.value, draft.text]).toEqual(['丢的\n后来打的', '丢的\n后来打的']);
  });

  test('等结局的时候组件换了一个（会话改名）：放进新的那个', async () => {
    const draft = newDraft();
    const common = { ...props(), draft };
    type(render({ ...common, key: 'old' }).input, '改名前发的');
    key(host.querySelector('textarea'), 'Enter');
    const { input } = render({ ...common, key: 'new' });
    await settle('lost', 0);
    expect(input.value).toBe('改名前发的');
  });
});

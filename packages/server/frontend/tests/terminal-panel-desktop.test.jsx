// 桌面版 TerminalPanel 的接线回归。
//
// 为什么要有这一条：手机版上线时把 TerminalPanel 里的输入框、复制入口、字节编码、
// pty_data 写入合批抽成了共用模块（TerminalComposer / clipboard.js / terminal-io.js）。
// 抽取本身是等价替换，但**接线错了不会报错，只会静默变哑**——输入框还在，敲回车
// 什么都不发。所以这里挂真 TerminalPanel、派发真事件、用一个真 EventTarget 当 ws，
// 断言「敲进去的字节确实发出去了」「收到的字节确实写进了终端」。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import TerminalPanel from '../src/TerminalPanel.jsx';
import { EMPTY_BOX } from '../src/agent-line';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** 真 EventTarget 当 ws：readyState/send 是 WebSocket 的全部契约里本测用得到的部分。 */
function fakeWs() {
  const ws = new window.EventTarget();
  ws.readyState = 1;               // WebSocket.OPEN
  ws.sent = [];
  ws.send = (raw) => ws.sent.push(JSON.parse(raw));
  return ws;
}

const b64 = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

let host;
let root;
let ws;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  ws = fakeWs();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  sessionStorage.clear();   // 没得到确认的行留在这里
});

function mount(props = {}) {
  act(() => {
    root.render(<TerminalPanel machineId="workbox" sessionId="s-1" ws={ws} command={['claude']} {...props} />);
  });
}

const inputs = () => ws.sent.filter(m => m.type === 'terminal_input');

describe('桌面版终端的输入链路', () => {
  test('刚显示出来时终端拿焦点；等待期间用户自己点去了别处就不抢', async () => {
    const other = document.createElement('input');
    document.body.appendChild(other);
    const settled = () => act(() => new Promise(resolve => setTimeout(resolve, 600)));
    try {
      mount();
      other.focus();                 // 程序移的焦点（对话框关掉还给按钮之类），用户没动
      await settled();
      expect(document.activeElement.className).toContain('xterm-helper-textarea');

      act(() => root.unmount());
      root = createRoot(host);
      mount();
      other.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
      other.focus();
      await settled();
      expect(document.activeElement).toBe(other);
    } finally { other.remove(); }
  });
  test('手指点一下终端，浏览器不再补一份鼠标事件：点在画面外那条边上时程序会收到两下', () => {
    mount();
    const touch = { clientX: 5, clientY: 5 }, touches = { 0: touch, length: 1, item: () => touch };
    for (const type of ['touchstart', 'touchend']) {
      const event = Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), { touches, targetTouches: touches, changedTouches: touches });
      act(() => { host.querySelector('.xterm').parentElement.dispatchEvent(event); });
      if (type === 'touchend') expect(event.defaultPrevented).toBe(true);
    }
  });
  test('命令行会话隐藏助手命令，保留剪贴板工具', () => {
    mount({ harness: 'shell' });
    expect(host.querySelector('[role="group"][aria-label="剪贴板"]')).toBeTruthy();
    expect([...host.querySelectorAll('button')].some(b => ['/clear', '/compact'].includes(b.textContent))).toBe(false);
  });
  test('输入框敲回车 = 整行 + 回车发进 PTY，带对的 machineId / sessionId', () => {
    mount();
    const input = host.querySelector('textarea[aria-label="终端输入框"]');
    expect(input).toBeTruthy();          // 抽成共用组件后输入框必须还在
    input.value = 'echo 你好';
    act(() => {
      input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(inputs()).toEqual([
      { type: 'terminal_input', machineId: 'workbox', sessionId: 's-1', data: b64('echo 你好') },
      { type: 'terminal_input', machineId: 'workbox', sessionId: 's-1', data: b64('\r'), requestId: expect.any(String) },
    ]);
  });

  test('工具条的 ⏎ 也走整行发送（ref 接线没断）', () => {
    mount();
    const input = host.querySelector('textarea[aria-label="终端输入框"]');
    input.value = 'ls';
    const enter = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '⏎');
    expect(enter).toBeTruthy();
    act(() => { enter.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    expect(inputs().map(m => m.data)).toEqual([b64('ls'), b64('\r')]);
    expect(input.value).toBe('');
  });

  test('工具条的「换行」只在输入框里换行，不发任何字节', () => {
    mount();
    const input = host.querySelector('textarea[aria-label="终端输入框"]');
    input.value = 'ab';
    input.setSelectionRange(1, 1);
    const btn = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '换行');
    act(() => { btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    expect(input.value).toBe('a\nb');
    expect(inputs()).toEqual([]);
  });

  test('「继续」按钮发的是「继续」+ 回车', () => {
    mount();
    const btn = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '继续');
    act(() => { btn.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    expect(inputs().map(m => m.data)).toEqual([b64('继续\r')]);
  });

  test('^C / Esc / 方向键仍然各发各的字节', () => {
    mount();
    const byText = (t) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === t);
    for (const [text, seq] of [['^C', '\x03'], ['Esc', '\x1b'], ['↑', '\x1b[A']]) {
      act(() => { byText(text).dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
      expect(inputs().at(-1).data).toBe(b64(seq));
    }
  });
});

describe('输入诊断（输入法问题的事件留痕，见 src/ime-trace.js）', () => {
  test('快捷键栏没有手动「诊断」按钮', () => {
    mount();
    expect(Array.from(host.querySelectorAll('button')).some(b => b.textContent === '诊断')).toBe(false);
  });

  test('退格删空拼音后紧跟的多余 DEL 在出口被拦下，并自动存一份诊断（不往终端里插路径）', async () => {
    mount();
    const ta = host.querySelector('.xterm-helper-textarea');
    const key = (type, stamp, init) => {
      const ev = new window.KeyboardEvent(type, { bubbles: true, cancelable: true, code: 'Backspace', ...init });
      Object.defineProperty(ev, 'timeStamp', { value: stamp });
      ta.dispatchEvent(ev);
    };
    const composition = (type, data = '') => ta.dispatchEvent(new window.CompositionEvent(type, { bubbles: true, data }));
    act(() => {
      // 打一个拼音字母 n，再按退格：输入法删空待选文字，随后又来一个时间戳不同的真实退格
      key('keydown', 100, { key: 'Process', code: 'KeyN', keyCode: 229 });
      composition('compositionstart');
      composition('compositionupdate', 'n');
      key('keydown', 200, { key: 'Process', keyCode: 229, isComposing: true });
      composition('compositionupdate', '');
      composition('compositionend', '');
      key('keyup', 200, { key: 'Backspace', keyCode: 8 });
      key('keydown', 203, { key: 'Backspace', keyCode: 8 });
    });
    expect(inputs().map(m => atob(m.data))).not.toContain('\x7f');

    await act(async () => {
      await vi.waitFor(() => expect(ws.sent.some(m => m.type === 'upload_file')).toBe(true), { timeout: 2000 });
    });
    const upload = ws.sent.find(m => m.type === 'upload_file');
    const report = new TextDecoder().decode(Uint8Array.from(atob(upload.data), c => c.charCodeAt(0)));
    expect(report).toContain('出口拦下一个多余的退格');
    const before = inputs().length;
    act(() => {
      ws.dispatchEvent(new window.MessageEvent('message', { data: JSON.stringify({
        type: 'file_uploaded', machineId: 'workbox', sessionId: 's-1', uploadId: upload.uploadId,
        path: '/Users/kai/.hare/uploads/2026-11-19/input-diag.txt',
      }) }));
    });
    expect(inputs().length).toBe(before);   // 自动存的诊断不把路径敲进终端
    expect(host.textContent).toContain('已拦下一次多余的退格');
  });

  test('触发多余退格后 300ms 内卸载：取消诊断定时器，不再发 upload_file', async () => {
    vi.useFakeTimers();
    try {
      mount();
      const ta = host.querySelector('.xterm-helper-textarea');
      const key = (type, stamp, init) => {
        const ev = new window.KeyboardEvent(type, { bubbles: true, cancelable: true, code: 'Backspace', ...init });
        Object.defineProperty(ev, 'timeStamp', { value: stamp });
        ta.dispatchEvent(ev);
      };
      const composition = (type, data = '') => ta.dispatchEvent(new window.CompositionEvent(type, { bubbles: true, data }));
      act(() => {
        key('keydown', 100, { key: 'Process', code: 'KeyN', keyCode: 229 });
        composition('compositionstart');
        composition('compositionupdate', 'n');
        key('keydown', 200, { key: 'Process', keyCode: 229, isComposing: true });
        composition('compositionupdate', '');
        composition('compositionend', '');
        key('keyup', 200, { key: 'Backspace', keyCode: 8 });
        key('keydown', 203, { key: 'Backspace', keyCode: 8 });
      });
      act(() => root.unmount());
      root = createRoot(host);
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(ws.sent.some(m => m.type === 'upload_file')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  test('异步读取剪贴板期间卸载终端：readText 返回后不抛空指针且不再发输入', async () => {
    const origClipboard = navigator.clipboard;
    let resolveRead;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { readText: () => new Promise(resolve => { resolveRead = resolve; }) },
    });
    const rejections = [];
    const onRejection = (reason) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      mount();
      const pasteBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent === '粘贴');
      expect(pasteBtn).toBeTruthy();
      act(() => { pasteBtn.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
      act(() => root.unmount());
      root = createRoot(host);
      await act(async () => {
        resolveRead('pasted after unmount');
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(rejections).toEqual([]);
      expect(inputs()).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: origClipboard });
    }
  });
});

describe('往上滚过之后发文字', () => {
  const pressEnter = (input) => act(() => {
    input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  const flow = () => ws.sent
    .filter(m => m.type === 'terminal_input')
    .map(m => Buffer.from(m.data, 'base64').toString());

  test('输入框依次发送文字和回车', () => {
    mount();
    const input = host.querySelector('textarea[aria-label="终端输入框"]');
    input.value = '看看日志';
    pressEnter(input);
    expect(flow()).toEqual(['看看日志', '\r']);
  });

  test('继续按钮发送指令和回车', () => {
    mount();
    act(() => {
      Array.from(host.querySelectorAll('button')).find(b => b.textContent === '继续')
        .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    });
    expect(flow()).toEqual(['继续\r']);
  });

  test('方向键只发送对应的按键序列', () => {
    mount();
    act(() => {
      Array.from(host.querySelectorAll('button')).find(b => b.textContent === '↑')
        .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    });
    expect(flow()).toEqual(['\x1b[A']);
  });

  test('ws 断开时文字留在框里，不能悄悄丢掉', () => {
    mount();
    ws.readyState = 3;                 // CLOSED
    const input = host.querySelector('textarea[aria-label="终端输入框"]');
    input.value = '别丢';
    pressEnter(input);
    expect(input.value).toBe('别丢');
    expect(flow()).toEqual([]);
  });
});

describe('桌面版终端的输出链路', () => {
  test('ws 上来的 pty_data 被解码并写进终端', async () => {
    mount();
    expect(host.querySelector('.xterm')).toBeTruthy();   // xterm 真的挂上来了
    // The batch writer, xterm parser and DOM renderer run on separate turns.
    // Observe the rendered output instead of assuming one frame drains them all.
    let observer;
    const rendered = new Promise(resolve => {
      observer = new MutationObserver(() => {
        if (host.textContent.includes('hello-from-pty')) resolve();
      });
      observer.observe(host, { childList: true, subtree: true, characterData: true });
    });
    try {
      act(() => {
        ws.dispatchEvent(new window.MessageEvent('message', {
          data: JSON.stringify({ type: 'pty_data', machineId: 'workbox', sessionId: 's-1', data: b64('hello-from-pty') }),
        }));
      });
      await rendered;
      expect(host.textContent).toContain('hello-from-pty');
    } finally {
      observer.disconnect();
    }
  });

  test('同名会话在另一台机器的输出不能混入当前终端', async () => {
    mount();
    act(() => {
      for (const [machineId, text] of [['another-machine', 'WRONG-MACHINE'], ['workbox', 'CORRECT-MACHINE']]) {
        ws.dispatchEvent(new window.MessageEvent('message', {
          data: JSON.stringify({ type: 'pty_data', machineId, sessionId: 's-1', data: b64(text) }),
        }));
      }
    });
    const deadline = Date.now() + 2000;
    while (!host.textContent.includes('CORRECT-MACHINE') && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 20));
    }
    expect(host.textContent).toContain('CORRECT-MACHINE');
    expect(host.textContent).not.toContain('WRONG-MACHINE');
  });

  test('别的会话的 pty_data 不写进这个终端', async () => {
    mount();
    act(() => {
      ws.dispatchEvent(new window.MessageEvent('message', {
        data: JSON.stringify({ type: 'pty_data', machineId: 'workbox', sessionId: 'other', data: b64('NOT-MINE') }),
      }));
    });
    await new Promise(r => requestAnimationFrame(() => setTimeout(r, 30)));
    expect(host.textContent).not.toContain('NOT-MINE');
  });
});

// ── 回到最新输出 ──
//
describe('回到最新输出', () => {
  const bottomButton = () =>
    Array.from(host.querySelectorAll('button')).find(b => b.textContent.includes('最新'));


  test('回到最新只滚动浏览器视口', () => {
    mount();
    const before = ws.sent.length;
    act(() => { bottomButton().dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    expect(ws.sent).toHaveLength(before);
  });

  test('把浏览器终端的视口拉到底', async () => {
    const { Terminal } = await import('@xterm/xterm');
    const orig = Terminal.prototype.scrollToBottom;
    let calls = 0;
    Terminal.prototype.scrollToBottom = function (...args) { calls += 1; return orig.apply(this, args); };
    try {
      mount();
      act(() => { bottomButton().dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
      expect(calls).toBeGreaterThan(0);
    } finally {
      Terminal.prototype.scrollToBottom = orig;
    }
  });

  test('离线时也能滚动本地历史', () => {
    mount();
    ws.readyState = 3;                 // CLOSED
    const before = ws.sent.length;
    expect(() => {
      act(() => { bottomButton().dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    }).not.toThrow();
    expect(ws.sent).toHaveLength(before);
  });
});

// 斜杠命令被抽到 src/slash-commands.js 与手机版共用了。抽取是等价替换，
// 但**接线错了不会报错，只会静默变哑** —— 这两条守住桌面版这一侧的行为没变。
// 「点了没反应」是这个项目栽过两次的那一类（09-22 手机复制、07-13 桌面复制）：
// 浏览器拒绝了剪贴板，而代码既不提示也不留出口。桌面版的「粘贴」按钮原来是
// alert + 空 catch —— 弹窗阻塞整页，被拒时一点动静没有。
describe('粘贴按钮在读不到剪贴板时要有出口', () => {
  const byText = (t) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === t);
  let realClipboard;

  beforeEach(() => { realClipboard = navigator.clipboard; });
  afterEach(() => {
    if (realClipboard === undefined) delete navigator.clipboard;
    else Object.defineProperty(navigator, 'clipboard', { value: realClipboard, configurable: true });
  });

  const setClipboard = (value) => Object.defineProperty(navigator, 'clipboard', { value, configurable: true });

  test('浏览器根本没有 clipboard API（HTTP 页面）→ 行内提示告诉用户改用 Ctrl+V / Cmd+V，不弹 alert', () => {
    const alerts = [];
    const realAlert = window.alert;
    window.alert = (m) => alerts.push(m);
    try {
      setClipboard(undefined);
      mount();
      act(() => { byText('粘贴').dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
      expect(alerts).toEqual([]);
      expect(host.textContent).toMatch(/Ctrl\+V（Mac 用 Cmd\+V）/);
    } finally {
      window.alert = realAlert;
    }
  });

  test('clipboard 存在但被当场拒绝 → 同样给提示（原来是空 catch，什么都不发生）', async () => {
    setClipboard({ readText: () => Promise.reject(new Error('NotAllowedError')) });
    mount();
    act(() => { byText('粘贴').dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(host.textContent).toMatch(/不让网页读剪贴板/);
  });

  test('读到内容 → 敲进 PTY 并回一条已粘贴', async () => {
    setClipboard({ readText: () => Promise.resolve('echo hi') });
    mount();
    act(() => { byText('粘贴').dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(inputs().map(m => m.data)).toEqual([b64('echo hi')]);
    expect(host.textContent).toContain('已粘贴到终端');
  });

  test('断线粘贴剪贴板内容时提示发送失败', async () => {
    setClipboard({ readText: async () => 'meeting notes' });
    mount();
    ws.readyState = WebSocket.CLOSED;
    await act(async () => byText('粘贴').click());
    expect(host.textContent).toContain('还没连上服务器，稍后再试');
    expect(host.textContent).not.toContain('已粘贴到终端');
  });
});

// 「粘贴」按钮原来把剪贴板原样发出：多行内容里每个换行都等于按一次回车，
// Claude Code 开着 bracketed paste 也照样先把第一行提交出去（2026-11-06 复现）。
// 现在与输入框、xterm 原生粘贴同一套规则（terminal-io.js 的 formatTextBlock）。
describe('粘贴按钮的多行内容按粘贴发', () => {
  const byText = (t) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === t);
  let realClipboard;
  beforeEach(() => { realClipboard = navigator.clipboard; });
  afterEach(() => {
    if (realClipboard === undefined) delete navigator.clipboard;
    else Object.defineProperty(navigator, 'clipboard', { value: realClipboard, configurable: true });
  });
  const decode = (data) => new TextDecoder().decode(Uint8Array.from(atob(data), c => c.charCodeAt(0)));
  const pasteClick = async () => {
    act(() => { byText('粘贴').dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
  };

  test('程序开了 bracketed paste：整段包进粘贴标记，不逐行回车', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { readText: () => Promise.resolve('line1\nline2') }, configurable: true });
    mount();
    // 程序（Claude Code / 现代 shell）打开 bracketed paste，和真实终端收到的序列一样
    await act(async () => {
      ws.dispatchEvent(new window.MessageEvent('message', {
        data: JSON.stringify({ type: 'pty_data', machineId: 'workbox', sessionId: 's-1', data: b64('\x1b[?2004h') }),
      }));
      await new Promise(r => setTimeout(r, 50));
    });
    await pasteClick();
    expect(inputs().map(m => decode(m.data))).toEqual(['\x1b[200~line1\rline2\x1b[201~']);
  });

  test('程序没开 bracketed paste：换行转成终端的回车', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: { readText: () => Promise.resolve('a\nb') }, configurable: true });
    mount();
    await pasteClick();
    expect(inputs().map(m => decode(m.data))).toEqual(['a\rb']);
  });
});

describe('复制命令按钮', () => {
  const byText = (t) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === t);

  test('没有选中时给出提示，而不是静默（「点了没反应」是这个项目栽过两次的那一类）', () => {
    mount();
    act(() => { byText('复制命令').dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    expect(host.textContent).toContain('先用鼠标选中命令');
  });
});

describe('斜杠命令', () => {
  const byText = (t) => Array.from(host.querySelectorAll('button')).find(b => b.textContent === t);

  test('/clear 先发 Ctrl+C 打断，再发命令 + 回车', async () => {
    mount();
    act(() => { byText('/clear').dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    // 打断是同步发的；命令排在定时器里（不先打断，这行字会被补全菜单吃掉）
    expect(inputs().map(m => m.data)).toEqual([b64('\x03')]);

    await act(async () => { await new Promise(r => setTimeout(r, 120)); });
    expect(inputs().map(m => m.data)).toEqual([b64('\x03'), b64('/clear\r')]);
  });

  test('给 Codex 的命令先发 Esc（Ctrl+C 会让空闲的 Codex 退出），命令和「继续」都按粘贴发', async () => {
    mount({ harness: 'codex' });
    act(() => { byText('/clear').dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    await act(async () => { await new Promise(r => setTimeout(r, 120)); });
    act(() => { byText('继续').dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    expect(inputs().map(m => m.data)).toEqual([b64('\x1b'), b64(EMPTY_BOX + '\x1b[200~/clear\x1b[201~\r'), b64('\x1b[200~继续\x1b[201~\r')]);
  });

  test('/compact 同理', async () => {
    mount();
    act(() => { byText('/compact').dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });
    await act(async () => { await new Promise(r => setTimeout(r, 120)); });
    expect(inputs().map(m => m.data)).toEqual([b64('\x03'), b64('/compact\r')]);
  });
});

describe('网页字体晚到的自愈', () => {
  // 界面用的 JetBrains Mono 是网页字体，异步到达；xterm 只在 open() 量一次格子。
  // 冷缓存下（新登录）字体稳定晚于终端创建，于是「按回退字体量出来的格子」去排
  // JetBrains Mono 的字 —— 浏览器实测 14px 下行高 16px → 18px，面板里塞进 50 行
  // 却只放得下 44 行，底部被切掉，整块终端比例不对且不会自愈。
  // 这里验的是接线：字体加载完成的事件，确实让终端重新量了一次。
  // （格子的真实数值是 jsdom 量不出来的，所以断言落在「xterm 真的重新量过」上：
  //   xterm 把 fontFamily 写进自己注入的样式表，值变了说明重量真的发生了。）

  /** 真 EventTarget 当 FontFaceSet，并记下谁还挂着监听 —— 卸载漏摘是真事故。 */
  function installFakeFontFaceSet() {
    const fonts = new window.EventTarget();
    fonts.listeners = 0;
    const add = fonts.addEventListener.bind(fonts);
    const remove = fonts.removeEventListener.bind(fonts);
    fonts.addEventListener = (...a) => { fonts.listeners++; add(...a); };
    fonts.removeEventListener = (...a) => { fonts.listeners--; remove(...a); };
    Object.defineProperty(document, 'fonts', { value: fonts, configurable: true });
    return fonts;
  }

  const fontFamilyInUse = () => Array.from(host.querySelectorAll('style'))
    .map(s => s.textContent)
    .join('\n')
    .match(/font-family:[^;}]*/)?.[0];

  afterEach(() => {
    Object.defineProperty(document, 'fonts', { value: undefined, configurable: true });
  });

  test('字体加载完成 → 终端重新量一次字符尺寸', () => {
    const fonts = installFakeFontFaceSet();
    mount();
    expect(fonts.listeners).toBe(1);               // 面板挂上了就该在听
    const before = fontFamilyInUse();
    expect(before).toBeTruthy();                   // 前提：xterm 真把字体写进了样式表
    act(() => { fonts.dispatchEvent(new window.Event('loadingdone')); });
    expect(fontFamilyInUse()).not.toBe(before);    // 值变了 = CharSizeService 重量过
  });

  test('面板卸载后字体事件不再惊动终端（监听摘干净，否则会去 resize 其他观众的终端）', () => {
    const fonts = installFakeFontFaceSet();
    mount();
    act(() => root.unmount());
    expect(fonts.listeners).toBe(0);
    expect(() => fonts.dispatchEvent(new window.Event('loadingdone'))).not.toThrow();
    root = createRoot(host);                       // afterEach 还要 unmount 一次
  });
});

// 往终端里（不是输入框里）粘贴文件：传完立刻把路径敲进终端。和输入框附件、手机版走同一条上传通道（upload-transport.ts）。
describe('往终端里粘贴文件', () => {
  function pasteIntoTerminal(file) {
    const ev = new window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'clipboardData', { value: { files: [file], items: [{ kind: 'file', type: file.type, getAsFile: () => new File([file], file.name, { type: file.type }) }], types: ['Files'] } });
    act(() => { host.querySelector('.xterm').parentElement.dispatchEvent(ev); });
    return ev;
  }
  const waitUpload = () => act(async () => {
    await vi.waitFor(() => expect(ws.sent.some(m => m.type === 'upload_file')).toBe(true), { timeout: 2000 });
  });

  test('传完把路径（加好引号）敲进终端', async () => {
    mount();
    const ev = pasteIntoTerminal(new File(['x'], 'a b.png', { type: 'image/png' }));
    expect(ev.defaultPrevented).toBe(true);
    await waitUpload();
    const upload = ws.sent.find(m => m.type === 'upload_file');
    expect(upload).toMatchObject({ machineId: 'workbox', sessionId: 's-1', name: 'a b.png', data: b64('x') });
    act(() => {
      ws.dispatchEvent(new window.MessageEvent('message', { data: JSON.stringify({ type: 'file_uploaded', uploadId: upload.uploadId, path: '/up/a b.png' }) }));
    });
    expect(ws.sent.at(-1).type).toBe('terminal_input');
    expect(inputs().at(-1).data).toBe(b64("'/up/a b.png' "));
    expect(host.textContent).toContain('已插入 a b.png');
  });

  test('回执之前连接断了：提示没等到回执，不留一条永远的「上传中」', async () => {
    mount();
    pasteIntoTerminal(new File(['x'], 'shot.png', { type: 'image/png' }));
    await waitUpload();
    act(() => {
      ws.readyState = 3;
      ws.dispatchEvent(new window.Event('close'));
    });
    expect(host.textContent).toContain('没传上去：连接中断，无法确认上传结果（shot.png）');
  });
});

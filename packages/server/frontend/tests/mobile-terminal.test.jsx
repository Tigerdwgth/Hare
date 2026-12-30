// 手机版终端的接线回归：挂真 MobileTerminal（含真 xterm），用真 EventTarget 当 ws，
// 派发真事件，断言手机上那几条唯一的入口确实通着。
//
// 这些东西在手机上没有替代路径：输入框是唯一能打字的地方，＋图片是唯一能把相册里的图
// 送进开发机的地方，⌨直连是唯一能逐键操作 TUI 的地方 —— 断一条就是功能消失，
// 而且断了不报错。

import { describe, test, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import MobileTerminal from '../src/mobile/MobileTerminal.jsx';
import { closeTop, depth } from '../src/back-stack';
import { draftOf } from '../src/composer-draft';
import { createDraftStore } from '../src/composer-drafts';
import { EMPTY_BOX } from '../src/agent-line';
import { installDashboardHost } from './support/dashboard-harness.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function fakeWs() {
  const ws = new window.EventTarget();
  ws.readyState = 1;               // WebSocket.OPEN
  ws.sent = [];
  ws.send = (raw) => ws.sent.push(JSON.parse(raw));
  return ws;
}

const b64 = (text) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
const decode = (data) => new TextDecoder().decode(Uint8Array.from(atob(data), c => c.charCodeAt(0)));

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
    root.render(
      <MobileTerminal
        machineId="workbox" sessionId="s-1" ws={ws}
        command={['claude']} cwd="/work" visible
        {...props}
      />
    );
  });
}

const inputs = () => ws.sent.filter(m => m.type === 'terminal_input');
const byText = (t) => Array.from(host.querySelectorAll('button')).find(b => (b.textContent || b.title) === t);
const SEND = '发送输入框里的内容，留空时只发回车';
const click = (t) => act(() => { byText(t).dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });

/** 路径要等终端打开后才敲进去，而量不到尺寸就不打开：给容器一个尺寸 */
function withLayout() {
  let restore;
  beforeEach(() => { restore = installDashboardHost(); });
  afterEach(() => restore());
}

describe('基本构件都在', () => {
  test('等待权限时从终端显示的编号选项提取原文，点击只发送对应数字', async () => {
    mount({ permissionPending: true });
    const text = 'Permission needed\r\n  1. Allow once    2. Always allow    3. No\r\n';
    await act(async () => {
      ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
        type: 'pty_data', machineId: 'workbox', sessionId: 's-1', data: b64(text),
      }) }));
      await new Promise(resolve => setTimeout(resolve, 100));
    });
    expect(byText('2. Always allow')).toBeTruthy();
    click('2. Always allow');
    expect(inputs().map(m => decode(m.data))).toEqual(['2']);
    mount({ permissionPending: false });
    expect(byText('2. Always allow')).toBeUndefined();
  });

  test('断线时输入框照样能打字；会话结束了才只读（不 disabled，焦点留着）', () => {
    mount({ connected: true });
    const input = host.querySelector('textarea[aria-label="终端输入框"]');
    input.value = 'later';
    mount({ connected: false });
    expect([input.disabled, input.readOnly]).toEqual([false, false]);
    mount({ connected: false, ended: true });
    expect([input.disabled, input.readOnly, input.getAttribute('aria-disabled')]).toEqual([false, true, 'true']);
    expect(input.title).toMatch(/会话已结束/);
    mount({ connected: true });
    expect(input.readOnly).toBe(false);
    expect(input.hasAttribute('aria-disabled')).toBe(false);
    expect(input.value).toBe('later');
  });
  test('终端 + 输入框 + 工具条 + 相册入口', () => {
    mount();
    expect(host.querySelector('.xterm')).toBeTruthy();
    expect(host.querySelector('textarea[aria-label="终端输入框"]')).toBeTruthy();
    const picker = host.querySelector('input[type="file"]');
    expect(picker).toBeTruthy();
    // 手机上没有拖拽、粘贴也不顺手，相册选图是主入口，必须能直接调起图库
    expect(picker.accept).toBe('image/*');
    expect(picker.multiple).toBe(true);
    for (const label of ['Esc', 'Tab', '上方向键', '下方向键', '^C', SEND, '继续']) {
      expect(byText(label), `工具条缺少「${label}」`).toBeTruthy();
    }
  });
});

describe('输入链路', () => {
  test('输入框回车 → 整行 + 回车发进 PTY', () => {
    mount();
    const input = host.querySelector('textarea[aria-label="终端输入框"]');
    input.value = '看看日志';
    act(() => {
      input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(inputs().map(m => decode(m.data))).toEqual(['看看日志', '\r']);
    expect(inputs().every(m => m.machineId === 'workbox' && m.sessionId === 's-1')).toBe(true);
  });

  test('输入框里的发送键：没字只发回车，有字发整行，输入法待选的文字也算有字，不抢焦点', () => {
    mount();
    const input = host.querySelector('textarea[aria-label="终端输入框"]');
    const icon = () => byText(SEND).querySelector('svg').dataset.icon;
    const put = (text) => act(() => { input.value = text; input.dispatchEvent(new window.Event('input', { bubbles: true })); });
    expect(icon()).toBe('corner-down-left');
    click(SEND);
    act(() => { input.dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true })); });
    put('ni');
    expect(icon()).toBe('arrow-up');
    put('');
    expect(icon()).toBe('corner-down-left');
    put('你好');
    click(SEND);
    expect(input.value).toBe('');
    expect(icon()).toBe('corner-down-left');
    expect(document.activeElement).toBe(document.body);
    expect(inputs().map(m => decode(m.data))).toEqual(['\r', '你好', '\r']);
  });

  test('AGY 会话的 Alt M 发出框里的字和 Alt+M，不发回车', () => {
    mount({ harness: 'agy' });
    host.querySelector('textarea[aria-label="终端输入框"]').value = '先停';
    click('Alt M');
    expect(inputs().map(m => decode(m.data))).toEqual(['先停', '\x1bm']);
  });

  test('草稿恢复出来时发送键就是有字的样子', () => {
    const drafts = createDraftStore();
    draftOf(drafts, 'workbox', 's-1').text = '没写完';
    mount({ drafts });
    expect(byText(SEND).classList.contains('has-text')).toBe(true);
  });

  test('工具条按键各发各的字节', () => {
    mount();
    click('^C');
    click('Esc');
    click('继续');
    expect(inputs().map(m => decode(m.data))).toEqual(['\x03', '\x1b', '继续\r']);
  });

  test('工具条换行键 → 输入框里多一行，回车后等历史重放过来、知道程序收不收整段粘贴，再整段发出', async () => {
    const restore = installDashboardHost();
    mount();
    await vi.waitFor(() => expect(ws.sent.some(m => m.type === 'open_terminal')).toBe(true));
    const input = host.querySelector('textarea[aria-label="终端输入框"]');
    input.value = '第一行';
    input.setSelectionRange(3, 3);
    click('换行');
    input.value += '第二行';
    expect(inputs()).toEqual([]);
    act(() => {
      input.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect([inputs(), input.value]).toEqual([[], '第一行\n第二行']);
    await act(async () => {
      ws.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({
        type: 'pty_data', machineId: 'workbox', sessionId: 's-1', data: b64('\x1bchistory\r\n\x1b[?2004h'),
      }) }));
      await vi.waitFor(() => expect(inputs().map(m => decode(m.data))).toEqual(['\x1b[200~第一行\r第二行\x1b[201~', '\r']));
    });
    expect(input.value).toBe('');
    restore();
  });

  test('ws 没连上时不发也不炸', () => {
    ws.readyState = 3;              // CLOSED
    mount();
    click('^C');
    expect(inputs()).toEqual([]);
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
      Array.from(host.querySelectorAll('button')).find(b => b.title === '上方向键')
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

describe('输出链路', () => {
  // pty_data 落到屏幕上要过两道异步：createPtyWriteBatcher 的 requestAnimationFrame 合批，
  // 以及 xterm 自己的写入队列（term.write 是异步的，解析完才更新 DOM）。
  // 原来等「一个 rAF + 30ms」是拍脑袋的固定时长，实测 5 次里会挂 1 次 —— 改成轮询到出现为止。
  const SETTLE_MS = 800;
  const tick = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 10)));

  async function waitForText(text) {
    const deadline = Date.now() + SETTLE_MS;
    while (Date.now() < deadline) {
      if (host.textContent.includes(text)) return true;
      await tick();                                  // eslint-disable-line no-await-in-loop
    }
    return host.textContent.includes(text);
  }

  test('pty_data 解码后写进终端', async () => {
    mount();
    act(() => {
      ws.dispatchEvent(new window.MessageEvent('message', {
        data: JSON.stringify({ type: 'pty_data', machineId: 'workbox', sessionId: 's-1', data: b64('mobile-pty-ok') }),
      }));
    });
    expect(await waitForText('mobile-pty-ok')).toBe(true);
  });

  test('别的会话的输出不串进来', async () => {
    mount();
    act(() => {
      ws.dispatchEvent(new window.MessageEvent('message', {
        data: JSON.stringify({ type: 'pty_data', machineId: 'workbox', sessionId: 'other', data: b64('NOT-MINE') }),
      }));
    });
    // 这条要证的是「永远不出现」，所以不能轮询到出现为止：等满同样的时长再断言没有。
    // 等得比上面那条久，串台的输出再慢也该到了。
    const deadline = Date.now() + SETTLE_MS;
    while (Date.now() < deadline) await tick();      // eslint-disable-line no-await-in-loop
    expect(host.textContent).not.toContain('NOT-MINE');
  });
});

describe('相册选图 → 上传 → 路径敲进终端', () => {
  withLayout();
  test('选中的图片走 upload_file，回执里的路径被敲进终端', async () => {
    mount();
    const picker = host.querySelector('input[type="file"]');
    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'IMG_0042.PNG', { type: 'image/png' });
    Object.defineProperty(picker, 'files', { value: [file], configurable: true });
    act(() => { picker.dispatchEvent(new window.Event('change', { bubbles: true })); });

    // 读文件是异步的（FileReader），等它落地
    const upload = await vi.waitFor(() => {
      const sent = ws.sent.find(m => m.type === 'upload_file');
      expect(sent).toBeTruthy();
      return sent;
    });
    expect(upload.name).toBe('IMG_0042.PNG');
    expect(upload.machineId).toBe('workbox');
    expect(upload.sessionId).toBe('s-1');
    expect(upload.data.length).toBeGreaterThan(0);

    // 开发机落盘后回执带回绝对路径 —— 它必须被当文本敲进终端，claude 才读得到
    act(() => {
      ws.dispatchEvent(new window.MessageEvent('message', {
        data: JSON.stringify({ type: 'file_uploaded', uploadId: upload.uploadId, path: '/home/kai/.hare/uploads/20260921/IMG_0042.PNG' }),
      }));
    });
    expect(inputs().map(m => decode(m.data))).toEqual([
      '/home/kai/.hare/uploads/20260921/IMG_0042.PNG ',
    ]);
  });

  // 读图是异步的；选图时页面被系统相册切到后台，ws 常在这段时间里重连。
  // 拿旧连接 send 会被浏览器静默丢掉，用户只看到「上传中」然后什么都没有。
  test('读文件期间 ws 重连了：上传走新连接，回执从新连接回来照样敲进终端', async () => {
    mount();
    const picker = host.querySelector('input[type="file"]');
    const files = [
      new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' }),
      new File([new Uint8Array([4, 5, 6])], 'b.png', { type: 'image/png' }),
    ];
    Object.defineProperty(picker, 'files', { value: files, configurable: true });
    act(() => { picker.dispatchEvent(new window.Event('change', { bubbles: true })); });

    // FileReader 还没读完，旧连接断了、新连接顶上来
    const oldWs = ws;
    oldWs.readyState = 3;   // WebSocket.CLOSED
    ws = fakeWs();
    mount();

    await new Promise(r => setTimeout(r, 50));
    expect(oldWs.sent.filter(m => m.type === 'upload_file')).toEqual([]);
    const uploads = ws.sent.filter(m => m.type === 'upload_file');
    expect(uploads.map(u => u.name)).toEqual(['a.png', 'b.png']);

    act(() => {
      ws.dispatchEvent(new window.MessageEvent('message', {
        data: JSON.stringify({ type: 'file_uploaded', uploadId: uploads[0].uploadId, path: '/up/a.png' }),
      }));
    });
    expect(inputs().map(m => decode(m.data))).toEqual(['/up/a.png ']);
  });

  test('读文件期间 ws 断了还没连上：明说没传，不留一条永远等不到的「上传中」', async () => {
    mount();
    const picker = host.querySelector('input[type="file"]');
    const file = new File([new Uint8Array([1, 2, 3])], 'c.png', { type: 'image/png' });
    Object.defineProperty(picker, 'files', { value: [file], configurable: true });
    act(() => { picker.dispatchEvent(new window.Event('change', { bubbles: true })); });
    await act(async () => {});
    ws.readyState = 3;      // 已经在读了才断，重连还没成功

    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    expect(ws.sent.filter(m => m.type === 'upload_file')).toEqual([]);
    expect(host.textContent).toContain('没传上去：未连接到服务器（c.png）');
  });

  describe('刚拍完照回来，连接正在重连', () => {
    const pick = async (...names) => {
      const picker = host.querySelector('input[type="file"]');
      Object.defineProperty(picker, 'files', { value: names.map(name => new File(['x'], name, { type: 'image/png' })), configurable: true });
      await act(async () => { picker.dispatchEvent(new window.Event('change', { bubbles: true })); });
    };
    const advance = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const names = () => ws.sent.filter(m => m.type === 'upload_file').map(m => m.name);
    beforeEach(() => { vi.useFakeTimers(); ws.readyState = 3; });
    afterEach(() => { vi.useRealTimers(); });

    test('先等着，连上就传，路径照样敲进终端', async () => {
      mount({ connected: false });
      await pick('a.png', 'b.png');
      expect(host.textContent).toContain('连上之后就传 a.png');
      await advance(9000);
      ws = fakeWs();
      ws.readyState = 0;
      mount({ connected: false });
      await advance(1000);
      expect(names()).toEqual([]);
      ws.readyState = 1;
      await act(async () => { ws.dispatchEvent(new window.Event('open')); });
      mount({ connected: true });
      await advance(100);
      expect(names()).toEqual(['a.png', 'b.png']);
      const { uploadId } = ws.sent.find(m => m.type === 'upload_file');
      act(() => { ws.dispatchEvent(new window.MessageEvent('message', { data: JSON.stringify({ type: 'file_uploaded', uploadId, path: '/up/a.png' }) })); });
      expect(inputs().map(m => decode(m.data))).toEqual(['/up/a.png ']);
    });

    test('15 秒还没连上就报没传；这一批一起到点，不是一个一个再等 15 秒；之后连上也不再传', async () => {
      mount({ connected: false });
      await pick('a.png', 'b.png', 'c.png');
      await advance(14_900);
      expect(host.textContent).not.toContain('未连接到服务器');
      await advance(200);
      expect(host.textContent).toContain('没传上去：未连接到服务器（c.png）');
      ws = fakeWs();
      mount({ connected: true });
      await advance(1000);
      expect(names()).toEqual([]);
    });
  });

  // 回执只会从发出请求的那条连接回来；那条连接一关就再也等不到了，要当场说出来（upload-transport.ts）
  test('发出去之后、回执之前连接断了：明说没等到回执，新连接上迟到的同号回执也不再敲路径', async () => {
    mount();
    const picker = host.querySelector('input[type="file"]');
    const file = new File([new Uint8Array([1, 2, 3])], 'd.png', { type: 'image/png' });
    Object.defineProperty(picker, 'files', { value: [file], configurable: true });
    act(() => { picker.dispatchEvent(new window.Event('change', { bubbles: true })); });
    await act(async () => { await new Promise(r => setTimeout(r, 50)); });
    const upload = ws.sent.find(m => m.type === 'upload_file');
    expect(upload).toBeTruthy();

    const oldWs = ws;
    act(() => {
      oldWs.readyState = 3;
      oldWs.dispatchEvent(new window.Event('close'));
    });
    expect(host.textContent).toContain('没传上去：连接中断，无法确认上传结果（d.png）');
    ws = fakeWs();
    mount();
    act(() => {
      ws.dispatchEvent(new window.MessageEvent('message', {
        data: JSON.stringify({ type: 'file_uploaded', uploadId: upload.uploadId, path: '/up/d.png' }),
      }));
    });
    expect(inputs()).toEqual([]);
  });

  test('别人发起的上传回执不会被当成自己的', () => {
    mount();
    act(() => {
      ws.dispatchEvent(new window.MessageEvent('message', {
        data: JSON.stringify({ type: 'file_uploaded', uploadId: 'someone-else', path: '/tmp/x.png' }),
      }));
    });
    expect(inputs()).toEqual([]);
  });
});

describe('⌨ 直连模式', () => {
  test('默认压住 xterm 的隐藏 textarea —— 否则它一获焦就弹键盘且收不回来', () => {
    mount();
    const ta = host.querySelector('.xterm-helper-textarea');
    expect(ta).toBeTruthy();
    expect(ta.hasAttribute('readonly')).toBe(true);
    expect(ta.inputMode).toBe('none');
  });

  test('打开直连后 textarea 可输入，再点一次又压回去', () => {
    mount();
    const ta = host.querySelector('.xterm-helper-textarea');
    const toggle = () => act(() => host.querySelector('[role=switch]').click());
    toggle();
    expect(ta.hasAttribute('readonly')).toBe(false);
    expect(ta.inputMode).toBe('text');
    toggle();
    expect(ta.hasAttribute('readonly')).toBe(true);
    expect(ta.inputMode).toBe('none');
  });
});

// ── 滚动手势的归属（2026-09-22 修「滑起来一顿一顿」）────────────────────
//
// The browser assigns the gesture at pointerdown, before passive moves arrive.
describe('滚动手势必须被终端独占', () => {
  const termEl = () => host.querySelector('.xterm').parentElement;

  test('终端容器声明 touch-action: none，浏览器不参与手势判定', () => {
    mount();
    // 不写这行浏览器默认 auto，会先花时间判断是不是平移/缩放再把事件交给我们
    expect(termEl().style.touchAction).toBe('none');
  });
});

// ── 复制（2026-09-22）──────────────────────────────────────────
//
// 手机上复制只有两条入口：长按整行松手、工具条的「复制」。两条都走 execCommand
// （HTTP 页面没有 navigator.clipboard），而浏览器随时可能拒绝。原来拒绝时一声不吭，
// 用户看到的就是「点了没反应」—— 这里锁住「失败必须给出口」。
describe('点终端里的网址', () => {
  withLayout();
  test('最后一行下面还有一点不够一行的空：点在那里算最后一行', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    onTestFinished(() => open.mockRestore());
    mount();
    const { rows } = await vi.waitFor(() => { const sent = ws.sent.find(m => m.type === 'open_terminal'); expect(sent).toBeTruthy(); return sent; });
    await act(async () => {
      ws.dispatchEvent(new window.MessageEvent('message', {
        data: JSON.stringify({ type: 'pty_data', machineId: 'workbox', sessionId: 's-1', data: b64('\r\n'.repeat(rows - 1) + 'https://example.com/plan') }),
      }));
      await new Promise(r => setTimeout(r, 100));
    });
    const terminal = host.querySelector('.xterm').parentElement;
    const tapAt = y => {
      const touch = { clientX: 20, clientY: y }, list = (...touches) => Object.assign(touches, { item: i => touches[i] });
      for (const type of ['touchstart', 'touchend']) {
        const down = type === 'touchstart' ? list(touch) : list();
        act(() => { terminal.dispatchEvent(Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), { touches: down, targetTouches: down, changedTouches: list(touch) })); });
      }
    };
    const ROW = 18;   // jsdom 量不出一行多高，MobileTerminal 按 18 算
    tapAt((rows - 1) * ROW + 5);
    expect(open).toHaveBeenCalledTimes(1);
    tapAt(rows * ROW + 5);
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenLastCalledWith('https://example.com/plan', '_blank', 'noopener,noreferrer');
  });
});

describe('复制', () => {
  const SETTLE_MS = 800;
  const tick = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 10)));

  async function feed(text) {
    act(() => {
      ws.dispatchEvent(new window.MessageEvent('message', {
        data: JSON.stringify({ type: 'pty_data', machineId: 'workbox', sessionId: 's-1', data: b64(text) }),
      }));
    });
    const deadline = Date.now() + SETTLE_MS;
    while (Date.now() < deadline && !host.textContent.includes(text)) await tick(); // eslint-disable-line no-await-in-loop
  }

  const fallbackBox = () => Array.from(host.querySelectorAll('textarea'))
    .find(t => t.getAttribute('aria-label') === '待复制的内容');

  test('复制成功：弹提示，不弹手动面板', async () => {
    document.execCommand = () => true;
    try {
      mount();
      await feed('copy-me-ok');
      click('复制');
      expect(host.textContent).toContain('已复制');
      expect(fallbackBox()).toBeUndefined();
    } finally { delete document.execCommand; }
  });

  test('浏览器拒绝复制：把内容摊出来让用户自己长按拷贝，而不是没反应', async () => {
    document.execCommand = () => false;
    try {
      mount();
      await feed('copy-me-fail');
      click('复制');
      const box = fallbackBox();
      expect(box).toBeTruthy();
      expect(box.value).toContain('copy-me-fail');
      expect(host.textContent).toContain('浏览器挡住了自动复制');
    } finally { delete document.execCommand; }
  });

  test('手动面板允许原生长按选择（终端那两条样式会掐掉 iOS 的选择菜单）', async () => {
    document.execCommand = () => false;
    try {
      mount();
      await feed('copy-me-style');
      click('复制');
      const box = fallbackBox();
      // 终端容器上有 touchAction:none / WebkitTouchCallout:none，会掐掉 iOS 的
      // 长按选择菜单；面板这里必须显式开回来。
      //（-webkit-touch-callout 在 jsdom 里读不回来——它不识别这个属性，
      //  连 style 属性串里都不会出现，所以只断言它旁边这几条能观测的。）
      expect(box.style.userSelect).toBe('text');
      expect(box.style.touchAction).toBe('auto');
      expect(box.readOnly).toBe(true);        // 只读：别在这儿弹出输入法
      expect(box.closest('[role="dialog"][aria-modal="true"]')).not.toBeNull();
      act(() => { closeTop(); });
      expect(fallbackBox()).toBeUndefined();
    } finally { delete document.execCommand; }
  });
});

// ── 复制命令（2026-10-20）──────────────────────────────────────
//
// Claude Code 把长命令按宽度硬折行并缩进 2 格，普通复制（长按一行 / 复制按钮）得到的是
// 带缩进的多行，粘到 shell 里在 `>>` 处断开、语法错误。手机上长按只能选一行，
// 所以「复制命令」要从被选中的那一行把整条命令找全再拼成一行。
describe('复制命令', () => {
  const tick = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 10)));
  const LINE1 = "  mkdir -p ~/.ssh && echo 'ssh-ed25519 AAAAC3Nza kai@workstation' >>";
  const LINE2 = '  ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys';
  const COMMAND = "mkdir -p ~/.ssh && echo 'ssh-ed25519 AAAAC3Nza kai@workstation' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys";

  async function feed(text, waitFor) {
    act(() => {
      ws.dispatchEvent(new window.MessageEvent('message', {
        data: JSON.stringify({ type: 'pty_data', machineId: 'workbox', sessionId: 's-1', data: b64(text) }),
      }));
    });
    const deadline = Date.now() + 800;
    while (Date.now() < deadline && !host.textContent.includes(waitFor)) await tick();
  }

  /** 真手势：touchstart → 等过长按阈值 → touchend。第 row 行在 jsdom 里行高取默认 18、上边距 4。 */
  async function longPressRow(row) {
    const el = host.querySelector('.xterm').parentElement;
    const y = 4 + row * 18 + 9;
    const touch = { clientX: 20, clientY: y };
    const fire = (type, extra) => {
      const ev = new window.Event(type, { bubbles: true, cancelable: true });
      Object.assign(ev, extra);
      act(() => { el.dispatchEvent(ev); });
    };
    const list = (...touches) => Object.assign(touches, { item: i => touches[i] });
    fire('touchstart', { touches: list(touch), targetTouches: list(touch), changedTouches: list(touch) });
    await act(async () => { await new Promise(r => setTimeout(r, 650)); });
    fire('touchend', { touches: list(), targetTouches: list(), changedTouches: list(touch) });
  }

  /** execCommand 被调用那一刻，回退 textarea 里装的就是要复制的文本。 */
  let copied;
  beforeEach(() => {
    copied = [];
    document.execCommand = () => {
      copied.push(Array.from(document.querySelectorAll('textarea')).at(-1).value);
      return true;
    };
  });
  afterEach(() => { delete document.execCommand; });

  test('长按其中一行再点「复制命令」：粘出来是一行可执行命令（对照：长按本身只复制那一行）', async () => {
    mount();
    await feed(`${LINE1}\r\n${LINE2}\r\n`, 'authorized_keys');
    await longPressRow(1);
    expect(copied.at(-1)).toBe(LINE2);   // 长按松手复制的只是被选中的那一行，带缩进（bug 现场）
    click('复制命令');
    expect(copied.at(-1)).toBe(COMMAND);
    expect(host.textContent).toContain('已复制命令');
  });

  test('没有选中就点「复制命令」：给提示，不复制任何东西', async () => {
    mount();
    await feed(`${LINE1}\r\n${LINE2}\r\n`, 'authorized_keys');
    click('复制命令');
    expect(copied).toEqual([]);
    expect(host.textContent).toContain('先长按命令的任意一行');
  });
});

// ── 粘贴图片只能算一次（2026-09-22 线上 bug：粘一张图传两份、敲进两条路径）──
//
// 根因在 filesFromDataTransfer：items 和 files 两个来源都取，而 item.getAsFile()
// 每次调用都现造新 File，剪贴板图片的 lastModified 取造对象那一刻的时间，
// 于是「按 name|size|lastModified 去重」挡不住。这里从组件这一端把症状钉死。
describe('粘贴图片', () => {
  withLayout();
  /** 按真实浏览器的样子造剪贴板：items 与 files 各给一个**不同的** File 对象。 */
  function clipboardWithImage() {
    const make = (lastModified) => new File(
      [new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'image.png',
      { type: 'image/png', lastModified },
    );
    return {
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => make(1700000000001), webkitGetAsEntry: () => ({ isDirectory: false }) }],
      files: [make(1700000000007)],
    };
  }

  test('粘一张图只上传一次，终端里只出现一条路径', async () => {
    mount();
    const target = host.querySelector('.xterm').parentElement;
    const ev = new window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'clipboardData', { value: clipboardWithImage(), configurable: true });
    act(() => { target.dispatchEvent(ev); });

    const sent = () => ws.sent.filter(m => m.type === 'upload_file');
    await vi.waitFor(() => expect(sent()).not.toHaveLength(0), { timeout: 10_000 });   // 读文件要多久看机器忙不忙
    await new Promise(r => setTimeout(r, 50));
    const uploads = sent();
    expect(uploads).toHaveLength(1);           // ← 线上是 2

    act(() => {
      ws.dispatchEvent(new window.MessageEvent('message', {
        data: JSON.stringify({ type: 'file_uploaded', uploadId: uploads[0].uploadId, path: '/tmp/up/a.png' }),
      }));
    });
    expect(inputs().map(m => decode(m.data))).toEqual(['/tmp/up/a.png ']);
  });
});

// 「粘贴」是手机上把外部文本送进终端的唯一按钮（相册那个只管文件）。
// 它必然会在 HTTP 页面上被浏览器挡下来 —— 复制那次（2026-09-22）就是栽在「挡下来之后
// 一声不吭」，所以这里的重点是：挡下来时必须有一条用户能走通的路。
describe('粘贴', () => {
  const originalClipboard = Object.getOwnPropertyDescriptor(window.navigator, 'clipboard');

  function stubClipboard(value) {
    Object.defineProperty(window.navigator, 'clipboard', { value, configurable: true });
  }

  afterEach(() => {
    if (originalClipboard) Object.defineProperty(window.navigator, 'clipboard', originalClipboard);
    else delete window.navigator.clipboard;
  });

  const pastePanel = () => Array.from(host.querySelectorAll('textarea'))
    .find(t => t.getAttribute('aria-label') === '要粘贴到终端的内容');

  test('剪贴板读得到时，内容直接敲进终端', async () => {
    stubClipboard({ readText: async () => 'echo 粘过来的' });
    mount();
    click('粘贴');
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(inputs().map(m => decode(m.data))).toEqual(['echo 粘过来的']);
    expect(pastePanel()).toBeFalsy();     // 顺利读到就不该弹面板
  });

  test('多行剪贴板按粘贴发（bracketed paste），不是每行一次回车', async () => {
    stubClipboard({ readText: async () => 'line1\nline2' });
    mount();
    await act(async () => {
      ws.dispatchEvent(new window.MessageEvent('message', {
        data: JSON.stringify({ type: 'pty_data', machineId: 'workbox', sessionId: 's-1', data: b64('\x1b[?2004h') }),
      }));
      await new Promise(r => setTimeout(r, 50));
    });
    click('粘贴');
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(inputs().map(m => decode(m.data))).toEqual(['\x1b[200~line1\rline2\x1b[201~']);
  });

  test('手动粘贴框里的多行内容同样按粘贴发', () => {
    stubClipboard(undefined);
    mount();
    click('粘贴');
    const ta = pastePanel();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    act(() => {
      setter.call(ta, 'a\nb');
      ta.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    click('发送到终端');
    // 裸 shell 没开 bracketed paste：换行转成回车
    expect(inputs().map(m => decode(m.data))).toEqual(['a\rb']);
  });

  test('HTTP 页面上根本没有 clipboard 接口 → 弹手动粘贴框，而不是静默失败', () => {
    stubClipboard(undefined);
    mount();
    click('粘贴');
    expect(pastePanel()).toBeTruthy();
    expect(host.textContent).toContain('浏览器不让网页读剪贴板');
  });

  test('接口在但被浏览器拒绝 → 同样兜到手动粘贴框', async () => {
    stubClipboard({ readText: async () => { throw new Error('denied'); } });
    mount();
    click('粘贴');
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(pastePanel()).toBeTruthy();
  });

  test('手动框里输入后点「发送到终端」，内容真的发出去', async () => {
    stubClipboard(undefined);
    mount();
    click('粘贴');

    const ta = pastePanel();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    act(() => {
      setter.call(ta, 'git status');
      ta.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    click('发送到终端');

    expect(inputs().map(m => decode(m.data))).toEqual(['git status']);
    expect(pastePanel()).toBeFalsy();     // 发完面板要收起来
  });

  test('手动框空着时「发送到终端」点不动（别往终端里发个空回车）', () => {
    stubClipboard(undefined);
    mount();
    click('粘贴');
    expect(byText('发送到终端').disabled).toBe(true);
  });

  test('断线发送手动粘贴保留草稿，连上后可再次发送', () => {
    stubClipboard(undefined);
    mount();
    click('粘贴');
    const input = pastePanel();
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, 'meeting notes');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    ws.readyState = WebSocket.CLOSED;
    mount({ connected: false });
    click('发送到终端');
    expect(pastePanel()?.value).toBe('meeting notes');
    expect(host.textContent).toContain('还没连上服务器，稍后再试');
    expect(inputs()).toEqual([]);
    ws.readyState = WebSocket.OPEN;
    mount({ connected: true });
    click('发送到终端');
    expect(inputs().map(m => decode(m.data))).toEqual(['meeting notes']);
    expect(pastePanel()).toBeFalsy();
  });

  test('粘贴框是个对话框：焦点进输入框，Esc 和返回键都能关，关掉后不把焦点还给输入框（会顶出键盘）', () => {
    stubClipboard(undefined);
    mount();
    const composer = host.querySelector('textarea[aria-label="终端输入框"]');
    const dialog = () => host.querySelector('[role="dialog"][aria-modal="true"]');
    for (const close of [
      () => document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
      () => closeTop(),
    ]) {
      act(() => composer.focus());   // 键盘收起了，焦点还在
      click('粘贴');
      expect(dialog().getAttribute('aria-label')).toBe('浏览器不让网页读剪贴板');
      expect(document.activeElement).toBe(pastePanel());
      act(() => { close(); });
      expect(dialog()).toBeNull();
      expect(document.activeElement).toBe(document.body);
    }
  });

  test('粘贴框开着时切到别的会话：面板收起、不占返回键，切回来草稿还在', () => {
    stubClipboard(undefined);
    mount();
    click('粘贴');
    act(() => {
      Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(pastePanel(), 'draft');
      pastePanel().dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    mount({ visible: false });
    expect(pastePanel()).toBeUndefined();
    expect(depth()).toBe(0);
    mount({ visible: true });
    expect(pastePanel().value).toBe('draft');
  });

  test('「取消」只关面板，什么都不发', () => {
    stubClipboard(undefined);
    mount();
    click('粘贴');
    click('取消');
    expect(pastePanel()).toBeFalsy();
    expect(inputs()).toEqual([]);
  });

  test('剪贴板是空的：给一句提示，不往终端发空内容', async () => {
    stubClipboard({ readText: async () => '' });
    mount();
    click('粘贴');
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(inputs()).toEqual([]);
    expect(host.textContent).toContain('剪贴板是空的');
  });

  test('剪贴板异步读取期间卸载终端：返回后不抛异常且不再发输入', async () => {
    let resolveRead;
    stubClipboard({ readText: () => new Promise(resolve => { resolveRead = resolve; }) });
    const rejections = [];
    const onRejection = (reason) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
      mount();
      click('粘贴');
      act(() => root.unmount());
      root = createRoot(host);
      await act(async () => {
        resolveRead('after unmount');
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(rejections).toEqual([]);
      expect(inputs()).toEqual([]);
    } finally {
      process.off('unhandledRejection', onRejection);
    }
  });
});

describe('隐藏标签可见性同步', () => {
  test('visible=false 时后台 pty_data 不触发 requestAnimationFrame，切回可见时立刻刷写', () => {
    const origRaf = globalThis.requestAnimationFrame;
    const origCancelRaf = globalThis.cancelAnimationFrame;
    let rafCalls = 0;
    globalThis.requestAnimationFrame = () => ++rafCalls;
    globalThis.cancelAnimationFrame = () => {};
    try {
      mount({ visible: false });
      rafCalls = 0;
      act(() => {
        ws.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({ type: 'pty_data', machineId: 'workbox', sessionId: 's-1', data: b64('bg-output\r\n') }),
        }));
      });
      expect(rafCalls).toBe(0);

      // 切回可见后再收到输出，应恢复按帧调度
      mount({ visible: true });
      act(() => {
        ws.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({ type: 'pty_data', machineId: 'workbox', sessionId: 's-1', data: b64('fg-output\r\n') }),
        }));
      });
      expect(rafCalls).toBeGreaterThan(0);
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCancelRaf;
    }
  });
});

describe('斜杠命令', () => {
  test('/clear 与桌面版同一条通路：先 Ctrl+C，再命令 + 回车', async () => {
    mount();
    click('/clear');
    expect(inputs().map(m => decode(m.data))).toEqual(['\x03']);
    await act(async () => { await new Promise(r => setTimeout(r, 120)); });
    expect(inputs().map(m => decode(m.data))).toEqual(['\x03', '/clear\r']);
  });

  test('给 Codex 的命令先发 Esc，命令和「继续」都按粘贴发', async () => {
    mount({ harness: 'codex' });
    click('/clear');
    await act(async () => { await new Promise(r => setTimeout(r, 120)); });
    click('继续');
    expect(inputs().map(m => decode(m.data))).toEqual(['\x1b', EMPTY_BOX + '\x1b[200~/clear\x1b[201~\r', '\x1b[200~继续\x1b[201~\r']);
  });
});

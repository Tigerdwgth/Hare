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
import { LatestDocs } from '../src/docs/latest-docs';
import { deliver } from '../src/native/share';
import { FOCUS_TERMINAL_EVENT } from '../src/terminal-input';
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

function mount(props = {}, docs = undefined) {
  act(() => {
    root.render(
      <LatestDocs value={docs ?? (() => null)}>
        <MobileTerminal
          machineId="workbox" sessionId="s-1" ws={ws}
          command={['claude']} cwd="/work" visible
          {...props}
        />
      </LatestDocs>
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
    expect([picker.accept, picker.multiple]).toEqual(['', true]);   // 写了 image/* 就选不了别的文件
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

/** 选文件、拖拽、剪贴板里的那一份 */
const shot = (name = 'shot.png') => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, { type: 'image/png' });
const pick = (...files) => {
  const picker = host.querySelector('input[type="file"]');
  Object.defineProperty(picker, 'files', { value: files, configurable: true });
  return act(async () => { picker.dispatchEvent(new window.Event('change', { bubbles: true })); });
};
const uploads = () => ws.sent.filter(m => m.type === 'upload_file');
const uploaded = (upload, answer) => act(() => {
  ws.dispatchEvent(new window.MessageEvent('message', { data: JSON.stringify({ type: 'file_uploaded', uploadId: upload.uploadId, ...answer }) }));
});
/** 异步读来的东西画出来了 */
const settled = check => vi.waitFor(async () => { await act(async () => { await new Promise(r => setTimeout(r)); }); check(); });
/** 读文件是异步的（FileReader），等它发出去 */
const sentUploads = (count) => act(async () => { await vi.waitFor(() => expect(uploads()).toHaveLength(count), { timeout: 10_000 }); });
/** 输入框上方的卡片：名字、到哪一步了 */
const cards = () => [...host.querySelectorAll('[role=listitem][data-status]')].map(card => [card.children[1].firstElementChild.textContent, card.dataset.status]);
const box = () => host.querySelector('textarea[aria-label="终端输入框"]');
const write = text => act(() => { box().value = text; box().dispatchEvent(new window.Event('input', { bubbles: true })); });
const typed = () => inputs().map(m => decode(m.data));
const goDirect = () => act(() => host.querySelector('[role=switch]').click());
/** 一次真的 paste / drop */
async function give(target, type, { files = [], items = files.map(file => ({ kind: 'file', type: file.type, getAsFile: () => file })), texts = {} }) {
  const ev = new window.Event(type, { bubbles: true, cancelable: true });
  const transfer = { files, items, types: [...files.length ? ['Files'] : [], ...Object.keys(texts)], getData: kind => texts[kind] ?? '' };
  Object.defineProperty(ev, type === 'paste' ? 'clipboardData' : 'dataTransfer', { value: transfer });
  await act(async () => { target.dispatchEvent(ev); });
  return ev;
}

describe('选来的图片和文件先挂成卡片，和文字一起发', () => {
  withLayout();
  test('选中就有卡片，传完不往终端里敲；框里没字时发送键也亮着，按它，路径和字一起发，卡片清空', async () => {
    mount();
    await pick(shot('IMG_0042.PNG'));
    expect(cards()).toEqual([['IMG_0042.PNG', 'uploading']]);
    await sentUploads(1);
    expect(uploads()[0]).toMatchObject({ name: 'IMG_0042.PNG', machineId: 'workbox', sessionId: 's-1' });
    expect(uploads()[0].data.length).toBeGreaterThan(0);
    uploaded(uploads()[0], { path: '/home/kai/.hare/uploads/20260921/IMG_0042.PNG' });
    expect([cards(), typed()]).toEqual([[['IMG_0042.PNG', 'ready']], []]);
    expect(host.querySelector('.mobile-send.has-text')).toBeTruthy();
    write('看一下这张');
    click(SEND);
    expect(typed()).toEqual(['/home/kai/.hare/uploads/20260921/IMG_0042.PNG 看一下这张', '\r']);
    expect([cards(), box().value, !!host.querySelector('.mobile-send.has-text')]).toEqual([[], '', false]);
  });

  test('还在传就按发送：什么都不发，字留着，说一句', async () => {
    mount();
    await pick(shot());
    write('看一下');
    click(SEND);
    expect([typed(), box().value]).toEqual([[], '看一下']);
    expect(host.querySelector('[data-composer-notice]').textContent).toBe('上传中，传完再按回车');
  });

  // 选图时页面被系统相册切到后台，ws 常在这段时间里重连。拿旧连接 send 会被浏览器静默丢掉
  test('读文件期间 ws 重连了：上传走新连接，回执从新连接回来', async () => {
    mount();
    await pick(shot('a.png'), shot('b.png'));
    const oldWs = ws;
    oldWs.readyState = 3;   // WebSocket.CLOSED
    ws = fakeWs();
    mount();
    await sentUploads(2);
    expect(oldWs.sent.filter(m => m.type === 'upload_file')).toEqual([]);
    expect(uploads().map(u => u.name)).toEqual(['a.png', 'b.png']);
    uploaded(uploads()[0], { path: '/up/a.png' });
    expect(cards()).toEqual([['a.png', 'ready'], ['b.png', 'uploading']]);
  });

  describe('刚拍完照回来，连接正在重连', () => {
    const advance = (ms) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    beforeEach(() => { vi.useFakeTimers(); ws.readyState = 3; });
    afterEach(() => { vi.useRealTimers(); });

    test('先等着，连上就传', async () => {
      mount({ connected: false });
      await pick(shot('a.png'), shot('b.png'));
      await advance(9000);
      ws = fakeWs();
      ws.readyState = 0;
      mount({ connected: false });
      await advance(1000);
      expect([uploads(), cards()]).toEqual([[], [['a.png', 'uploading'], ['b.png', 'uploading']]]);
      ws.readyState = 1;
      await act(async () => { ws.dispatchEvent(new window.Event('open')); });
      mount({ connected: true });
      await advance(100);
      expect(uploads().map(u => u.name)).toEqual(['a.png', 'b.png']);
    });

    test('15 秒还没连上就报没传；这一批一起到点，不是一个一个再等 15 秒；之后连上不自己再传，点「重试」才传', async () => {
      mount({ connected: false });
      await pick(shot('a.png'), shot('b.png'), shot('c.png'));
      await advance(14_900);
      expect(cards().map(([, status]) => status)).toEqual(['uploading', 'uploading', 'uploading']);
      await advance(200);
      expect(cards().map(([, status]) => status)).toEqual(['error', 'error', 'error']);
      expect(host.textContent).toContain('失败：未连接到服务器');
      ws = fakeWs();
      mount({ connected: true });
      await advance(1000);
      expect(uploads()).toEqual([]);
      act(() => host.querySelector('button[aria-label="重试 c.png"]').click());
      await advance(100);
      expect(uploads().map(u => u.name)).toEqual(['c.png']);
    });
  });

  // 回执只会从发出请求的那条连接回来；那条连接一关就再也等不到了，要当场说出来（upload-transport.ts）
  test('发出去之后、回执之前连接断了：卡片说没等到回执，新连接上迟到的同号回执不算', async () => {
    mount();
    await pick(shot('d.png'));
    await sentUploads(1);
    const [upload] = uploads(), oldWs = ws;
    act(() => {
      oldWs.readyState = 3;
      oldWs.dispatchEvent(new window.Event('close'));
    });
    expect(cards()).toEqual([['d.png', 'error']]);
    expect(host.textContent).toContain('失败：连接中断，无法确认上传结果');
    ws = fakeWs();
    mount();
    uploaded(upload, { path: '/up/d.png' });
    expect([cards(), typed()]).toEqual([[['d.png', 'error']], []]);
  });

  test('会话改了名：没传完的接着传，传完的还在', async () => {
    const drafts = createDraftStore();
    mount({ drafts });
    await pick(shot('a.png'), shot('b.png'));
    await sentUploads(2);
    uploaded(uploads()[0], { path: '/up/a.png' });
    drafts.open.set('workbox::s-2', drafts.open.get('workbox::s-1'));
    act(() => root.render(null));
    ws.sent = [];
    mount({ drafts, sessionId: 's-2' });
    await sentUploads(1);
    expect([cards(), uploads()[0].name, uploads()[0].sessionId]).toEqual([[['a.png', 'ready'], ['b.png', 'uploading']], 'b.png', 's-2']);
  });

  test('没送到的一行，到正在打拼音时点了发送才放回框里：它的卡片也跟着回来', async () => {
    mount();
    await pick(shot('a.png'));
    await sentUploads(1);
    uploaded(uploads()[0], { path: '/up/a.png' });
    write('看图');
    click(SEND);
    const { requestId } = inputs().at(-1);
    act(() => { box().dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true })); });
    write('下一句');
    await act(async () => { ws.dispatchEvent(new window.MessageEvent('message', { data: JSON.stringify({ type: 'terminal_input_lost', requestId }) })); });
    ws.sent.length = 0;
    click(SEND);
    expect([typed(), box().value, cards()]).toEqual([['下一句', '\r'], '看图', [['a.png', 'ready']]]);
  });

  test('点卡片放大看，返回键关掉；键盘本来没开，关掉之后也不弹', async () => {
    mount();
    await pick(shot());
    const layers = depth();
    act(() => host.querySelector('button[aria-label="预览 shot.png"]').click());
    expect(document.querySelector('[role=dialog][aria-label="预览 shot.png"] img')).toBeTruthy();
    expect(depth()).toBe(layers + 1);
    act(() => { closeTop(); });
    expect([document.querySelector('[role=dialog]'), depth(), document.activeElement === box()]).toEqual([null, layers, false]);
  });
});

describe('粘贴和拖入', () => {
  withLayout();
  const screen = () => host.querySelector('.xterm').parentElement;

  // 2026-09-22 线上 bug：粘一张图传两份。items 和 files 两个来源都取，而 item.getAsFile() 每次都现造新 File，
  // 剪贴板图片的 lastModified 取造对象那一刻的时间，「按 name|size|lastModified 去重」挡不住
  test.each(['输入框', '终端'])('粘一张图到%s：一张卡片，只上传一次', async (where) => {
    mount();
    const make = lastModified => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'image.png', { type: 'image/png', lastModified });
    const ev = await give(where === '终端' ? screen() : box(), 'paste', {
      files: [make(1700000000007)],
      items: [{ kind: 'file', type: 'image/png', getAsFile: () => make(1700000000001), webkitGetAsEntry: () => ({ isDirectory: false }) }],
    });
    expect(ev.defaultPrevented).toBe(true);
    await sentUploads(1);
    await new Promise(r => setTimeout(r, 50));
    expect([uploads().length, cards().length, typed()]).toEqual([1, 1, []]);
  });

  test('往输入框里粘文字归浏览器自己', async () => {
    mount();
    const ev = await give(box(), 'paste', { texts: { 'text/plain': 'hello' } });
    expect([ev.defaultPrevented, cards()]).toEqual([false, []]);
  });

  test('从表格、网页里复制的一段，剪贴板里还有它的一张图：粘的是文字，归浏览器自己。复制来的图片和文件仍是卡片', async () => {
    mount();
    const texts = { 'text/plain': 'a\tb', 'text/html': '<table><tr><td>a<td>b</table>' };
    const ev = await give(box(), 'paste', { files: [shot('image.png')], texts });
    expect([ev.defaultPrevented, cards()]).toEqual([false, []]);
    await give(box(), 'paste', { files: [shot('image.png')], texts: { 'text/plain': '', 'text/html': '<img src="https://example.com/a.png">' } });
    await give(box(), 'paste', { files: [shot('chart.png')], texts: { 'text/plain': 'chart.png' } });
    await give(box(), 'paste', { files: [shot('plan.png')], texts });
    expect(cards().map(([name]) => name.replace(/\d+/g, 'n'))).toEqual(['pasted-n-n.png', 'chart.png', 'plan.png']);
  });

  test('从旁边的 app 拖来：文件挂成卡片；文字、链接放进输入框，接在光标处，不发送，也不抢焦点', async () => {
    mount();
    await give(screen(), 'drop', { files: [shot('chart.png')] });
    expect(cards()).toEqual([['chart.png', 'uploading']]);
    write('看一下 ');
    await give(screen(), 'drop', { texts: { 'text/plain': 'line 1\nline 2 ' } });
    await give(screen(), 'drop', { texts: { 'text/uri-list': 'https://example.com/a' } });
    expect([box().value, typed(), document.activeElement === box()]).toEqual(['看一下 line 1\nline 2 https://example.com/a', [], false]);
  });
});

// 按键怎么到这里来，见 tests/tablet-keyboard-browser.test.mts
describe('平板接着键盘：键盘不在输入框里时按下的那个字', () => {
  withLayout();
  const press = key => act(() => { window.dispatchEvent(new CustomEvent(FOCUS_TERMINAL_EVENT, { detail: { machineId: 'workbox', sessionId: 's-1', key } })); });

  test('进输入框，光标也在那里；第一个字是 / 时照样弹出菜单', () => {
    mount({ harness: 'claude', supportsSkills: true });
    press('看');
    press('图');
    expect([box().value, document.activeElement === box(), typed()]).toEqual(['看图', true, []]);
    write('');
    press('/');
    expect([box().value, box().getAttribute('aria-controls') !== null]).toEqual(['/', true]);
  });

  test('直连时进终端', () => {
    mount();
    goDirect();
    press('y');
    expect([typed(), box().value, document.activeElement.className]).toEqual([['y'], '', 'xterm-helper-textarea']);
  });
});

describe('直连模式：人在终端里打字，选来的文件把路径敲进终端', () => {
  withLayout();
  test('传完敲进去，不发回车，没有卡片；拖来的文字还是进输入框', async () => {
    mount();
    goDirect();
    await pick(shot('a.png'));
    await sentUploads(1);
    expect(host.textContent).toContain('上传中 a.png');
    uploaded(uploads()[0], { path: '/up/a b.png' });
    expect([typed(), cards()]).toEqual([["'/up/a b.png' "], []]);
    await give(host.querySelector('.xterm').parentElement, 'drop', { texts: { 'text/plain': 'rm -rf build\n' } });
    expect([typed().length, box().value]).toEqual([1, 'rm -rf build\n']);
  });

  test('没连上：先说连上就传，15 秒还没连上就说没传', async () => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    mount();
    goDirect();
    ws.readyState = 3;
    mount({ connected: false });
    await pick(shot('a.png'));
    expect(host.textContent).toContain('连上之后就传 a.png');
    await act(async () => { await vi.advanceTimersByTimeAsync(15_100); });
    expect(host.textContent).toContain('没传上去：未连接到服务器（a.png）');
  });

  test('等着自己的回执时，别人发起的上传回执不会被当成自己的', async () => {
    mount();
    goDirect();
    await pick(shot('a.png'));
    await sentUploads(1);
    uploaded({ uploadId: 'someone-else' }, { path: '/tmp/x.png' });
    expect(typed()).toEqual([]);
    uploaded(uploads()[0], { path: '/up/a.png' });
    expect(typed()).toEqual(['/up/a.png ']);
  });

  test('从别的 app 分享来的文件总是成为卡片：直连就此关掉，不然卡片要让着正在打的字、看不见', async () => {
    const drafts = createDraftStore();
    mount({ drafts });
    goDirect();
    await act(async () => { deliver(draftOf(drafts, 'workbox', 's-1'), { text: '看这段', files: [] }); });
    expect([box().value, host.querySelector('[role=switch]').ariaChecked]).toEqual(['看这段', 'true']);
    await act(async () => { deliver(draftOf(drafts, 'workbox', 's-1'), { text: '', files: [shot('a.png')] }); });
    expect([cards(), host.querySelector('[role=switch]').ariaChecked]).toEqual([[['a.png', 'uploading']], 'false']);
  });
});

describe('⌨ 直连模式', () => {
  // 禁用的拿不到焦点：手指点终端不弹键盘，鼠标点终端光标留在输入框里（tests/tablet-keyboard-browser.test.mts）
  test('xterm 的隐藏 textarea 平时是禁用的；打开直连才能往里打字，再点一次又关掉', () => {
    mount();
    const ta = host.querySelector('.xterm-helper-textarea'), state = () => [ta.disabled, document.activeElement === ta];
    const toggle = () => act(() => host.querySelector('[role=switch]').click());
    expect(state()).toEqual([true, false]);
    toggle();
    expect(state()).toEqual([false, true]);
    toggle();
    expect(state()).toEqual([true, false]);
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
  const ROW = 18;   // jsdom 量不出一格多大，MobileTerminal 按 8 × 18 算
  /** @returns 抬起手指的那个事件 */
  function tapAt(x, y) {
    const touch = { clientX: x, clientY: y }, list = (...touches) => Object.assign(touches, { item: i => touches[i] });
    let event;
    for (const type of ['touchstart', 'touchend']) {
      const down = type === 'touchstart' ? list(touch) : list();
      event = Object.assign(new window.Event(type, { bubbles: true, cancelable: true }), { touches: down, targetTouches: down, changedTouches: list(touch) });
      act(() => { host.querySelector('.xterm').parentElement.dispatchEvent(event); });
    }
    return event;
  }
  test('最后一行下面还有一点不够一行的空：点在那里算最后一行，只算一下', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    onTestFinished(() => open.mockRestore());
    mount();
    const { rows } = await vi.waitFor(() => { const sent = ws.sent.find(m => m.type === 'open_terminal'); expect(sent).toBeTruthy(); return sent; });
    await act(async () => {
      ws.dispatchEvent(new window.MessageEvent('message', {
        data: JSON.stringify({ type: 'pty_data', machineId: 'workbox', sessionId: 's-1', data: b64('\r\n'.repeat(rows - 1) + 'https://example.com/plan') }),
      }));
    });
    await settled(() => expect(host.textContent).toContain('example.com/plan'));
    tapAt(20, (rows - 1) * ROW + 5);
    expect(open).toHaveBeenCalledTimes(1);
    // xterm 只拦画面里的触摸；这里不拦的话，浏览器再补一份鼠标事件，程序又收到一下
    expect(tapAt(20, rows * ROW + 5).defaultPrevented).toBe(true);
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenLastCalledWith('https://example.com/plan', '_blank', 'noopener,noreferrer');
  });

  test('像文件名的词要问过开发机才知道点的是不是文件；等它的时候会话已经切走了，报给程序的还是点的那一格', async () => {
    let answer;
    const docs = { features: ['show/1'], machines: [{ machineId: 'workbox', capabilities: ['show/1'] }], client: { probeShow: () => new Promise(resolve => { answer = resolve; }) } };
    mount({}, () => docs);
    await vi.waitFor(() => expect(ws.sent.find(m => m.type === 'open_terminal')).toBeTruthy());
    await act(async () => {
      ws.dispatchEvent(new window.MessageEvent('message', {
        data: JSON.stringify({ type: 'pty_data', machineId: 'workbox', sessionId: 's-1', data: b64('\x1b[?1000h\x1b[?1006h\r\nsee plan.md') }),
      }));
    });
    await settled(() => expect(host.textContent).toContain('plan.md'));
    const screen = host.querySelector('.xterm-screen');
    screen.getBoundingClientRect = () => ({ left: 304, top: 64 });
    tapAt(304 + 5 * 8 + 4, 64 + ROW + 5);
    screen.getBoundingClientRect = () => ({ left: 0, top: 0 });
    mount({ visible: false }, () => docs);
    await act(async () => { answer(null); });
    expect(typed()).toEqual(['\x1b[<0;6;2M\x1b[<0;6;2m']);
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

// 「粘贴」是手机上把剪贴板里的东西送进来的唯一按钮。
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

  test('剪贴板里是一张图片：挂成卡片；同时有文字（从表格里复制的）就是文字', async () => {
    const item = blobs => ({ types: Object.keys(blobs), getType: async type => blobs[type] });
    const picture = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' });
    stubClipboard({ readText: async () => '', read: async () => [item({ 'text/html': new Blob(['<img>']), 'image/png': picture })] });
    mount();
    click('粘贴');
    await settled(() => expect(cards()).toHaveLength(1));
    expect(cards()[0][0]).toMatch(/^pasted-\d{8}-\d{6}\.png$/);
    expect(typed()).toEqual([]);
    stubClipboard({ readText: async () => '', read: async () => [item({ 'text/plain': new Blob(['1\t2']), 'image/png': picture })] });
    click('粘贴');
    await settled(() => expect(typed()).toEqual(['1\t2']));
    expect(cards()).toHaveLength(1);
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

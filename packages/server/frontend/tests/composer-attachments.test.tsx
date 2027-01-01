// 往输入框里粘贴 / 拖入图片与文档：先挂成附件给人检查，回车时路径和文字一起发。
//
// 挂真 TerminalPanel，派发真的 paste / drop / keydown 事件，用真 EventTarget 当 ws（同 terminal-panel-desktop）。
// 文件是真的 File 对象，上传内容经真的 FileReader 读出来；断言落在「发出去的 ws 消息」和「画出来的卡片」上。
// 缩略图的对象 URL 用的是宿主（jsdom / Node）真实的 URL.createObjectURL，这里只用 spyOn 旁听它，不替换。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import type { MockInstance } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import TerminalPanel from '../src/TerminalPanel.jsx';
import {
  attachmentKind, formatSize, readTextPreview, composeLineWithAttachments,
} from '../src/composer-attachments';
import type { ComposerAttachment } from '../src/composer-attachments';
import { $, $$, must } from './support/dom';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** 发给开发机的一条消息（只读这几个字段做断言） */
interface SentMessage {
  type: string;
  machineId?: string;
  sessionId?: string;
  uploadId?: string;
  name?: string;
  data?: string;
}

/** TerminalPanel 当 WebSocket 用的那一面：readyState + send + 收消息 / 关闭的事件 */
type TestWs = EventTarget & { readyState: number; sent: SentMessage[]; send: (raw: string) => void };

function fakeWs(): TestWs {
  const sent: SentMessage[] = [];
  const socket: TestWs = Object.assign(new window.EventTarget(), {
    readyState: 1,
    sent,
    // 和浏览器一样：CLOSING / CLOSED 的连接上 send 静默丢弃
    send: (raw: string) => { if (socket.readyState === 1) sent.push(JSON.parse(raw) as SentMessage); },
  });
  return socket;
}
/** 连接断了：和浏览器一样先变 CLOSED，再派发 close */
function drop(socket: TestWs) {
  act(() => {
    socket.readyState = 3;
    socket.dispatchEvent(new window.Event('close'));
  });
}
const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
// 1x1 透明 PNG
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const pngFile = (name = 'shot.png') => new File([Uint8Array.from(atob(PNG_B64), c => c.charCodeAt(0))], name, { type: 'image/png' });

let host: HTMLDivElement; let root: Root; let ws: TestWs; let mounted: boolean;
let created: MockInstance<typeof URL.createObjectURL>; let revoked: MockInstance<typeof URL.revokeObjectURL>;
/** 挂上（或换一条连接重新渲染）终端面板 */
function renderPanel(socket: TestWs, visible = true) {
  ws = socket;
  // cwd、style 不给（与改 TS 前的用例一致）；TerminalPanel 是 JS 组件，memo 之后推断出的 props 里它们是必填，这里显式写 undefined
  act(() => { root.render(<TerminalPanel machineId="workbox" sessionId="s-1" ws={socket} command={['claude']} cwd={undefined} style={undefined} visible={visible} />); });
}
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  mounted = true;
  created = vi.spyOn(URL, 'createObjectURL');
  revoked = vi.spyOn(URL, 'revokeObjectURL');
  renderPanel(fakeWs());
});
afterEach(() => {
  if (mounted) act(() => root.unmount());
  host.remove();
  sessionStorage.clear();   // 没得到确认的行留在这里
  vi.restoreAllMocks();
});
/** 建过、还没释放的对象 URL */
const liveObjectUrls = () => created.mock.results.map(r => r.value as string).filter(u => !revoked.mock.calls.some(c => c[0] === u));

const input = () => $(host, 'textarea[aria-label="终端输入框"]', HTMLTextAreaElement);
const inputs = () => ws.sent.filter(m => m.type === 'terminal_input').map(m => m.data);
const uploads = () => ws.sent.filter(m => m.type === 'upload_file');
const cards = () => $$(host, '[aria-label="待发送的附件"] [role="listitem"]');
const card = (i: number) => must(cards()[i], `第 ${i + 1} 张附件卡片`);
const tray = () => host.querySelector('[aria-label="待发送的附件"]');

function transfer(files: File[]) {
  return { files, items: files.map(f => ({ kind: 'file', type: f.type, getAsFile: () => f })), types: ['Files'], getData: () => '' };
}
/** 往输入框派发一次真的 paste / drop 事件，等文件读完、upload_file 发出去 */
async function give(type: 'paste' | 'drop', files: File[], expected = uploads().length + files.length) {
  const ev = new window.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, type === 'paste' ? 'clipboardData' : 'dataTransfer', { value: transfer(files) });
  await act(async () => {
    input().dispatchEvent(ev);
    await vi.waitFor(() => expect(uploads().length).toBe(expected), { timeout: 2000 });
  });
  return ev;
}
function uploaded(upload: SentMessage | undefined, fields: { path?: string; error?: string; code?: string }) {
  const { uploadId } = must(upload, 'upload_file 消息');
  act(() => {
    ws.dispatchEvent(new window.MessageEvent('message', { data: JSON.stringify({
      type: 'file_uploaded', machineId: 'workbox', sessionId: 's-1', uploadId, ...fields,
    }) }));
  });
}
const pressEnter = () => act(() => {
  input().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
});
/** 在当前有焦点的元素上按键（真实键盘事件只会派发给它） */
const keyOnFocused = (init: KeyboardEventInit) => {
  const ev = new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
  act(() => { must(document.activeElement, '有焦点的元素').dispatchEvent(ev); });
  return ev;
};
/** 只派发 paste、不等读文件：断言「贴进来的那一刻」 */
function pasteNow(files: File[]) {
  const ev = new window.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'clipboardData', { value: transfer(files) });
  act(() => { input().dispatchEvent(ev); });
}
const waitUploads = (n: number) => act(async () => { await vi.waitFor(() => expect(uploads().length).toBe(n), { timeout: 2000 }); });
/** 等排在上传队列里的那几步走完（act 里排下的状态更新要等 act 结束才落到 DOM 上，所以等完再断言） */
const flush = () => act(() => new Promise<void>(resolve => { setTimeout(resolve, 50); }));
const click = (el: Element) => act(() => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });

describe('输入框粘贴图片', () => {
  test('粘贴后出现带缩略图的卡片；传完不往终端敲路径；回车时路径 + 文字一起发，卡片清空', async () => {
    const ev = await give('paste', [pngFile()]);
    expect(ev.defaultPrevented).toBe(true);
    expect(uploads()[0]).toMatchObject({ machineId: 'workbox', sessionId: 's-1', name: 'shot.png', data: PNG_B64 });

    expect(cards().length).toBe(1);
    expect(card(0).dataset.status).toBe('uploading');
    expect(card(0).textContent).toContain('shot.png');
    // 缩略图是原文件的对象 URL，不是那份 base64（见 composer-attachments.ts 的 file 字段）
    expect($(card(0), 'img').getAttribute('src')).toMatch(/^blob:/);

    uploaded(uploads()[0], { path: '/home/kai/.hare/uploads/2026-11-29/shot.png' });
    expect(card(0).dataset.status).toBe('ready');
    expect(inputs()).toEqual([]);            // 路径没有被直接敲进终端

    input().value = '看看这张图';
    pressEnter();
    expect(inputs()).toEqual([b64('/home/kai/.hare/uploads/2026-11-29/shot.png 看看这张图'), b64('\r')]);
    expect(tray()).toBeNull();
    expect(input().value).toBe('');
  });

  test('只有附件、框里没字：回车只发路径 + 回车', async () => {
    await give('paste', [pngFile()]);
    uploaded(uploads()[0], { path: '/home/kai/.hare/uploads/a b.png' });
    pressEnter();
    expect(inputs()).toEqual([b64("'/home/kai/.hare/uploads/a b.png'"), b64('\r')]);   // 带空格的路径加了引号
  });

  test('还在上传时按回车：什么都不发，字留在框里，提示等传完', async () => {
    await give('paste', [pngFile()]);
    input().value = '先别发';
    pressEnter();
    expect(inputs()).toEqual([]);
    expect(input().value).toBe('先别发');
    expect(host.textContent).toContain('上传中，传完再按回车');
    uploaded(uploads()[0], { path: '/up/shot.png' });
    renderPanel(ws, false);   // 换到别的会话，再换回来
    renderPanel(ws);
    expect(card(0).dataset.status).toBe('ready');
    pressEnter();
    expect(inputs()).toEqual([b64('/up/shot.png 先别发'), b64('\r')]);
  });

  test('点缩略图放大检查，Esc 关掉；点 ✕ 移除后回车不带它的路径', async () => {
    await give('paste', [pngFile('one.png'), pngFile('two.png')]);
    uploaded(uploads()[0], { path: '/up/one.png' });
    uploaded(uploads()[1], { path: '/up/two.png' });

    click($(host, 'button[aria-label="预览 one.png"]'));
    const dialog = $(document.body, '[role="dialog"][aria-label="预览 one.png"]');
    expect($(dialog, 'img').getAttribute('src')).toMatch(/^blob:/);
    keyOnFocused({ key: 'Escape' });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(inputs()).toEqual([]);            // 关预览的 Esc 没有漏给终端

    click($(host, 'button[aria-label="移除 one.png"]'));
    expect(cards().map(c => (c.textContent ?? '').includes('two.png'))).toEqual([true]);
    pressEnter();
    expect(inputs()).toEqual([b64('/up/two.png'), b64('\r')]);
  });

  test('上传失败：卡片标红并写明原因；回车什么都不发并说为什么，移除之后才发', async () => {
    await give('paste', [pngFile()]);
    uploaded(uploads()[0], { error: '超过大小上限' });
    expect(card(0).dataset.status).toBe('error');
    expect(card(0).textContent).toContain('失败：超过大小上限');
    expect(card(0).querySelector('button[aria-label^="重试"]')).toBeNull();   // 再传也一样
    input().value = 'hi';
    pressEnter();
    expect([inputs(), input().value, cards().length]).toEqual([[], 'hi', 1]);
    expect($(host, '[data-composer-notice]').textContent).toBe('有文件没传上去，重试或移除后再发');
    click($(host, 'button[aria-label="移除 shot.png"]'));
    pressEnter();
    expect(inputs()).toEqual([b64('hi'), b64('\r')]);
  });

  test('开发机不在线没传上：有「重试」，再传一次就好', async () => {
    await give('paste', [pngFile()]);
    uploaded(uploads()[0], { error: 'Machine unavailable', code: 'machine_unavailable' });
    expect(card(0).textContent).toContain('开发机不在线');
    click($(card(0), 'button[aria-label="重试 shot.png"]'));
    await waitUploads(2);
    uploaded(uploads()[1], { path: '/up/shot.png' });
    pressEnter();
    expect(inputs()).toEqual([b64('/up/shot.png'), b64('\r')]);
  });

  test('上传途中被移除的附件：回执到了也不复活、不敲路径', async () => {
    await give('paste', [pngFile()]);
    click($(host, 'button[aria-label="移除 shot.png"]'));
    uploaded(uploads()[0], { path: '/up/shot.png' });
    expect(tray()).toBeNull();
    expect(inputs()).toEqual([]);
  });
});

describe('回形针按钮（iPad 等触屏上没法拖、粘贴也不顺手）', () => {
  const button = () => $(host, 'button[aria-label^="添加图片或文件"]', HTMLButtonElement);
  const picker = () => $(host, 'input[type="file"]', HTMLInputElement);

  test('点按钮打开系统的选文件框；选完挂成附件，回车时路径 + 文字一起发', async () => {
    let opened = 0;
    picker().addEventListener('click', () => { opened += 1; });
    click(button());
    expect(opened).toBe(1);
    // 不限类型：iPadOS 上才会同时给出照片图库 / 拍照 / 选取文件
    expect(picker().hasAttribute('accept')).toBe(false);
    expect(picker().multiple).toBe(true);

    Object.defineProperty(picker(), 'files', { value: [pngFile('ipad.png')], configurable: true });
    await act(async () => {
      picker().dispatchEvent(new window.Event('change', { bubbles: true }));
      await vi.waitFor(() => expect(uploads().length).toBe(1), { timeout: 2000 });
    });
    expect(uploads()[0]).toMatchObject({ machineId: 'workbox', sessionId: 's-1', name: 'ipad.png', data: PNG_B64 });
    await flush();
    expect(cards().length).toBe(1);
    expect(card(0).textContent).toContain('ipad.png');

    uploaded(uploads()[0], { path: '/up/ipad.png' });
    act(() => { input().value = '看这个'; });
    pressEnter();
    expect(inputs()).toEqual([b64('/up/ipad.png 看这个'), b64('\r')]);
  });

  test('断线时按钮不可点，拖进输入框的文件也不接，但仍能打字（Dashboard 传 connected=false）', () => {
    act(() => { root.render(<TerminalPanel machineId="workbox" sessionId="s-1" ws={ws} command={['claude']} cwd={undefined} style={undefined} connected={false} />); });
    expect(button().disabled).toBe(true);
    expect(input().readOnly).toBe(false);
    const drop = new window.Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: transfer([pngFile()]) });
    act(() => { input().dispatchEvent(drop); });
    expect([drop.defaultPrevented, tray()]).toEqual([true, null]);   // 不拦的话浏览器会把文件当页面打开
  });
});

describe('输入框粘贴 / 拖入文档', () => {
  test('文本文档：卡片显示名字和大小，点开能看到内容', async () => {
    const doc = new File(['# 方案\n\n第一步：先看日志\n'], 'plan.md', { type: 'text/markdown' });
    await give('paste', [doc]);
    uploaded(uploads()[0], { path: '/up/plan.md' });
    expect(card(0).textContent).toContain('plan.md');
    expect(card(0).textContent).toContain(`${doc.size} B`);
    expect(card(0).querySelector('img')).toBeNull();
    click($(host, 'button[aria-label="预览 plan.md"]'));
    expect($(document.body, '[role="dialog"] pre').textContent).toBe('# 方案\n\n第一步：先看日志\n');
  });

  test('拖进输入框和粘贴走同一条路；不能预览的文件只有名字和大小', async () => {
    const pdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'spec.pdf', { type: 'application/pdf' });
    const ev = await give('drop', [pdf]);
    expect(ev.defaultPrevented).toBe(true);
    uploaded(uploads()[0], { path: '/up/spec.pdf' });
    expect(card(0).textContent).toContain('spec.pdf');
    expect($(host, 'button[aria-label="spec.pdf"]', HTMLButtonElement).disabled).toBe(true);
    pressEnter();
    expect(inputs()).toEqual([b64('/up/spec.pdf'), b64('\r')]);
  });

  test('纯文字的粘贴不接管：没有上传、没有卡片、事件留给浏览器', () => {
    const ev = new window.Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'clipboardData', { value: { files: [], items: [{ kind: 'string', type: 'text/plain' }], types: ['text/plain'], getData: () => '你好' } });
    act(() => { input().dispatchEvent(ev); });
    expect(ev.defaultPrevented).toBe(false);
    expect(uploads()).toEqual([]);
    expect(tray()).toBeNull();
  });
});

describe('读文件期间与断线（2026-11-30 审查）', () => {
  test('贴进来的那一刻卡片就在「上传中」：文件还没读完就按回车，什么都不发、字留在框里', async () => {
    input().value = '先别发';
    pasteNow([pngFile('one.png'), pngFile('two.png')]);
    expect(cards().map(c => c.dataset.status)).toEqual(['uploading', 'uploading']);   // 整批一次登记，不是读完一张登一张
    expect(uploads()).toEqual([]);                                                    // 确实还没读完
    pressEnter();
    expect(inputs()).toEqual([]);
    expect(input().value).toBe('先别发');

    await waitUploads(2);
    uploaded(uploads()[0], { path: '/up/one.png' });
    pressEnter();                                                                     // 第二张还没回执
    expect(inputs()).toEqual([]);
    uploaded(uploads()[1], { path: '/up/two.png' });
    pressEnter();
    expect(inputs()).toEqual([b64('/up/one.png /up/two.png 先别发'), b64('\r')]);
  });

  test('回执前断线：卡片变成可重试的失败，不再停在「上传中」；移除它就能发字', async () => {
    await give('paste', [pngFile()]);
    drop(ws);
    expect(card(0).dataset.status).toBe('error');
    expect(card(0).textContent).toContain('连接中断，无法确认上传结果');
    expect($(card(0), 'button[aria-label="重试 shot.png"]')).toBeTruthy();

    renderPanel(fakeWs());                                                            // Dashboard 重连后换上的新连接
    input().value = '没图也能发';
    pressEnter();
    expect(inputs()).toEqual([]);
    click($(host, 'button[aria-label="移除 shot.png"]'));
    pressEnter();
    expect(inputs()).toEqual([b64('没图也能发'), b64('\r')]);
  });

  test('断线后重连，点「重试」：在新连接上重新传（新的请求编号），传完回车带上路径；旧连接的回执不算数', async () => {
    await give('paste', [pngFile()]);
    const first = ws;
    const firstUpload = must(uploads()[0], '第一次的 upload_file');
    drop(first);
    renderPanel(fakeWs());

    click($(card(0), 'button[aria-label="重试 shot.png"]'));
    expect(card(0).dataset.status).toBe('uploading');
    await waitUploads(1);
    const retry = must(uploads()[0], '重试的 upload_file');
    expect(retry).toMatchObject({ name: 'shot.png', data: PNG_B64 });
    expect(retry.uploadId).not.toBe(firstUpload.uploadId);
    // 旧连接上迟到的回执（真实里收不到，这里硬塞）不会把卡片改掉
    act(() => {
      first.dispatchEvent(new window.MessageEvent('message', { data: JSON.stringify({ type: 'file_uploaded', uploadId: firstUpload.uploadId, path: '/up/stale.png' }) }));
    });
    expect(card(0).dataset.status).toBe('uploading');
    uploaded(retry, { path: '/up/shot.png' });
    expect(card(0).dataset.status).toBe('ready');
    input().value = '重传好了';
    pressEnter();
    expect(inputs()).toEqual([b64('/up/shot.png 重传好了'), b64('\r')]);
  });

  test('读文件期间连接换了：读完在新连接上发（不往已经关掉的旧连接上 send）', async () => {
    const first = ws;
    pasteNow([pngFile()]);
    drop(first);
    const second = fakeWs();
    renderPanel(second);
    await waitUploads(1);
    expect(first.sent.filter(m => m.type === 'upload_file')).toEqual([]);
    uploaded(uploads()[0], { path: '/up/shot.png' });
    expect(card(0).dataset.status).toBe('ready');
  });

  test('没连上时贴图：卡片直接是可重试的失败，不发请求', async () => {
    ws.readyState = 3;
    pasteNow([pngFile()]);
    await flush();
    expect(card(0).dataset.status).toBe('error');
    expect(card(0).textContent).toContain('未连接到服务器');
    expect($(card(0), 'button[aria-label="重试 shot.png"]')).toBeTruthy();
    expect(uploads()).toEqual([]);
  });

  test('超过大小上限：卡片标红写明原因，不给重试，不发请求', async () => {
    const big = new File([new Uint8Array(20 * 1024 * 1024 + 1)], 'huge.bin', { type: 'application/octet-stream' });
    pasteNow([big]);
    await flush();
    expect(card(0).dataset.status).toBe('error');
    expect(card(0).textContent).toContain('太大，上限 20MB');
    expect(card(0).querySelector('button[aria-label="重试 huge.bin"]')).toBeNull();
    expect(uploads()).toEqual([]);
  });
});

describe('缩略图不长期持有整份 base64', () => {
  test('缩略图 / 大图预览都用原文件的对象 URL；移除、发送、卸载时全部释放', async () => {
    await give('paste', [pngFile('a.png')]);
    expect(liveObjectUrls().length).toBeGreaterThan(0);
    click($(host, 'button[aria-label="移除 a.png"]'));
    expect(liveObjectUrls()).toEqual([]);

    await give('paste', [pngFile('b.png')]);
    uploaded(uploads()[1], { path: '/up/b.png' });
    click($(host, 'button[aria-label="预览 b.png"]'));
    expect($(document.body, '[role="dialog"] img').getAttribute('src')).toMatch(/^blob:/);
    keyOnFocused({ key: 'Escape' });
    pressEnter();
    expect(inputs()).toEqual([b64('/up/b.png'), b64('\r')]);
    expect(liveObjectUrls()).toEqual([]);

    await give('paste', [pngFile('c.png')]);
    expect(liveObjectUrls().length).toBeGreaterThan(0);
    act(() => root.unmount());
    mounted = false;
    expect(liveObjectUrls()).toEqual([]);
  });
});

describe('附件预览打开时，键盘归预览', () => {
  async function openPreview() {
    act(() => input().focus());
    await give('paste', [pngFile()]);
    uploaded(uploads()[0], { path: '/up/shot.png' });
    click($(host, 'button[aria-label="预览 shot.png"]'));
    return $(document.body, '[role="dialog"][aria-label="预览 shot.png"]');
  }

  test('焦点进对话框；回车不发附件也不发字，方向键、Ctrl+C 不透传给终端', async () => {
    const dialog = await openPreview();
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.contains(document.activeElement)).toBe(true);
    input().value = '草稿';
    keyOnFocused({ key: 'Enter' });
    keyOnFocused({ key: 'ArrowUp' });
    keyOnFocused({ key: 'c', ctrlKey: true });
    keyOnFocused({ key: 'Backspace' });
    expect(inputs()).toEqual([]);
    expect(uploads().length).toBe(1);
    expect(input().value).toBe('草稿');
    expect(document.querySelector('[role="dialog"]')).toBe(dialog);
  });

  test('焦点被限制在对话框里：Tab 不出去，别处抢焦点（比如终端面板自己 focus）会被拉回来', async () => {
    const dialog = await openPreview();
    const tab = keyOnFocused({ key: 'Tab' });
    expect(tab.defaultPrevented).toBe(true);
    expect(dialog.contains(document.activeElement)).toBe(true);
    act(() => input().focus());
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  test('点在图外面关掉，点在图上不关', async () => {
    const dialog = await openPreview();
    click($(dialog, 'img'));
    expect(document.querySelector('[role="dialog"]')).toBe(dialog);
    click(dialog);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  test('Esc / 点「关闭」关掉之后焦点还给输入框，回车照常发', async () => {
    await openPreview();
    keyOnFocused({ key: 'Escape' });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(input());
    expect(inputs()).toEqual([]);                                                     // 关预览的 Esc 没有漏给终端

    click($(host, 'button[aria-label="预览 shot.png"]'));
    click(must($$(document.body, '[role="dialog"] button').find(b => b.textContent === '关闭'), '关闭按钮'));
    expect(document.activeElement).toBe(input());
    keyOnFocused({ key: 'Enter' });
    expect(inputs()).toEqual([b64('/up/shot.png'), b64('\r')]);
  });

  // 换会话时页面自己把焦点给了终端：还给它的话，接着敲的字直接进程序，图片留在卡片上没发出去
  test.each([['在终端里', () => $(host, '.xterm-helper-textarea', HTMLTextAreaElement).focus()], ['哪儿都不在', () => input().blur()]])('打开前焦点%s，关掉之后也进输入框', async (_where, move) => {
    await give('paste', [pngFile()]);
    act(move);
    click($(host, 'button[aria-label="预览 shot.png"]'));
    keyOnFocused({ key: 'Escape' });
    expect(document.activeElement).toBe(input());
  });
});

describe('附件的纯逻辑', () => {
  test('attachmentKind：图片 / 文本（含浏览器不给 type 的扩展名）/ 其它', () => {
    expect(attachmentKind({ type: 'image/png', name: 'a.png' })).toBe('image');
    expect(attachmentKind({ type: 'text/plain', name: 'a.txt' })).toBe('text');
    expect(attachmentKind({ type: '', name: 'notes.md' })).toBe('text');
    expect(attachmentKind({ type: '', name: 'train.py' })).toBe('text');
    expect(attachmentKind({ type: 'application/pdf', name: 'a.pdf' })).toBe('file');
    expect(attachmentKind({ type: '', name: 'archive.tar.gz' })).toBe('file');
  });

  test('formatSize', () => {
    expect(formatSize(900)).toBe('900 B');
    expect(formatSize(1536)).toBe('1.5 KB');
    expect(formatSize(300 * 1024)).toBe('300 KB');
    expect(formatSize(5 * 1024 * 1024)).toBe('5.0 MB');
  });

  test('readTextPreview：中文原样解出；超过上限只取开头并标记截断', async () => {
    expect(await readTextPreview(new File(['你好，world'], 'a.txt'))).toEqual({ text: '你好，world', truncated: false });
    const long = await readTextPreview(new File(['a'.repeat(1000)], 'b.txt'), 300);
    expect(long.text).toBe('a'.repeat(300));
    expect(long.truncated).toBe(true);
  });

  test('composeLineWithAttachments', () => {
    const ready = { status: 'ready', path: '/up/a.png' } as const;
    // 真实的失败卡片带着 error；composeLineWithAttachments 只看 status / path
    const failed: Pick<ComposerAttachment, 'status' | 'error'> = { status: 'error', error: 'x' };
    expect(composeLineWithAttachments('hi', [])).toBe('hi');
    expect(composeLineWithAttachments('', [])).toBe('');
    expect(composeLineWithAttachments('hi', [ready, { status: 'ready', path: '/up/b c.md' }])).toBe("/up/a.png '/up/b c.md' hi");
    expect(composeLineWithAttachments('', [ready])).toBe('/up/a.png');
    expect(composeLineWithAttachments('hi', [ready, { status: 'uploading' }])).toBeNull();
    expect(composeLineWithAttachments('hi', [ready, failed])).toBeNull();
  });
});

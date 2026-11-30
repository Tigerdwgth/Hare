// 往输入框里粘贴 / 拖入图片与文档：先挂成附件给人检查，回车时路径和文字一起发。
//
// 挂真 TerminalPanel，派发真的 paste / drop / keydown 事件，用真 EventTarget 当 ws（同 terminal-panel-desktop）。
// 文件是真的 File 对象，上传内容经真的 FileReader 读出来；断言落在「发出去的 ws 消息」和「画出来的卡片」上。

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import TerminalPanel from '../src/TerminalPanel.jsx';
import {
  attachmentKind, formatSize, textPreviewFromBase64, composeLineWithAttachments,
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

/** TerminalPanel 当 WebSocket 用的那一面：readyState + send + 收消息的事件 */
type TestWs = EventTarget & { readyState: number; sent: SentMessage[]; send: (raw: string) => void };

function fakeWs(): TestWs {
  const sent: SentMessage[] = [];
  return Object.assign(new window.EventTarget(), {
    readyState: 1,
    sent,
    send: (raw: string) => { sent.push(JSON.parse(raw) as SentMessage); },
  });
}
const b64 = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
// 1x1 透明 PNG
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
const pngFile = (name = 'shot.png') => new File([Uint8Array.from(atob(PNG_B64), c => c.charCodeAt(0))], name, { type: 'image/png' });

let host: HTMLDivElement; let root: Root; let ws: TestWs;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  ws = fakeWs();
  // cwd、style 不给（与改 TS 前的用例一致）；TerminalPanel 是 JS 组件，memo 之后推断出的 props 里它们是必填，这里显式写 undefined
  act(() => { root.render(<TerminalPanel machineId="workbox" sessionId="s-1" ws={ws} command={['claude']} cwd={undefined} style={undefined} />); });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const input = () => $(host, 'textarea[aria-label="终端输入框"]', HTMLTextAreaElement);
const inputs = () => ws.sent.filter(m => m.type === 'terminal_input').map(m => m.data);
const uploads = () => ws.sent.filter(m => m.type === 'upload_file');
const cards = () => $$(host, '[aria-label="待发送的附件"] [role="listitem"]');
const card = (i: number) => must(cards()[i], `第 ${i + 1} 张附件卡片`);
const tray = () => host.querySelector('[aria-label="待发送的附件"]');

function transfer(files: File[]) {
  return { files, items: files.map(f => ({ kind: 'file', type: f.type, getAsFile: () => f })), types: ['Files'] };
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
function uploaded(upload: SentMessage | undefined, fields: { path?: string; error?: string }) {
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
const click = (el: Element) => act(() => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });

describe('输入框粘贴图片', () => {
  test('粘贴后出现带缩略图的卡片；传完不往终端敲路径；回车时路径 + 文字一起发，卡片清空', async () => {
    const ev = await give('paste', [pngFile()]);
    expect(ev.defaultPrevented).toBe(true);
    expect(uploads()[0]).toMatchObject({ machineId: 'workbox', sessionId: 's-1', name: 'shot.png', data: PNG_B64 });

    expect(cards().length).toBe(1);
    expect(card(0).dataset.status).toBe('uploading');
    expect(card(0).textContent).toContain('shot.png');
    expect($(card(0), 'img').getAttribute('src')).toBe(`data:image/png;base64,${PNG_B64}`);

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
    expect(host.textContent).toContain('附件还在上传');
    uploaded(uploads()[0], { path: '/up/shot.png' });
    pressEnter();
    expect(inputs()).toEqual([b64('/up/shot.png 先别发'), b64('\r')]);
  });

  test('点缩略图放大检查，Esc 关掉；点 ✕ 移除后回车不带它的路径', async () => {
    await give('paste', [pngFile('one.png'), pngFile('two.png')]);
    uploaded(uploads()[0], { path: '/up/one.png' });
    uploaded(uploads()[1], { path: '/up/two.png' });

    click($(host, 'button[aria-label="预览 one.png"]'));
    const dialog = $(host, '[role="dialog"][aria-label="预览 one.png"]');
    expect($(dialog, 'img').getAttribute('src')).toBe(`data:image/png;base64,${PNG_B64}`);
    act(() => { input().dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(inputs()).toEqual([]);            // 关预览的 Esc 没有漏给终端

    click($(host, 'button[aria-label="移除 one.png"]'));
    expect(cards().map(c => (c.textContent ?? '').includes('two.png'))).toEqual([true]);
    pressEnter();
    expect(inputs()).toEqual([b64('/up/two.png'), b64('\r')]);
  });

  test('上传失败：卡片标红并写明原因，回车不带它', async () => {
    await give('paste', [pngFile()]);
    uploaded(uploads()[0], { error: '超过大小上限' });
    expect(card(0).dataset.status).toBe('error');
    expect(card(0).textContent).toContain('失败：超过大小上限');
    input().value = 'hi';
    pressEnter();
    expect(inputs()).toEqual([b64('hi'), b64('\r')]);
  });

  test('上传途中被移除的附件：回执到了也不复活、不敲路径', async () => {
    await give('paste', [pngFile()]);
    click($(host, 'button[aria-label="移除 shot.png"]'));
    uploaded(uploads()[0], { path: '/up/shot.png' });
    expect(tray()).toBeNull();
    expect(inputs()).toEqual([]);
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
    expect($(host, '[role="dialog"] pre').textContent).toBe('# 方案\n\n第一步：先看日志\n');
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
    Object.defineProperty(ev, 'clipboardData', { value: { files: [], items: [{ kind: 'string', type: 'text/plain' }], types: ['text/plain'] } });
    act(() => { input().dispatchEvent(ev); });
    expect(ev.defaultPrevented).toBe(false);
    expect(uploads()).toEqual([]);
    expect(tray()).toBeNull();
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

  test('textPreviewFromBase64：中文原样解出；超过上限只取开头并标记截断', () => {
    expect(textPreviewFromBase64(b64('你好，world'))).toEqual({ text: '你好，world', truncated: false });
    const long = textPreviewFromBase64(b64('a'.repeat(1000)), 300);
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
    expect(composeLineWithAttachments('hi', [failed])).toBe('hi');
  });
});

// 终端面板与项目文档面板的英文界面（docs/i18n.md）。
//
// 挂真 TerminalPanel / ComposerAttachments / ProjectDocsPanel，派发真事件。ws 是一个真 EventTarget（同 terminal-panel-desktop）：
// 文档面板走真的 doc-client（createDocClient），这条「连接」按 docs/project-docs.md 的消息格式回执清单与正文。
// 断言：界面文字是英文、带数量的挑对了单复数、相对时间是英文、渲染出来的文字里没有汉字（测试数据全用英文），
// 以及同一棵树切换语言后立即换成英文。
import { describe, test, expect, beforeEach, afterEach } from 'vitest';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { chooseLocale } from '../src/i18n';
import TerminalPanel from '../src/TerminalPanel.jsx';
import ComposerAttachments from '../src/ComposerAttachments';
import { newAttachment, withUploadResult } from '../src/composer-attachments';
import type { ComposerAttachment } from '../src/composer-attachments';
import ProjectDocsPanel from '../src/docs/ProjectDocsPanel.jsx';
import { createDocClient } from '../src/docs/doc-client.js';
import { formatRelativeTime, describeCaps } from '../src/docs/doc-paths.js';
import { siteSupport } from '../src/docs/site-preview';
import { splitToolbarState } from '../src/terminal-backend';
import { createImeTrace, installImeTrace, buildDiagnosticReport } from '../src/ime-trace.js';
import { $, $$, must } from './support/dom';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const HAN = /[一-鿿]/;

interface SentMessage {
  type: string;
  requestId?: string;
  machineId?: string;
  path?: string;
}

type TestWs = EventTarget & { readyState: number; sent: SentMessage[]; send: (raw: string) => void };

/** 真 EventTarget 当 ws；reply 给出时，收到请求就按它回一条消息（下一轮事件循环，和真网络一样是异步的） */
function fakeWs(reply?: (msg: SentMessage) => object | null): TestWs {
  const sent: SentMessage[] = [];
  const socket: TestWs = Object.assign(new window.EventTarget(), {
    readyState: 1,
    sent,
    send: (raw: string) => {
      const msg = JSON.parse(raw) as SentMessage;
      sent.push(msg);
      const answer = reply?.(msg);
      if (answer) setTimeout(() => socket.dispatchEvent(new window.MessageEvent('message', { data: JSON.stringify(answer) })), 0);
    },
  });
  return socket;
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  chooseLocale('en');
  localStorage.removeItem('hare-docs-list-collapsed');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  chooseLocale('zh-CN');
});

const buttonByText = (text: string) => must($$(host, 'button').find(b => b.textContent === text), `按钮「${text}」`);
const click = (el: HTMLElement) => act(() => { el.dispatchEvent(new window.MouseEvent('click', { bubbles: true })); });

/** 等异步回执把界面推到位（回执在 setTimeout 里派发，每轮都包在 act 里让 React 把更新刷出来） */
async function settle(until: () => boolean, what: string) {
  for (let i = 0; i < 100 && !until(); i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 10)); });
  }
  if (!until()) throw new Error(`超时：${what}`);
}

function mountTerminal(ws: TestWs) {
  act(() => {
    root.render(<TerminalPanel machineId="workbox" sessionId="s-1" ws={ws} command={['claude']} cwd={undefined} style={undefined} />);
  });
}

describe('终端面板（英文）', () => {
  test('工具条、输入框都是英文，渲染出的文字里没有汉字', () => {
    mountTerminal(fakeWs());
    for (const label of ['⤓ Latest', 'Newline', 'Continue', 'Copy', 'Copy cmd', 'Paste']) buttonByText(label);
    const input = $(host, 'textarea[aria-label="Terminal input box"]', HTMLTextAreaElement);
    expect(input.placeholder).toBe('Type here, press Enter to send');
    expect(buttonByText('Newline').title).toBe('Insert a line break in the input box (does not send)');
    expect(buttonByText('/clear').title).toBe('Interrupt with Ctrl+C, then send /clear');
    expect(host.textContent).not.toMatch(HAN);
  });

  test('「继续」按钮的英文说明里照实写出发给 agent 的那句话（发出去的仍是原来的中文）', () => {
    const ws = fakeWs();
    mountTerminal(ws);
    const btn = buttonByText('Continue');
    expect(btn.title).toBe('Continue: send "继续" + Enter to the terminal');
    click(btn);
    const sent = ws.sent.filter(m => m.type === 'terminal_input');
    expect(sent.length).toBe(1);
  });

  test('没选中就点「复制命令」：英文提示', () => {
    mountTerminal(fakeWs());
    click(buttonByText('Copy cmd'));
    expect(host.textContent).toContain('Select a command with the mouse first, then click "Copy cmd"');
    expect(host.textContent).not.toMatch(HAN);
  });

  test('先中文渲染，切到英文后同一棵树立即换成英文', () => {
    chooseLocale('zh-CN');
    mountTerminal(fakeWs());
    buttonByText('换行');
    expect(host.querySelector('textarea[aria-label="终端输入框"]')).not.toBeNull();
    act(() => chooseLocale('en'));
    buttonByText('Newline');
    buttonByText('Copy cmd');
    expect(host.querySelector('textarea[aria-label="Terminal input box"]')).not.toBeNull();
    expect(host.textContent).not.toMatch(HAN);
  });
});

describe('输入框上方的附件条（英文）', () => {
  const file = (name: string, type: string, size: number) => new File([new Uint8Array(size)], name, { type });

  test('上传中 / 已上传 / 失败的卡片与说明都是英文，大小照常显示', () => {
    const uploading = newAttachment(file('shot.png', 'image/png', 1536), 'shot.png');
    const ready = withUploadResult(newAttachment(file('notes.txt', 'text/plain', 900), 'notes.txt'), { ok: true, path: '/tmp/notes.txt' });
    const failed = withUploadResult(newAttachment(file('big.bin', 'application/octet-stream', 300 * 1024), 'big.bin'),
      { ok: false, error: 'Not connected to the server', retryable: true });
    const render = (list: ComposerAttachment[]) => act(() => {
      root.render(<ComposerAttachments attachments={list} onRemove={() => {}} onRetry={() => {}} onPreviewClosed={() => {}} />);
    });
    render([uploading, ready, failed]);
    expect($(host, '[role="list"]').getAttribute('aria-label')).toBe('Attachments to send');
    expect(host.textContent).toContain('Uploading…');
    expect(host.textContent).toContain('Uploaded');
    expect(host.textContent).toContain('Failed: Not connected to the server');
    expect(host.textContent).toContain('1.5 KB');
    expect(host.textContent).toContain('Uploading. Press Enter once it finishes');
    buttonByText('Retry');
    expect(host.querySelector('button[aria-label="Remove big.bin"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="Preview shot.png"]')).not.toBeNull();
    expect(host.textContent).not.toMatch(HAN);

    render([ready]);
    expect(host.textContent).toContain('Paths are sent with your text when you press Enter. Click a card to inspect it');
  });
});

describe('项目文档面板（英文）', () => {
  const ROOT = '/home/alice/work/demo';
  const MINUTE = 60_000;

  function docsWs() {
    const now = Date.now();
    return fakeWs((msg) => {
      if (msg.type === 'list_project_docs') {
        return {
          type: 'project_docs', requestId: msg.requestId, root: ROOT, git: true,
          docs: [
            { path: 'README.md', group: 'core', kind: 'md', git: 'modified', mtime: now - 3 * MINUTE, size: 2048, pinned: true },
            { path: 'notes.md', group: 'core', kind: 'md', git: 'untracked', mtime: now - 2 * 60 * MINUTE, size: 512 },
            { path: 'docs/guide.md', group: 'docs', kind: 'md', git: 'clean', mtime: now - 5 * 24 * 60 * MINUTE, size: 4096 },
          ],
          capsHit: [{ cap: 'maxDocs', limit: 3 }],
        };
      }
      if (msg.type === 'read_file') {
        return { type: 'file_content', machineId: msg.machineId, path: msg.path, content: '# Demo\n\nHello docs.\n\n## Usage\n\nRun it.\n', mtime: now, size: 40 };
      }
      return null;
    });
  }

  function mountDocs(ws: TestWs) {
    const client = createDocClient(ws as unknown as WebSocket);
    act(() => {
      root.render(
        <ProjectDocsPanel
          client={client} machineId="workbox" cwd={ROOT} visible wide={false} expanded={false}
          onToggleExpand={() => {}} onClose={() => {}} onInsertPath={() => true}
          sitePreview={{ mode: 'site' }} sessionId="s-1"
        />,
      );
    });
  }

  test('清单：分组、git 标记、英文相对时间、单复数、上限说明；查看器的按钮也是英文', async () => {
    mountDocs(docsWs());
    await settle(() => !!host.querySelector('[data-doc-scroll]') && (host.textContent || '').includes('Hello docs.'), '文档正文');
    const text = host.textContent || '';
    expect(text).toContain('Project docs');
    expect(text).toContain('Core · 2');
    expect(text).toContain('Modified');
    expect(text).toContain('New');
    expect(text).toContain('3 minutes ago');
    expect(text).toContain('2 hours ago');
    expect(text).toContain('5 days ago');
    expect(text).toContain('More than 3 docs; only the first 3 are listed');
    expect($(host, 'input[type="search"]', HTMLInputElement).placeholder).toBe('Filter 3 docs…');
    for (const label of ['List ▾', 'Expand', 'Path to agent', 'Copy path', 'Refresh']) buttonByText(label);
    expect(text).not.toMatch(HAN);
  });

  test('过滤没有匹配：英文说明', async () => {
    mountDocs(docsWs());
    await settle(() => (host.textContent || '').includes('README.md'), '清单');
    const search = $(host, 'input[type="search"]', HTMLInputElement);
    act(() => {
      const setValue = must(Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set, 'value setter');
      setValue.call(search, 'zzz');
      search.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    expect(host.textContent).toContain('No docs match "zzz"');
  });

  test('切换语言后清单的组名与 git 标记立即换成英文', async () => {
    chooseLocale('zh-CN');
    mountDocs(docsWs());
    await settle(() => (host.textContent || '').includes('README.md'), '清单');
    expect(host.textContent).toContain('核心 · 2');
    expect(host.textContent).toContain('改过未提交');
    act(() => chooseLocale('en'));
    expect(host.textContent).toContain('Core · 2');
    expect(host.textContent).toContain('Modified');
    expect(host.textContent).toContain('3 minutes ago');
    expect(host.textContent).not.toMatch(HAN);
  });
});

describe('非组件文字（英文）', () => {
  test('文档的相对时间、上限说明的单复数', () => {
    const now = Date.UTC(2026, 10, 30, 12);
    expect(formatRelativeTime(now - 5_000, now)).toBe('just now');
    expect(formatRelativeTime(now - 60_000, now)).toBe('1 minute ago');
    expect(describeCaps([{ cap: 'maxDepth', limit: 6, dirs: ['docs/a', 'docs/b'], dirCount: 7 }]))
      .toEqual(['Skipped folders nested deeper than 6 levels: docs/a, docs/b (7 directories in total)']);
  });

  test('HTML 退回单文件方式的原因、分屏工具条的禁用说明', () => {
    const relay = siteSupport(null, { capabilities: ['site/1'] });
    expect(relay.mode === 'legacy' && relay.reason).toMatch(/^The Dashboard server \(relay\) is an older version\. HTML is shown as a single file/);
    expect(splitToolbarState({ hasTerminal: false, wsReady: true, backend: 'tmux' }).reason).toBe('Open and focus a terminal first');
  });

  test('输入诊断报告：抬头与事件字段是英文，单条事件用单数', () => {
    const trace = createImeTrace({ now: () => 0 });
    const box = document.createElement('textarea');
    box.setAttribute('aria-label', 'Terminal input box');
    document.body.appendChild(box);
    const uninstall = installImeTrace(document, trace);
    box.dispatchEvent(new window.KeyboardEvent('keydown', { bubbles: true, key: 'Enter', code: 'Enter', keyCode: 13 }));
    uninstall();
    box.remove();
    const report = buildDiagnosticReport(window, trace);
    expect(report).toContain('── Last 1 input event (oldest→newest;');
    expect(report).toContain('input keydown keyCode=13 key=Enter code=Enter ts=');
    expect(report).toContain('Page height: (not calibrated)');
    expect(report).not.toMatch(HAN);
  });
});

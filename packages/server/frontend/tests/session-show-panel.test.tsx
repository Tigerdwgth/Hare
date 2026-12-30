import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ExternalPage from '../src/docs/ExternalPage';
import { localFramePolicy } from '../src/docs/external-frame';
import useDocsPanelLayout from '../src/docs/useDocsPanelLayout';
import FeishuEmbed from '../src/FeishuEmbed';
import MarkdownPreview from '../src/MarkdownPreview.jsx';
import { createDocClient } from '../src/docs/doc-client.js';
import { FeishuEnabled, type FeishuState } from '../src/feishu';
import { useFeishu } from '../src/feishu-client';
import type { DocComponent } from '../src/feishu-embed';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

test('a Hare page displays an explanation and the original link without mounting an iframe', () => {
  const url = new URL('/m', location.origin).href;
  act(() => root.render(<ExternalPage url={url} title="Hare" token="" />));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('Hare');
  expect(host.querySelector('iframe')).toBeNull();
  expect(host.querySelector('a')?.href).toBe(url);
  expect(localFramePolicy('http://workbox', 'https://relay.example.com')).toEqual({allowed:false,reason:'mixed_content'});
  expect(localFramePolicy('https://workbox', 'https://relay.example.com')).toBeNull();
});

test('Lark and unsupported Feishu document types keep their original links', () => {
  for (const [url, reason] of [
    ['https://workbox.feishu.cn/base/Report', '不支持'],
    ['https://workbox.larksuite.com/docx/Report', 'Lark'],
  ]) {
    act(() => root.render(<FeishuEmbed hideHeader url={url} token="" name="Report" onBack={() => {}}/>));
    const alert = host.querySelector('[role="alert"]')!;
    expect(alert.textContent).toContain(reason);
    expect(alert.querySelector('a')?.href).toBe(url);
    expect(document.querySelector('script[src*="docComponentSdk"]')).toBeNull();
  }
});

test('a Feishu document follows its hidden panel instead of staying painted over the terminal', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch').mockReturnValue(new Promise(() => {}));
  try {
    await act(async () => root.render(<div style={{visibility: 'hidden'}}>
      <FeishuEmbed hideHeader url="https://workbox.feishu.cn/docx/Report" token="" name="Report" onBack={() => {}}/>
    </div>));
    const mount = host.querySelector('[data-feishu-embed] > div:last-child') as HTMLElement;
    expect(mount.style.visibility).not.toBe('visible');
    expect(getComputedStyle(mount).visibility).toBe('hidden');
  } finally { fetch.mockRestore(); }
});

test('a presentation in another session cannot reopen a dismissed panel, including after remount', () => {
  function Layout({scope}: {scope: string}) {
    const layout = useDocsPanelLayout(scope, 1200);
    return <div data-open={layout.open}>
      <button onClick={layout.present}>Show</button><button onClick={() => layout.setOpenOf(scope, false)}>Close</button>
    </div>;
  }
  const select = (scope: string) => act(() => root.render(<Layout scope={scope}/>));
  const click = (index: number) => act(() => host.querySelectorAll('button')[index].click());
  const opened = () => host.firstElementChild!.getAttribute('data-open');
  select('workbox::first'); click(0); expect(opened()).toBe('true');
  click(1); expect(opened()).toBe('false');
  select('workbox::second'); click(0); expect(opened()).toBe('true');
  select('workbox::first'); expect(opened()).toBe('false');
  act(() => root.render(null));
  select('workbox::first'); expect(opened()).toBe('false');
  select('workbox::second'); expect(opened()).toBe('true');
});

/** 记下发出去的请求，按地址回话。 */
function answerRequests(replies: Record<string, unknown>) {
  const asked: { path: string; ticket: string | null }[] = [];
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const path = String(url).split('?')[0];
    asked.push({ path, ticket: new Headers(init?.headers).get('Authorization') });
    return Response.json(replies[path]);
  });
  return { asked, restore: () => fetch.mockRestore() };
}

test('a renewed ticket keeps the open web page, and the next request uses the new ticket', async () => {
  const { asked, restore } = answerRequests({ '/api/show/frame-policy': { allowed: true } });
  const render = (url: string, token: string) => act(async () => root.render(<ExternalPage url={url} title="Report" token={token} />));
  try {
    await render('https://workbox.example.com/report', 'one');
    const page = host.querySelector('iframe')!;
    expect(page).not.toBeNull();
    await render('https://workbox.example.com/report', 'two');
    expect(host.querySelector('iframe')).toBe(page);
    expect(asked.map(row => row.ticket)).toEqual(['Bearer one']);
    await render('https://workbox.example.com/next', 'two');
    expect(asked.map(row => row.ticket)).toEqual(['Bearer one', 'Bearer two']);
  } finally { restore(); }
});

/** 飞书的脚本从它自己的站点加载，这里换成记账的：开了几个、点链接时回调谁。 */
function installFeishuSdk() {
  const opened: { destroyed: boolean; click?: (link: { url: string }) => void }[] = [];
  window.DocComponentSdk = class implements DocComponent {
    row: (typeof opened)[number] = { destroyed: false };
    constructor(options: { onMountSuccess: () => void }) { opened.push(this.row); queueMicrotask(options.onMountSuccess); }
    async start() {}
    destroy() { this.row.destroyed = true; }
    register(_: 'HYPERLINK_CLICK', handler: (link: { url: string }) => void) { this.row.click = handler; }
    async invoke() { return { code: 0, data: 'Report' }; }
  };
  return opened;
}

test('a Feishu document stays open when the ticket is renewed or the connection becomes known, and reloads after reconnecting', async () => {
  const opened = installFeishuSdk();
  const { asked, restore } = answerRequests({ '/api/feishu/embed': { src: 'https://workbox.feishu.cn/embed', auth: {} } });
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
  const render = (token: string, connection?: FeishuState['connection']) => act(async () => root.render(
    <FeishuEmbed hideHeader url="https://workbox.feishu.cn/docx/Report" token={token} account={connection && { enabled: true, connection, machines: [], bindings: [] }} name="Report" onBack={() => {}} />));
  try {
    await render('one');
    await render('two');
    await render('two', 'connected');
    await render('three', undefined);
    await render('three', 'connected');
    expect(opened.map(row => row.destroyed)).toEqual([false]);
    await render('three', 'reauthorize');
    expect(opened.map(row => row.destroyed)).toEqual([false]);
    await render('three', 'connected');
    expect(opened.map(row => row.destroyed)).toEqual([true, false]);
    expect(asked.map(row => row.ticket)).toEqual(['Bearer one', 'Bearer three']);
  } finally {
    restore();
    delete window.DocComponentSdk;
    Reflect.deleteProperty(window, 'isSecureContext');
  }
});

test('a new link handler, as after a reconnect, keeps the Feishu document open and gets the next click', async () => {
  const opened = installFeishuSdk();
  const { asked, restore } = answerRequests({ '/api/feishu/embed': { src: 'https://workbox.feishu.cn/embed', auth: {} } });
  Object.defineProperty(window, 'isSecureContext', { configurable: true, value: true });
  const first = vi.fn(), second = vi.fn();
  const render = (onDocumentLink: (url: string) => void) => act(async () => root.render(
    <FeishuEmbed hideHeader url="https://workbox.feishu.cn/docx/Report" token="one" name="Report" onBack={() => {}} onDocumentLink={onDocumentLink} />));
  try {
    await render(first);
    await render(second);
    expect(opened.map(row => row.destroyed)).toEqual([false]);
    expect(asked).toHaveLength(1);
    opened[0].click!({ url: 'https://workbox.feishu.cn/wiki/Linked' });
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledWith('https://workbox.feishu.cn/wiki/Linked');
  } finally {
    restore();
    delete window.DocComponentSdk;
    Reflect.deleteProperty(window, 'isSecureContext');
  }
});

test('the Feishu state is kept when the ticket is renewed', async () => {
  const state: FeishuState = { enabled: true, connection: 'connected', machines: [], bindings: [] };
  const { restore } = answerRequests({ '/api/feishu': state });
  function Probe({ token }: { token: string }) { return <output>{useFeishu(token).state?.connection ?? 'unknown'}</output>; }
  const seen: string[] = [];
  const observer = new MutationObserver(() => { seen.push(host.textContent!); });
  observer.observe(host, { childList: true, subtree: true, characterData: true });
  const render = (token: string) => act(async () => root.render(<FeishuEnabled.Provider value><Probe token={token} /></FeishuEnabled.Provider>));
  try {
    await render('one');
    await vi.waitFor(() => expect(host.textContent).toBe('connected'));
    seen.length = 0;
    await render('two');
    expect([host.textContent, seen]).toEqual(['connected', []]);
  } finally { observer.disconnect(); restore(); }
});

test('a Markdown tab asks for the Feishu state only while it can be seen, and at once when it is shown again', async () => {
  const state: FeishuState = { enabled: true, connection: 'connected', machines: [], bindings: [] };
  const { asked, restore } = answerRequests({ '/api/feishu': state });
  const client = createDocClient(null);
  let page: DocumentVisibilityState = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => page);
  vi.useFakeTimers();
  const show = (visible: boolean) => act(async () => root.render(<FeishuEnabled.Provider value>
    <MarkdownPreview client={client} machineId="workbox" path="/w/notes.md" visible={visible} selectionSeq={0} onInsertPath={undefined} sitePreview={undefined} />
  </FeishuEnabled.Provider>));
  const background = (next: DocumentVisibilityState) => act(async () => { page = next; document.dispatchEvent(new Event('visibilitychange')); });
  /** 这几秒里发了几次。 */
  const during = async (ms: number) => { const before = asked.length; await act(() => vi.advanceTimersByTimeAsync(ms)); return asked.length - before; };
  const button = () => [...host.querySelectorAll('button')].some(b => b.textContent === '飞书同步');
  try {
    await show(false);
    expect([asked.length, await during(20_000)]).toEqual([1, 0]);
    expect(button()).toBe(true);
    await show(true);
    expect([asked.length, await during(20_000)]).toEqual([2, 4]);
    await background('hidden');
    expect([asked.length, await during(20_000)]).toEqual([6, 0]);
    expect(button()).toBe(true);
    await background('visible');
    expect(asked).toHaveLength(7);
  } finally { vi.useRealTimers(); vi.restoreAllMocks(); restore(); }
});

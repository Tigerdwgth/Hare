import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { act, Profiler } from 'react';
import { createRoot } from 'react-dom/client';
import { AnnotationPanel } from '../src/docs/AnnotationPanel';
import { locateQuote, quoteOf, quoteRange, quoteRanges } from '../../annotation-dom.mts';
import { requireServer } from './support/server-source';
import { FakeWebSocket } from './support/dashboard-harness.js';

const { startAnnotationDemo } = requireServer('../../tests/helpers/annotation-demo.mts');
let demo: Awaited<ReturnType<typeof startAnnotationDemo>>;
beforeAll(async () => {
  demo = await startAnnotationDemo();
}, 60000);
afterAll(async () => {
  if (demo) await demo.close();
});
async function until(predicate: () => boolean) {
  const end = Date.now() + 7000;
  while (!predicate()) {
    if (Date.now() > end) throw new Error('Annotation UI did not update');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
}
test('select, annotate, reply, edit, delete, resolve, locate after edits and send to the folder agent', async () => {
  const ws = await demo.h.browser('alice'),
    host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = async (text: string) =>
    act(async () =>
      root.render(
        <AnnotationPanel
          online
          ws={ws}
          machineId="workbox"
          path={demo.md}
          folderId={demo.folder.id}
          sessions={[{ machineId: 'workbox', sessionId: 'review', folderId: demo.folder.id, agent: 'codex' }]}
        >
          <div className="md-body">{text}</div>
        </AnnotationPanel>,
      ),
    );
  const button = (label: string) =>
    Array.from(host.querySelectorAll('button')).find((el) => el.textContent === label && !el.disabled);
  const click = async (label: string) => {
    await until(() => !!button(label));
    await act(async () => button(label)!.click());
  };
  const fill = async (label: string, text: string) =>
    act(async () => {
      const field = host.querySelector(`textarea[aria-label="${label}"]`)!;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, text);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  try {
    await render('Release on Friday.');
    const text = host.querySelector('.md-body')!.firstChild!,
      range = document.createRange();
    range.setStart(text, 11);
    range.setEnd(text, 17);
    await act(async () => {
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
    await click('批注');
    await fill('批注', 'Check this date');
    ws.pause();
    await click('添加');
    await fill('批注', 'Another note');
    ws.resume();
    await until(() => host.querySelector('.annotation-comment p')?.textContent === 'Check this date');
    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="批注"]')?.value).toBe('Another note');
    await click('取消');
    await fill('回复', 'Friday confirmed');
    ws.pause();
    await click('回复');
    await fill('回复', 'Next reply');
    ws.resume();
    await until(() => host.querySelectorAll('.annotation-comment').length === 2);
    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="回复"]')!.value).toBe('Next reply');
    // 正在写的回复不被「编辑」冲掉：取消、保存之后都还在
    const box = (label: string) => host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${label}"]`)!;
    await click('编辑批注');
    expect(box('编辑批注').value).toBe('Check this date');
    await click('取消');
    expect(box('回复').value).toBe('Next reply');
    await click('编辑批注');
    await fill('编辑批注', 'Check the date');
    await click('保存');
    await until(() => host.querySelector('.annotation-comment p')?.textContent === 'Check the date' && !!box('回复'));
    expect(box('回复').value).toBe('Next reply');
    await click('编辑批注');
    await fill('编辑批注', 'Confirmed');
    ws.pause();
    await click('保存');
    await fill('编辑批注', 'Another edit');
    ws.resume();
    await until(() => host.querySelector('.annotation-comment p')?.textContent === 'Confirmed');
    expect(host.querySelector<HTMLTextAreaElement>('textarea[aria-label="编辑批注"]')?.value).toBe('Another edit');
    await click('取消');
    await click('删除条目');
    await until(() => host.querySelectorAll('.annotation-comment').length === 1);
    await click('标记已解决');
    await click('重新打开');
    await render('New section. Release on Friday.');
    const quote = demo.h.relay.localDocs.store.list('workbox', demo.md)[0].quote;
    expect(quoteRange(host.querySelector('.md-body')!, quote)?.toString()).toBe('Friday');
    await render('Release date pending.');
    await until(() => host.textContent!.includes('原文已变化'));
    expect(host.querySelector('.quote-link')?.textContent).toContain('Friday');
    await click('交给 agent');
    await until(() => host.textContent!.includes('已发送到会话'));
  } finally {
    await act(async () => root.unmount());
    host.remove();
    ws.close();
  }
});

test('a surviving prefix anchors repeated text when the paragraph moves and its ending changes', () => {
  const text = 'Next Friday. New section. Release on Friday at noon.';
  expect(locateQuote(text, { exact: 'Friday', prefix: 'Release on ', suffix: '.', start: 11 })).toBe(
    text.lastIndexOf('Friday'),
  );
});

test('AnnotationPanel mounts listeners once, skips redundant missing re-renders, and guards detached ranges', async () => {
  const ws = await demo.h.browser('alice');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  let renders = 0;
  const winAdd = vi.spyOn(window, 'addEventListener');
  const docAdd = vi.spyOn(document, 'addEventListener');
  try {
    await act(async () =>
      root.render(
        <Profiler id="ann" onRender={() => { renders++; }}>
          <AnnotationPanel online ws={ws} machineId="workbox" path={demo.md} folderId={demo.folder.id} sessions={[]}>
            <div className="md-body"><p>Release on Friday.</p></div>
          </AnnotationPanel>
        </Profiler>,
      ),
    );
    await until(() => host.querySelectorAll('[data-thread]').length > 0);
    const msgAddsBefore = winAdd.mock.calls.filter(([type]) => type === 'message').length;
    const selAddsBefore = docAdd.mock.calls.filter(([type]) => type === 'selectionchange').length;
    expect(msgAddsBefore).toBe(1);
    expect(selAddsBefore).toBe(1);

    // 真实回复触发 threads 更新，不应反复重新注册 window/document 监听
    const currentThreads = demo.h.relay.localDocs.store.list('workbox', demo.md);
    const beforeComments = host.querySelectorAll('.annotation-comment').length;
    await ws.req(
      'doc_annotation',
      { machineId: 'workbox', path: demo.md, action: 'reply', threadId: currentThreads[0].id, text: 'listener check' },
      ['doc_annotation_result'],
    );
    await until(() => host.querySelectorAll('.annotation-comment').length === beforeComments + 1);
    expect(winAdd.mock.calls.filter(([type]) => type === 'message').length).toBe(1);
    expect(docAdd.mock.calls.filter(([type]) => type === 'selectionchange').length).toBe(1);

    // 无关 DOM 变动（如 Mermaid 异步插节点）且 missing 未变化时不触发额外重渲染
    const rendersBeforeMutation = renders;
    await act(async () => {
      const extra = document.createElement('div');
      extra.textContent = 'diagram rendered';
      host.querySelector('.md-body')!.appendChild(extra);
      await new Promise((r) => setTimeout(r, 30));
    });
    expect(renders).toBe(rendersBeforeMutation);

    // 定位批注时若缓存的文本节点已脱离 DOM，不能抛 TypeError
    const quoteBtn = host.querySelector<HTMLButtonElement>('.quote-link');
    expect(quoteBtn).toBeTruthy();
    host.querySelector('.md-body p')!.remove();
    expect(() => quoteBtn!.click()).not.toThrow();
  } finally {
    winAdd.mockRestore();
    docAdd.mockRestore();
    await act(async () => root.unmount());
    host.remove();
    ws.close();
  }
});

test('同一篇文档开在两个面板里：关掉一个，另一个照样收到新批注', async () => {
  const ws = await demo.h.browser('alice');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = (panels: string[]) => act(async () => root.render(panels.map(id => (
    <section key={id} id={id}>
      <AnnotationPanel online ws={ws} machineId="workbox" path={demo.html} folderId={null} sessions={[]}><p>Verification</p></AnnotationPanel>
    </section>
  ))));
  const change = (fields: object) => ws.req('doc_annotation', { machineId: 'workbox', path: demo.html, ...fields }, ['doc_annotation_result']);
  const shown = (id: string, text: string) => !!host.querySelector(`#${id}`)?.textContent?.includes(text);
  const quote = { exact: 'Verification', prefix: '', suffix: '', start: 0 };
  try {
    await render(['first', 'second']);
    await act(async () => { await change({ action: 'create', quote, text: 'Both open' }); });
    await until(() => shown('first', 'Both open') && shown('second', 'Both open'));
    await render(['second']);
    await act(async () => { await change({ action: 'create', quote, text: 'One left' }); });
    await until(() => shown('second', 'One left'));
    await render([]);
    await act(async () => { await change({ action: 'create', quote, text: 'None left' }); });
    expect(ws.msgs.some((m: { type: string; threads?: unknown }) => m.type === 'doc_annotations' && JSON.stringify(m.threads).includes('None left'))).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    ws.close();
  }
});

test('点标着评论的字是去看那条评论，底下的流程图不再接这一下；字里的链接、折叠块照常', async () => {
  const ws = await demo.h.browser('alice');
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host), { getClientRects } = Range.prototype, { scrollIntoView } = Element.prototype;
  // jsdom 没有这两样
  Range.prototype.getClientRects = () => [{ left: 0, right: 50, top: 0, bottom: 20 }] as unknown as DOMRectList;
  Element.prototype.scrollIntoView = () => {};
  /** taken：到了正文那儿，别人已经接过这一下；thread：焦点到了哪条评论 */
  const click = (selector: string, clientX: number) => {
    let taken: boolean | undefined;
    (document.activeElement as HTMLElement).blur();
    host.querySelector('.md-body')!.addEventListener('click', e => { taken = e.defaultPrevented; e.preventDefault(); }, { once: true });
    host.querySelector(selector)!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX, clientY: 10 }));
    return { taken, thread: (document.activeElement as HTMLElement).dataset.thread };
  };
  try {
    await act(async () => root.render(
      <AnnotationPanel online ws={ws} machineId="workbox" path={demo.md} folderId={null} sessions={[]}>
        <div className="md-body">
          <div className="md-mermaid"><svg><text>Place an order</text></svg></div>
          <p><a href="notes.md">Notes</a></p><details><summary>More</summary></details>
        </div>
      </AnnotationPanel>,
    ));
    await act(async () => { await ws.req('doc_annotation', { machineId: 'workbox', path: demo.md, action: 'create', quote: { exact: 'Place an order', prefix: '', suffix: '', start: 0 }, text: 'Which one?' }, ['doc_annotation_result']); });
    await until(() => !!host.textContent?.includes('Which one?'));
    const { taken, thread } = click('text', 10);
    expect([taken, typeof thread]).toEqual([true, 'string']);
    for (const selector of ['a', 'summary']) expect(click(selector, 10)).toEqual({ taken: false, thread });
    expect(click('text', 90)).toEqual({ taken: false, thread: undefined });
  } finally {
    Object.assign(Range.prototype, { getClientRects });
    Object.assign(Element.prototype, { scrollIntoView });
    await act(async () => root.unmount());
    host.remove();
    ws.close();
  }
});

test('换过来的连接还在握手（手机版重连）：连上了才订阅，不报断线', async () => {
  const ws = new FakeWebSocket('ws://relay.example.com/ws');
  ws.readyState = FakeWebSocket.CONNECTING;
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <AnnotationPanel online ws={ws as unknown as WebSocket} machineId="workbox" path="/w/notes.md" folderId={null} sessions={[]}><p>Notes</p></AnnotationPanel>,
    ));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await act(async () => ws.open());
    expect(ws.sent).toMatchObject([{ type: 'doc_annotation', action: 'subscribe', machineId: 'workbox', path: '/w/notes.md' }]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test('派给谁：名字和侧栏一样，带上机器；自动起的编号放在提示里', async () => {
  const ws = await demo.h.browser('alice');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  try {
    await ws.req('doc_annotation', { machineId: 'workbox', path: demo.html, action: 'create', quote: { exact: 'Verification', prefix: '', suffix: '', start: 0 }, text: 'Who takes this?' },
      ['doc_annotation_result']);
    await act(async () => root.render(
      <AnnotationPanel online ws={ws} machineId="workbox" path={demo.html} folderId={null} sessions={[
        { machineId: 'workbox', sessionId: 'cc-1a2b3c', cwd: '/home/alice/shop', agent: 'claude', mtime: 3 },
        { machineId: 'laptop-a.example.com', sessionId: 'cc-4d5e6f', cwd: '/home/alice/shop', agent: 'claude', mtime: 2 },
        { machineId: 'workbox', sessionId: 'review', cwd: '/home/alice/shop', agent: 'codex', mtime: 1 },
      ]}><p>Verification</p></AnnotationPanel>,
    ));
    await until(() => host.querySelectorAll('[data-thread]').length > 0);
    expect([...host.querySelector('[data-thread] select')!.querySelectorAll('option')].map((o) => [o.textContent, o.title])).toEqual([
      ['workbox/shop · claude', 'workbox/cc-1a2b3c'], ['laptop-a/shop · claude', 'laptop-a.example.com/cc-4d5e6f'], ['workbox/review · codex', 'workbox/review'],
    ]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    ws.close();
  }
});

test('拖着选字时不遍历正文；点「批注」才取原文，点之前选区没了也照样用刚才那一段', async () => {
  const ws = await demo.h.browser('alice');
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const walks = vi.spyOn(document, 'createTreeWalker');
  try {
    await act(async () => root.render(
      <AnnotationPanel online ws={ws} machineId="workbox" path={demo.md} folderId={null} sessions={[]}>
        <div className="md-body">{Array.from({ length: 50 }, (_, i) => <p key={i}>Paragraph {i} text.</p>)}</div>
      </AnnotationPanel>,
    ));
    const text = host.querySelectorAll('.md-body p')[20].firstChild!;
    walks.mockClear();
    for (let end = 1; end <= 9; end++) {
      await act(async () => {
        getSelection()!.setBaseAndExtent(text, 0, text, end);
        document.dispatchEvent(new Event('selectionchange'));
      });
    }
    expect(walks.mock.calls.filter(([, show]) => show === NodeFilter.SHOW_TEXT)).toEqual([]);
    const annotate = host.querySelector<HTMLButtonElement>('.annotation-float')!;
    getSelection()!.removeAllRanges();   // 有的浏览器按下按钮时选区先没了
    await act(async () => annotate.click());
    expect(host.querySelector('.annotation-list blockquote')?.textContent).toBe('Paragraph');
  } finally {
    walks.mockRestore();
    await act(async () => root.unmount());
    host.remove();
    ws.close();
  }
});

test('任意选区的原文、起点和前后文都和正文对得上，一次定位多条与逐条定位一致', () => {
  const body = document.createElement('div');
  body.innerHTML = Array.from({ length: 12 }, (_, i) => `<p>Line ${i} <b>bold ${i}</b><code>x</code> tail</p><style>.a${i}{}</style>`).join('');
  document.body.append(body);
  body.querySelectorAll('style').forEach(style => style.remove());
  const all = body.textContent!, nodes: Text[] = [];
  const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  const quotes = [];
  let seed = 7;
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let i = 0; i < 200; i++) {
    const range = document.createRange();
    const a = nodes[random(nodes.length)], b = nodes[random(nodes.length)];
    range.setStart(a, random(a.length + 1));
    range.setEnd(b, random(b.length + 1));   // 终点在起点前面时起点会跟过去，成了空选区
    if (i % 5 === 0) range.setEndAfter(b.parentElement!);   // 三击选段落：终点落在元素上
    const quote = quoteOf(body, range), exact = range.toString();
    if (!exact.trim()) { expect(quote).toBeNull(); continue; }
    const before = document.createRange();
    before.setStart(body, 0);
    before.setEnd(range.startContainer, range.startOffset);
    const start = before.toString().length;
    expect(quote).toEqual({ exact, start, prefix: all.slice(Math.max(0, start - 32), start), suffix: all.slice(start + exact.length, start + exact.length + 32) });
    quotes.push(quote!);
  }
  const located = quoteRanges(body, quotes);
  expect(located.map(range => range!.toString())).toEqual(quotes.map(quote => quote.exact));
  expect(quoteRanges(body, [quotes[0], { exact: 'gone', prefix: '', suffix: '', start: 0 }])[1]).toBeNull();
  body.remove();
});

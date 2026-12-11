import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { act, Profiler } from 'react';
import { createRoot } from 'react-dom/client';
import { AnnotationPanel } from '../src/docs/AnnotationPanel';
import { locateQuote, quoteRange } from '../../annotation-dom.mts';
import { requireServer } from './support/server-source';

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
          <AnnotationPanel ws={ws} machineId="workbox" path={demo.md} folderId={demo.folder.id} sessions={[]}>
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

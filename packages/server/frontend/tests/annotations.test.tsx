import { afterAll, beforeAll, expect, test } from 'vitest';
import { act } from 'react';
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

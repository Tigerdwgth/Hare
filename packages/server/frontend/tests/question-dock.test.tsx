// When the last question is answered its area leaves the page. The browser tells the observer of its size about that in the next
// frame, which on a busy phone comes before React has cleaned up. Real React; the moment is made with a layout effect.
import { act, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, test, vi } from 'vitest';
import { useQuestionDock } from '../src/mobile/question-dock';

test('the area of the questions goes away without an error', () => {
  let resized = () => {};
  vi.stubGlobal('ResizeObserver', class { constructor(told: () => void) { resized = told; } observe() {} disconnect() {} });
  document.elementFromPoint = () => null;
  const question = { id: 'q1', from: { machineId: 'workbox', sessionId: 'notes' } }, none: typeof question[] = [];
  const told: (string | undefined)[] = [];
  function Page({ questions }: { questions: typeof question[] }) {
    const { area, shown } = useQuestionDock(questions, null);
    useLayoutEffect(() => { resized(); told.push(area.current?.tagName); });
    return shown.length ? <section ref={area}><p data-question="">Ship it?</p></section> : null;
  }
  const root = createRoot(document.createElement('div'));
  act(() => root.render(<Page questions={[question]} />));
  act(() => root.render(<Page questions={none} />));
  expect([told[0], told.at(-1)]).toEqual(['SECTION', undefined]);
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test } from 'vitest';
import { useDocumentTitle, type TitleSession } from '../src/useDocumentTitle';
import { useT } from '../src/i18n/react';
import { chooseLocale } from '../src/i18n/store';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const host = document.createElement('div');
const root = createRoot(host);
function Page({ session, board = false, waiting = 0 }: { session?: TitleSession | null; board?: boolean; waiting?: number }) {
  const t = useT();
  useDocumentTitle(session, board ? t('dashboard.viewTasks') : undefined, waiting);
  return null;
}
afterEach(async () => { await act(() => root.render(null)); });
const session = { machineId: 'workbox.example.com', sessionId: 'new-claude-123', cwd: '/tmp/demo' };

test('switching sessions and machines, rename, directory display name, close and stop', async () => {
  await act(() => root.render(<Page session={session} />));
  expect(document.title).toBe('demo · workbox — Hare');
  await act(() => root.render(<Page session={{ ...session, sessionId: 'review' }} />));
  expect(document.title).toBe('review · workbox — Hare');
  await act(() => root.render(<Page session={{ ...session, machineId: 'laptop-a', sessionId: 'review' }} />));
  expect(document.title).toBe('review · laptop-a — Hare');
  await act(() => root.render(<Page session={null} />));
  expect(document.title).toBe('Hare');
});

test('sidebar waiting flag appears and clears; unmount restores Hare', async () => {
  await act(() => root.render(<Page session={{ ...session, statusPhase: 'question' }} />));
  expect(document.title).toBe('● demo · workbox — Hare');
  await act(() => root.render(<Page session={{ ...session, statusPhase: 'idle' }} />));
  expect(document.title).toBe('demo · workbox — Hare');
  await act(() => root.render(null));
  expect(document.title).toBe('Hare');
});

test('whole-page view overrides a session and reacts to language changes', async () => {
  await act(() => chooseLocale('zh-CN'));
  await act(() => root.render(<Page session={session} board />));
  expect(document.title).toBe('看板 — Hare');
  await act(() => chooseLocale('en'));
  expect(document.title).toBe('Tasks — Hare');
  await act(() => root.render(<Page />));
  expect(document.title).toBe('Hare');
});

test('waiting count prefixes every title as (N) and disappears at zero', async () => {
  await act(() => root.render(<Page session={session} waiting={2} />));
  expect(document.title).toBe('(2) demo · workbox — Hare');
  await act(() => root.render(<Page session={session} board waiting={2} />));
  expect(document.title).toMatch(/^\(2\) .+ — Hare$/);
  await act(() => root.render(<Page session={null} waiting={1} />));
  expect(document.title).toBe('(1) Hare');
  await act(() => root.render(<Page session={session} waiting={0} />));
  expect(document.title).toBe('demo · workbox — Hare');
});

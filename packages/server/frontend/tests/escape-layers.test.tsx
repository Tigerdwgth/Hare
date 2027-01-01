// Esc closes one layer at a time, and never the one an input method or a closer handler has already used it for.
// The real hook (useEscape) and components (TerminalComposer, ContextMenu), real key events.
import { act } from 'react';
import type { ComponentType, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import TerminalComposerJs from '../src/TerminalComposer.jsx';
import ContextMenu from '../src/ContextMenu.jsx';
import type { ComposerDraft } from '../src/composer-draft';
import { draftOf } from '../src/composer-draft';
import { createDraftStore } from '../src/composer-drafts';
import { NO_ATTACHMENTS } from './support/composer';
import { ELSEWHERE, HalfPlace, HERE } from '../src/split/half-place';
import { useDialogFocus, useEscape } from '../src/useDialogFocus';
import { ThemeContext, DARK } from '../src/theme.js';
import { must } from './support/dom';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// JS components whose optional props the type inference does not see (docs/typescript.md 4.3)
const TerminalComposer = TerminalComposerJs as unknown as ComponentType<{
  draft: ComposerDraft; onSendText(text: string): boolean; onBeforeSendLine(): void; isBracketedPaste(): boolean;
}>;

let host: HTMLDivElement; let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const render = (node: ReactNode) => act(() => root.render(<ThemeContext.Provider value={DARK}>{node}</ThemeContext.Provider>));
const press = (target: EventTarget, init: KeyboardEventInit = {}) => act(() => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init }));
});
/** The two ways a browser reports a key that belongs to the input method. */
const COMPOSING: [string, KeyboardEventInit][] = [['isComposing', { isComposing: true }], ['keyCode 229', { keyCode: 229 }]];

function Drawer({ onClose }: { onClose: () => void }) { useEscape(onClose); return <aside>drawer</aside>; }

describe('Escape while an input method is composing', () => {
  test.each(COMPOSING)('keeps the drawer (%s)', (_name, init) => {
    const onClose = vi.fn();
    render(<Drawer onClose={onClose} />);
    press(document.body, init);
    expect(onClose).not.toHaveBeenCalled();
    press(document.body);
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe('Escape closes only the layer on top', () => {
  test('interrupting an agent from the composer leaves the drawer open', () => {
    const sent: string[] = [], onClose = vi.fn();
    render(<><Drawer onClose={onClose} /><TerminalComposer draft={draftOf(createDraftStore(), 'workbox', 'notes')} onSendText={(text: string) => { sent.push(text); return true; }} onBeforeSendLine={() => {}} isBracketedPaste={() => true} {...NO_ATTACHMENTS} /></>);
    press(must([...host.querySelectorAll('textarea')].at(-1), 'composer'));
    expect(sent).toEqual(['\x1b']);
    expect(onClose).not.toHaveBeenCalled();
  });

  test('a context menu over the drawer', () => {
    const onDrawer = vi.fn(), onMenu = vi.fn();
    const items = [{ label: 'Stop', onClick: () => {} }];
    render(<><Drawer onClose={onDrawer} /><ContextMenu x={1} y={1} items={items} onClose={onMenu} /></>);
    press(must(document.activeElement, 'menu row'));
    expect(onMenu).toHaveBeenCalledOnce();
    expect(onDrawer).not.toHaveBeenCalled();
  });

  test('of two drawers without focus the newer one goes first', () => {
    const older = vi.fn(), newer = vi.fn();
    render(<><Drawer onClose={older} /></>);
    render(<><Drawer onClose={older} /><div><Drawer onClose={newer} /></div></>);
    press(document.body);
    expect(newer).toHaveBeenCalledOnce();
    expect(older).not.toHaveBeenCalled();
  });
});

test('side by side, Escape closes the newest drawer of the half that has the keyboard', () => {
  const left = { older: vi.fn(), newer: vi.fn() }, right = vi.fn();
  const show = (active: 'left' | 'right', layers = 3) => render(<>
    <HalfPlace.Provider value={active === 'left' ? HERE : ELSEWHERE}>
      <Drawer onClose={left.older} />{layers > 1 && <Drawer onClose={left.newer} />}
    </HalfPlace.Provider>
    <HalfPlace.Provider value={active === 'right' ? HERE : ELSEWHERE}>{layers > 2 && <Drawer onClose={right} />}</HalfPlace.Provider>
  </>);
  const calls = () => [left.older, left.newer, right].map(close => close.mock.calls.length);
  show('left', 1);
  show('left', 2);
  show('left', 3);
  press(document.body);
  expect(calls()).toEqual([0, 1, 0]);
  show('right');
  press(document.body);
  expect(calls()).toEqual([0, 1, 1]);
  // back again: which one was opened first has not changed
  show('left');
  press(document.body);
  expect(calls()).toEqual([0, 2, 1]);
  show('right', 2);
  press(document.body);
  expect(calls()).toEqual([0, 2, 1]);
});

test('a sheet keeps to its half of a tablet: neither Escape nor Tab of the other half is for it, and closing it leaves the keyboard there', () => {
  function Sheet({ onClose }: { onClose: () => void }) { return <div ref={useDialogFocus(onClose)} role="dialog"><button type="button">first</button><button type="button">last</button></div>; }
  // jsdom has no layout: without a box nothing can take the focus
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList);
  const onClose = vi.fn();
  const show = (active: 'left' | 'right', open: boolean) => render(<>
    <input aria-label="left field" /><input aria-label="right field" />
    <HalfPlace.Provider value={active === 'left' ? HERE : ELSEWHERE}>{open && <Sheet onClose={onClose} />}</HalfPlace.Provider>
  </>);
  const field = (side: string) => must(host.querySelector<HTMLInputElement>(`[aria-label="${side} field"]`), 'field');
  show('left', false);
  field('left').focus();
  show('left', true);
  expect(document.activeElement?.textContent).toBe('first');
  show('right', true);
  field('right').focus();
  press(field('right'));
  press(field('right'), { key: 'Tab' });
  expect(onClose).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(field('right'));
  show('right', false);
  expect(document.activeElement).toBe(field('right'));
  // in its own half it closes on Escape and gives the focus back
  field('left').focus();
  show('left', true);
  press(must(document.activeElement, 'button'));
  expect(onClose).toHaveBeenCalledOnce();
  show('left', false);
  expect(document.activeElement).toBe(field('left'));
  vi.restoreAllMocks();
});

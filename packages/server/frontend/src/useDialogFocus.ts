import { useEffect, useLayoutEffect, useRef } from 'react';
import { useBackLayer } from './back-stack';
import { useKeysHere } from './split/half-place';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';

/** With two halves side by side (docs/split-view.md) a sheet belongs to its half: the keys of the other half are not for it. */
const dialogStack: { here: ReturnType<typeof useKeysHere> }[] = [];
const tabStops = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

/**
 * True when a key press is not ours to act on: the input method is using it (Safari reports the key that ends a
 * composition only through keyCode 229), or something closer to the focus has already handled it.
 */
export function ignoreKey(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229 || event.defaultPrevented;
}

/** onKeyDown of a panel that floats over others and contains the focus: Escape closes it, and only it. */
export function closeOnEscape(onClose: () => void) {
  return (event: ReactKeyboardEvent) => {
    if (event.key !== 'Escape' || ignoreKey(event.nativeEvent)) return;
    event.preventDefault();
    onClose();
  };
}

/**
 * Props of an overlay that closes when it is clicked beside its dialog. A press that starts inside the dialog and is
 * released outside (selecting text) also ends in a click on the overlay; that one must not close it.
 */
export function useOverlayClose(onClose: () => void) {
  const pressed = useRef(false);
  return {
    onPointerDown: (event: ReactPointerEvent) => { pressed.current = event.target === event.currentTarget; },
    onClick: (event: ReactMouseEvent) => { if (pressed.current && event.target === event.currentTarget) onClose(); },
  };
}

const escapeStack: ReturnType<typeof useKeysHere>[] = [];

/**
 * Escape closes a drawer or page that does not hold the focus. The newest one goes first; undefined = not listening.
 * With two halves side by side (docs/split-view.md) it is the newest one of the half that has the keyboard.
 */
export function useEscape(onEscape: (() => void) | undefined) {
  const run = useRef(onEscape), here = useKeysHere();
  useLayoutEffect(() => { run.current = onEscape; });
  const active = onEscape !== undefined;
  useEffect(() => {
    if (!active) return undefined;
    escapeStack.push(here);
    function handle(event: KeyboardEvent) {
      if (event.key !== 'Escape' || escapeStack.findLast(layer => layer.current) !== here || ignoreKey(event)) return;
      event.preventDefault();
      run.current!();
    }
    window.addEventListener('keydown', handle);
    return () => {
      escapeStack.splice(escapeStack.indexOf(here), 1);
      window.removeEventListener('keydown', handle);
    };
  }, [active, here]);
}

/** Keep keyboard interaction in the top modal and return focus to its opener on dismissal. */
export function useDialogFocus<E extends HTMLElement = HTMLDivElement>(onClose: () => void) {
  const ref = useRef<E>(null), here = useKeysHere();
  useBackLayer(true, onClose);
  const close = useRef(onClose);
  useLayoutEffect(() => { close.current = onClose; }, [onClose]);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const opener = document.activeElement;
    if (dialog instanceof HTMLDialogElement) dialog.showModal();
    const items = () => [...dialog.querySelectorAll<HTMLElement>(tabStops)].filter(el => el.getClientRects().length);
    const layer = { here };
    dialogStack.push(layer);
    if (here.current && !dialog.contains(document.activeElement)) items()[0]?.focus({preventScroll:true});
    function handle(event: KeyboardEvent) {
      if (dialogStack.findLast(other => other.here.current) !== layer || ignoreKey(event)) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close.current();
      } else if (event.key === 'Tab') {
        const stops = items(), first = stops[0], last = stops.at(-1);
        if (!dialog.contains(document.activeElement) || document.activeElement === (event.shiftKey ? first : last)) {
          event.preventDefault();
          (event.shiftKey ? last : first)?.focus();
        }
      }
    }
    document.addEventListener('keydown', handle);
    return () => {
      dialogStack.splice(dialogStack.indexOf(layer),1);
      document.removeEventListener('keydown', handle);
      if (dialog instanceof HTMLDialogElement) dialog.close();
      if (here.current && opener instanceof HTMLElement && opener.isConnected) opener.focus({preventScroll:true});
    };
  }, [here]);
  return ref;
}

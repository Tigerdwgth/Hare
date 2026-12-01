import { useLayoutEffect, useRef } from 'react';

const dialogStack: HTMLElement[] = [];
const tabStops = 'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex="-1"])';

/** Keep keyboard interaction in the top modal and return focus to its opener on dismissal. */
export function useDialogFocus<E extends HTMLElement = HTMLDivElement>(onClose: () => void) {
  const ref = useRef<E>(null);
  const close = useRef(onClose);
  useLayoutEffect(() => { close.current = onClose; }, [onClose]);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const opener = document.activeElement;
    if (dialog instanceof HTMLDialogElement) dialog.showModal();
    const items = () => [...dialog.querySelectorAll<HTMLElement>(tabStops)].filter(el => el.getClientRects().length);
    dialogStack.push(dialog);
    if (!dialog.contains(document.activeElement)) items()[0]?.focus({preventScroll:true});
    function handle(event: KeyboardEvent) {
      if (dialogStack.at(-1) !== dialog || event.isComposing || event.defaultPrevented) return;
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
      dialogStack.splice(dialogStack.indexOf(dialog),1);
      document.removeEventListener('keydown', handle);
      if (dialog instanceof HTMLDialogElement) dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({preventScroll:true});
    };
  }, []);
  return ref;
}

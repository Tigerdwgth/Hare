import { useLayoutEffect, useRef } from 'react';

/** Ref of a panel that floats over the page without being modal: when it closes with the focus inside, its opener gets it back. */
export function useReturnFocus<E extends HTMLElement = HTMLDivElement>() {
  const ref = useRef<E>(null);
  useLayoutEffect(() => {
    const panel = ref.current!;
    const opener = document.activeElement;
    return () => {
      const focused = document.activeElement;
      if (focused !== document.body && !panel.contains(focused)) return;
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({preventScroll:true});
    };
  }, []);
  return ref;
}

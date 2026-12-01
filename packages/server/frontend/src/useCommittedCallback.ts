import { useCallback, useLayoutEffect, useRef } from 'react';

/** A stable UI event handler that acts on the latest committed dashboard state. */
export function useCommittedCallback<A extends unknown[], R>(callback: (...args: A) => R) {
  const current = useRef(callback);
  useLayoutEffect(() => { current.current = callback; }, [callback]);
  return useCallback((...args: A) => current.current(...args), []);
}

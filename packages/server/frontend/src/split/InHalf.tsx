import { useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { HalfPlace } from './half-place';

/** 整页和底部面板：有框（half-place.ts）就放进框里，没有就放在 otherwise 里，也没给就留在原处 */
export default function InHalf({ children, otherwise }: { children: ReactNode; otherwise?: HTMLElement }) {
  const target = useContext(HalfPlace)?.frame ?? otherwise;
  return target ? createPortal(children, target) : children;
}

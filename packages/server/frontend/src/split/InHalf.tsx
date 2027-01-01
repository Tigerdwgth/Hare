import { useContext, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { HalfPlace } from './half-place';

/** 底部面板：有框（half-place.ts）就放进框里，没有就留在原处 */
export default function InHalf({ children }: { children: ReactNode }) {
  const frame = useContext(HalfPlace)?.frame;
  return frame ? createPortal(children, frame) : children;
}

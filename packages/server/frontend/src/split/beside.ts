import { createContext } from 'react';
import type { Ref } from './halves';

/** 左右分屏时另一半里的会话（sessionKey）：列表里的那一行也要标出来，只是比当前的淡一些 */
export const Beside = createContext<string | null>(null);

/** 会话菜单里的「分屏打开」。放不下左右两半、没有会话可以并排时不给 */
export interface SplitWith<S> {
  onScreen: (ref: Ref) => boolean;
  open: (session: S) => void;
  /** 分着屏时给：已经在屏幕上的会话，菜单里是「左右对调」 */
  swap?: () => void;
}

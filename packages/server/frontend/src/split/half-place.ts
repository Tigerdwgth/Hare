import { createContext, useContext, useLayoutEffect, useRef } from 'react';
import type { Half } from './halves';

/**
 * 左右分屏时，一半里的内容从这里知道自己在哪。不分屏的桌面版、手机、盖住两半的对话框没有它（null）。
 * active：这一半是不是当前的（键盘在里面）。
 * id、frame：平板（/m）的每一半是一台完整的手机，有自己的顶栏、会话列表、整页和底部面板。frame 是装整页和面板的框，从屏幕顶到底；
 * 不分屏时它不成盒子（mobile.html），里面的整页照常铺满窗口。
 */
export interface Place { active: boolean; id?: Half['id']; frame?: HTMLElement | null }
export const HalfPlace = createContext<Place | null>(null);
export const HERE: Place = { active: true }, ELSEWHERE: Place = { active: false };

/** 现在按下的键（Esc、Tab、返回键）归不归这里管：分着屏时只归当前那一半。是个 ref，在事件里读：两半来回换，不能把谁先打开的次序打乱 */
export function useKeysHere() {
  const here = useContext(HalfPlace)?.active ?? true, latest = useRef(here);
  useLayoutEffect(() => { latest.current = here; });
  return latest;
}

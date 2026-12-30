import { createContext, useContext, useLayoutEffect, useRef } from 'react';

/** 左右分屏时，一半里的内容从这里知道自己那一半是不是当前的（键盘在里面）。不分屏、盖住两半的对话框没有它（null） */
export const HalfPlace = createContext<{ active: boolean } | null>(null);
export const HERE = { active: true }, ELSEWHERE = { active: false };

/** 现在按下的键归不归这里管：分着屏时只归当前那一半。是个 ref，在事件里读：两半来回换，不能把谁先打开的次序打乱 */
export function useKeysHere() {
  const here = useContext(HalfPlace)?.active ?? true, latest = useRef(here);
  useLayoutEffect(() => { latest.current = here; });
  return latest;
}

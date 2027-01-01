import { useLayoutEffect } from 'react';

/** 网页根上的一个记号，样式照着它排（mobile.html）。界面收掉时（退出登录）一起拿掉 */
export function useRootMark(name: string, on: boolean) {
  useLayoutEffect(() => {
    document.documentElement.toggleAttribute(name, on);
    return () => document.documentElement.removeAttribute(name);
  }, [name, on]);
}

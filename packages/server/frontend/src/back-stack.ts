// 返回键 / 返回手势关掉最上面的一层：抽屉、整页、底部面板、确认框、二级页。
// 每一层打开时登记自己怎么关，关掉或卸载时撤走。原生壳按 depth 决定要不要接管返回，按下时调 closeTop()。
// 不写浏览器历史：那里存着正在看的文件夹文档，菜单栏和通知的链接也会改 hash。

import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { useKeysHere } from './split/half-place';

/**
 * here：平板左右分屏时，它是不是在当前那一半里；整页的（设置、用量、确认框）总是算。
 * preview：盖住整个窗口的预览（PreviewDialog.tsx）。它画在外壳外面，外壳只能从这里知道
 */
const layers: { close(): void; here: ReturnType<typeof useKeysHere>; preview: boolean }[] = [];
const listeners = new Set<() => void>();

function changed() {
  for (const listener of [...listeners]) listener();
}

/** 现在有几层可以退 */
export const depth = () => layers.length;

/** 层数变了就调用 listener；返回退订函数 */
export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** 请最上面一层关掉自己；它可以拒绝（正在保存）。分着屏时先退当前那一半里的。返回 false = 没有层，返回键归别人 */
export function closeTop(): boolean {
  const top = layers.findLast(({ here }) => here.current) ?? layers.at(-1);
  top?.close();
  return top !== undefined;
}

/** 有没有预览盖着整个窗口 */
export const usePreviewing = () => useSyncExternalStore(subscribe, () => layers.some(layer => layer.preview));

/** 别的会话要到前面来了：预览让开。先放掉焦点，它就不会还给打开前的地方，把当前的那一半又抢回去 */
export function leavePreviews() {
  for (const { close } of layers.filter(layer => layer.preview)) {
    (document.activeElement as HTMLElement).blur();
    close();
  }
}

/** open 期间登记一层。close 总是用最近一次渲染给的那个 */
export function useBackLayer(open: boolean, close: () => void, preview = false) {
  const latest = useRef(close), here = useKeysHere();
  useLayoutEffect(() => { latest.current = close; });
  useLayoutEffect(() => {
    if (!open) return undefined;
    const layer = { close: () => latest.current(), here, preview };
    layers.push(layer);
    changed();
    return () => {
      layers.splice(layers.indexOf(layer), 1);
      changed();
    };
  }, [open, here, preview]);
}

/**
 * 整页外壳用的登记：放在内容**前面**。React 先跑子组件的效应再跑父组件的，外壳若在自己的函数体里
 * 调 useBackLayer，就会排到同时挂载的内容上面，按一次返回关掉的是整页而不是里面那一层。
 */
export function BackLayer({ onBack }: { onBack: () => void }) {
  useBackLayer(true, onBack);
  return null;
}

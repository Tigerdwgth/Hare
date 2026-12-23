// 返回键 / 返回手势关掉最上面的一层：抽屉、整页、底部面板、确认框、二级页。
// 每一层打开时登记自己怎么关，关掉或卸载时撤走。原生壳按 depth 决定要不要接管返回，按下时调 closeTop()。
// 不写浏览器历史：那里存着正在看的文件夹文档，菜单栏和通知的链接也会改 hash。

import { useLayoutEffect, useRef } from 'react';

const layers: { close(): void }[] = [];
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

/** 请最上面一层关掉自己；它可以拒绝（正在保存）。返回 false = 没有层，返回键归别人 */
export function closeTop(): boolean {
  const top = layers.at(-1);
  top?.close();
  return top !== undefined;
}

/** open 期间登记一层。close 总是用最近一次渲染给的那个 */
export function useBackLayer(open: boolean, close: () => void) {
  const latest = useRef(close);
  useLayoutEffect(() => { latest.current = close; });
  useLayoutEffect(() => {
    if (!open) return undefined;
    const layer = { close: () => latest.current() };
    layers.push(layer);
    changed();
    return () => {
      layers.splice(layers.indexOf(layer), 1);
      changed();
    };
  }, [open]);
}

/**
 * 整页外壳用的登记：放在内容**前面**。React 先跑子组件的效应再跑父组件的，外壳若在自己的函数体里
 * 调 useBackLayer，就会排到同时挂载的内容上面，按一次返回关掉的是整页而不是里面那一层。
 */
export function BackLayer({ onBack }: { onBack: () => void }) {
  useBackLayer(true, onBack);
  return null;
}

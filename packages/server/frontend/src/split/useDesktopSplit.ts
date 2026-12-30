import { useCallback, useEffect, useRef, useState } from 'react';
import { NO_SESSION } from '../docs/doc-tabs';
import { isSameSession, sessionKey } from '../session-key';
import { foremost, isSplit, MIN_SIDE_PX, withoutPages, type Ref } from './halves';
import { SIDES, type SideName } from './side';
import { loadFraction, loadHalves, saveFraction, saveHalves } from './stored-halves';


/** attachRow 当作 ref 挂在「终端 + 文档面板」那一行上，rowWidth 是它有多宽 */
function useRowWidth() {
  const row = useRef<HTMLElement | null>(null), observer = useRef<ResizeObserver>(undefined);
  const [rowWidth, setRowWidth] = useState(0);
  const attachRow = useCallback((el: HTMLElement | null) => {
    observer.current?.disconnect();
    row.current = el;
    if (!el) return;
    const measure = () => setRowWidth(el.getBoundingClientRect().width);
    measure();   // 头一次画出来之前就要知道：放不下左右两半的窗口不能先闪一下两半
    observer.current = new ResizeObserver(measure);
    observer.current.observe(el);
  }, []);
  return { row, attachRow, rowWidth };
}

/**
 * 桌面版的左右分屏（docs/split-view.md）：屏幕上是一半还是两半、各放着什么、分界在哪。刷新后回到原样。
 * 放不下两半时只画 front 那一半，窗口变宽了另一半再回来。
 */
export function useDesktopSplit<T extends Ref>({ terminals, linked, narrow, pages }: {
  /** 开着的会话标签 */
  terminals: T[];
  /** 地址里点名了会话 */
  linked: () => boolean;
  /** 窗口窄成手机那样 */
  narrow: boolean;
  /** 有没有不属于哪个会话的文档标签：从侧栏打开的项目页、文件 */
  pages: boolean;
}) {
  const [saved, setHalves] = useState(() => loadHalves(terminals, linked())), halves = pages ? saved : withoutPages(saved);
  if (halves !== saved) setHalves(halves);
  useEffect(() => { saveHalves(halves); }, [halves]);
  const [fraction, setFraction] = useState(loadFraction);   // 左半占几分之几
  const { row, attachRow, rowWidth } = useRowWidth();
  const roomToSplit = !narrow && (!rowWidth || rowWidth >= 2 * MIN_SIDE_PX), splitShown = isSplit(halves) && roomToSplit;
  /** 屏幕上的一半或两半，从左到右 */
  const onScreen = (splitShown ? halves.shown : [foremost(halves)]).map((half, i) => {
    const { session } = half, terminal = session && terminals.find(term => isSameSession(term, session.machineId, session.sessionId)) || null;
    return {
      ...half, terminal, side: splitShown ? SIDES[i] : undefined, active: !splitShown || half.id === halves.active,
      /** 它的文档标签是哪一组 */
      scope: terminal ? sessionKey(terminal.machineId, terminal.sessionId) : NO_SESSION,
      /** 文档占着这一半。不分屏时会话的文档在终端旁边，不盖着谁；没有会话的一页还是占满 */
      covered: !!half.docs && (terminal ? isSplit(halves) : pages),
    };
  });
  return {
    halves, setHalves, row, attachRow, rowWidth, roomToSplit, splitShown, onScreen,
    /** 当前那一半：键盘、侧栏、快捷键管的是它 */
    front: onScreen.find(half => half.active)!,
    fraction, resizeHalves: (next: number) => { setFraction(next); saveFraction(next); },
  };
}

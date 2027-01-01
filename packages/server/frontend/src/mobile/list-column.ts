import { useState, useSyncExternalStore } from 'react';
import { LIST_COLUMN_KEY } from '../machine-prefs';
import { useRootMark } from './root-mark';
import { COLUMN_PX, onResize, roomForColumn, windowWidth } from './tablet-halves';

// 大平板上，会话列表一直站在左边一列（docs/split-view.md）。终端、左右两半和它们的整页都在它右边那一块里：
// mobile.html 的 .mobile-stage，里面的尺寸和 position: fixed 都从它的左边缘算起（stage.ts 量它）。窗口不够宽时照旧是抽屉。

/** 正在这一列里填东西时窗口变窄了，列表等填完再收起；右边连一台小手机那么宽都不剩时不等 */
const WAIT_MIN_PX = COLUMN_PX + 360;

/**
 * busy：有一份会话列表正填着东西（新建会话的表单、改名）。列表搬到这一列、搬回抽屉里都要重画一遍，填的就没了，键盘也收了：
 * 这时窗口变宽变窄（转屏）、收起分屏，都等填完再换。这一列站着就留着，没站着就先不出来。
 * fits：现在放得下这一列，☰ 是收起、放回它；放不下时 ☰ 打开抽屉。shown：它正站在那里。
 * aside：分屏后放不下，让开了；列表藏着，收起分屏就回来，还是原来的样子。
 */
export function useListColumn(splitShown: boolean, busy: boolean) {
  const now = useSyncExternalStore(onResize, windowWidth), [settled, settle] = useState({ width: now, away: true });
  const waits = busy && now >= WAIT_MIN_PX, width = waits ? settled.width : now;
  const fits = roomForColumn(width, splitShown) && !(waits && settled.away), alone = roomForColumn(width, false);
  const [on, setOn] = useState(() => localStorage.getItem(LIST_COLUMN_KEY) !== 'off'), shown = fits && on;   // 这台设备上没把它收起来
  if (!waits && (settled.width !== now || settled.away === shown)) settle({ width: now, away: !shown });
  useRootMark('data-list-column', shown);
  return {
    fits, shown, aside: on && alone && !fits,
    toggle() {
      localStorage.setItem(LIST_COLUMN_KEY, on ? 'off' : 'on');
      setOn(!on);
    },
  };
}

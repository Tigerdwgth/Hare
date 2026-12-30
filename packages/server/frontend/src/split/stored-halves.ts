import { HALVES_KEY, loadActiveSession, saveActiveSession, wasActiveSession } from '../machine-prefs';
import { activeHalf, isSplit, restore, whole, type Halves, type Ref } from './halves';

// 桌面版刷新后接着看：眼前的会话（activeSession）照旧单独记着，分着屏、或者一页占满时另记整个摆法。都在 sessionStorage：新开的窗口从空页开始。
// 两份对不上时，两半是旧的（中间用过不会分屏的旧版页面）：只听 activeSession。
const FRACTION_KEY = 'splitFraction';

/** linked：地址里点名了会话（深链接）。没分屏时只听它的；分着屏时两半先回来，它再打开到其中一半。 */
export function loadHalves(tabs: Ref[], linked: boolean): Halves {
  const saved: Halves | null = JSON.parse(sessionStorage.getItem(HALVES_KEY) ?? 'null');
  const halves = saved && wasActiveSession(activeHalf(saved).session) ? restore(saved, tabs) : undefined;
  if (halves && (isSplit(halves) || !linked)) return halves;
  const last = linked ? undefined : loadActiveSession(tabs) as Ref | undefined;
  return whole(last ? { machineId: last.machineId, sessionId: last.sessionId } : null);
}

export function saveHalves(halves: Halves) {
  saveActiveSession(activeHalf(halves).session);
  if (isSplit(halves) || activeHalf(halves).docs) sessionStorage.setItem(HALVES_KEY, JSON.stringify(halves));
  else sessionStorage.removeItem(HALVES_KEY);
}

/** 左半占整宽的几分之几，和侧栏宽度一样按浏览器记 */
export const loadFraction = () => Number(localStorage.getItem(FRACTION_KEY)) || 0.5;
export const saveFraction = (fraction: number) => localStorage.setItem(FRACTION_KEY, String(fraction));

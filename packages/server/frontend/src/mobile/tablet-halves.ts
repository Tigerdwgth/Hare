import { useEffect, useState, useSyncExternalStore } from 'react';
import { HALVES_KEY, MOBILE_ACTIVE_KEY, MOBILE_ACTIVE_MACHINE_KEY } from '../machine-prefs';
import { linkedHalf } from '../feishu';
import { isSameSession } from '../session-key';
import { activate, activeHalf, close, cover, halfOf, isSplit, leave, otherHalf, restore, split, whole, type Half, type Halves, type Ref } from '../split/halves';

// 平板横着拿时左右两半（docs/split-view.md）。规则在 split/halves.ts，和桌面版共用；这里只管这一页怎么记住它们、什么时候放得下。

/** 两半之间空着的一条，分隔条在里面（mobile.html 的 --halves-gap） */
export const HALVES_GAP = 12;
/** 一半至少和一台小手机一样宽，那一条算在里面 */
const HALF_MIN_PX = 360;
/** 短边不到这么长的是手机，横过来也不分 */
const TABLET_MIN_PX = 600;

/** 只看屏幕，不看这个窗口现在有多高：软键盘弹出来时窗口会变矮，那时不能把两半收起来。 */
export const onTablet = () => Math.min(window.screen.width, window.screen.height) >= TABLET_MIN_PX;
/** innerWidth 在安卓 app 第一次排版之前是 980；screen.width 在 iPad 上横竖都是短边。两个取小的 */
export const roomForHalves = () => onTablet() && Math.min(window.innerWidth, window.screen.width) >= 2 * HALF_MIN_PX
  && !!(window.screen.orientation as ScreenOrientation | undefined)?.type.startsWith('landscape');
function subscribe(changed: () => void) {
  const orientation = window.screen.orientation as ScreenOrientation | undefined;
  window.addEventListener('resize', changed);
  orientation?.addEventListener('change', changed);
  return () => { window.removeEventListener('resize', changed); orientation?.removeEventListener('change', changed); };
}
/** 平板横着，左右各放得下一台手机那么宽 */
export const useRoomForHalves = () => useSyncExternalStore(subscribe, roomForHalves);

/** 盖住终端（或自己占一半）的文档页：哪个会话的，从哪个目录找。own：这一半是为它开出来的，关掉它就收起 */
export interface DocsPage extends Ref { cwd: string; recent?: boolean; own?: boolean }
/** 盖住终端的会话列表抽屉，和从它里面打开的项目页 */
export const DRAWER = 'drawer';
/** 盖在一半前面的只有一样。打开会话时它让开，收起一半时跟着没了，左右对调时跟着走：规则都是 split/halves.ts 里的那一份 */
export type Cover = DocsPage | typeof DRAWER;
type TabletHalves = Halves<Cover>;
const docsIn = (half: Half<Cover> | undefined) => half?.docs === DRAWER ? null : half?.docs;
const plain = ({ machineId, sessionId }: Ref) => ({ machineId, sessionId });

/**
 * 打开文档页：横着、没分屏时放在会话右边的一半里；分着屏、竖着、在手机上（roomy 为假）都是盖住 id 这一半。
 * 一个会话的文档在屏幕上只有一份（标签本来就是同一组）：已经开着就换到那一半，点它的那个抽屉收起。
 */
export function viewDocs(halves: TabletHalves, id: Half['id'], docs: DocsPage, roomy: boolean): TabletHalves {
  const on = halves.shown.find(half => isSameSession(docsIn(half), docs.machineId, docs.sessionId));
  if (on) return activate(cover(on.id === id ? halves : cover(halves, id, null), on.id, { ...docs, own: docsIn(on)!.own }), on.id);
  if (!roomy || isSplit(halves) || !activeHalf(halves).session) return activate(cover(halves, id, docs), id);
  const beside = split(halves);
  return cover(beside, beside.active, { ...docs, own: true });
}

/** 从 id 这一半的抽屉里点开了会话：抽屉收起，不管会话最后在哪一半。它也许就在另一半里，两边对调或者（竖着时）换过去 */
export const shutDrawer = (halves: TabletHalves, id: Half['id']): TabletHalves =>
  halves.shown.some(half => half.id === id && half.docs === DRAWER) ? cover(halves, id, null) : halves;

/** 收起盖着这一半的抽屉或文档页，露出下面的终端或列表；为文档页开出来的那一半整个收起 */
export function uncover(halves: TabletHalves, id: Half['id']): TabletHalves {
  const half = halves.shown.find(shown => shown.id === id);
  return docsIn(half)?.own && !half!.session && isSplit(halves) ? close(halves, id) : cover(halves, id, null);
}

/**
 * 会话的标签关了，会话也许是在别处停掉的。什么都没盖着时和桌面版一样：那一半收起，没分屏时换成 next。
 * 盖着列表或文档页时它们不动，人正在看：只画一半时换掉下面的会话，竖着就是另一半的那个，没分屏是 next；
 * 画着两半时（roomy）这一半没有会话了，关掉文档页才收起。
 */
export function leaveTerminal(halves: TabletHalves, gone: Ref, next: Ref | null, roomy: boolean): TabletHalves {
  const half = halfOf(halves, gone), docs = half?.docs;
  if (!half || !docs) return leave(halves, [gone], next);
  const other = halves.shown.find(shown => shown !== half);
  if (other?.session && !roomy && half.id === halves.active) return { shown: [{ ...half, session: other.session }], active: half.id };
  const rest = !other ? { session: next } : { session: null, docs: docs === DRAWER ? null : { ...docs, own: true } };
  return { ...halves, shown: halves.shown.map(shown => shown === half ? { ...half, ...rest } : shown) };
}

/**
 * 从 id 这一半的文档页往会话里敲了路径：让那个会话的终端在屏幕上，文档页留着。没露面的会话开发机那边没有 PTY，路径只留几秒。
 * 终端放在文档页下面；文档页自己占一半时放在旁边那一半。竖着时（roomy 为假）旁边那一半没画出来：会话在那里就换到文档页下面来。
 */
export function bringBehind(halves: TabletHalves, id: Half['id'], ref: Ref, roomy: boolean): TabletHalves {
  const on = halfOf(halves, ref), half = halves.shown.find(shown => shown.id === id), other = otherHalf(halves);
  if (on && (roomy || on === half)) return halves;
  const target = roomy && docsIn(half)?.own && other ? other : half, under = half?.session;
  return { ...halves, shown: halves.shown.flatMap(shown => (
    shown === target ? { ...shown, session: plain(ref) } : shown !== on ? shown : under ? { ...shown, session: under } : []
  )) };
}

/** 会话改名：它的文档页也跟着换 */
export const renameDocs = (halves: TabletHalves, machineId: string, from: string, to: string): TabletHalves =>
  halves.shown.some(half => isSameSession(docsIn(half), machineId, from))
    ? { ...halves, shown: halves.shown.map(half => isSameSession(docsIn(half), machineId, from) ? { ...half, docs: { ...docsIn(half)!, sessionId: to } } : half) } : halves;

/** 上次的当前会话。旧版只存了 sessionId：按它在打开列表里找回机器 */
function lastActive(tabs: Ref[]): Ref | undefined {
  const sessionId = localStorage.getItem(MOBILE_ACTIVE_KEY), machineId = localStorage.getItem(MOBILE_ACTIVE_MACHINE_KEY);
  return tabs.find(tab => tab.sessionId === sessionId && (machineId === null || tab.machineId === machineId)) ?? tabs[0];
}

/** 单独记着的那个会话：当前那一半的，它没有会话时是另一半的 */
const lastShown = (halves: TabletHalves) => activeHalf(halves).session ?? otherHalf(halves)?.session ?? null;

/** 两份对不上时，两半是旧的（中间用过不会分屏的旧版页面）：只听单独记着的那个 */
function load(tabs: Ref[]): TabletHalves {
  const saved: TabletHalves | null = JSON.parse(localStorage.getItem(HALVES_KEY) ?? 'null'), session = saved && lastShown(saved), last = lastActive(tabs);
  const current = session?.sessionId === localStorage.getItem(MOBILE_ACTIVE_KEY) && session.machineId === localStorage.getItem(MOBILE_ACTIVE_MACHINE_KEY);
  const halves = (saved && current ? restore(saved, tabs) : undefined) ?? whole<Cover>(last ? plain(last) : null);
  const linked = linkedHalf(halves.shown.map(half => half.id), halves.active), half = halves.shown.find(shown => shown.id === linked);
  return half?.session ? cover(halves, half.id, DRAWER) : halves;   // 刷新前开着的项目页在抽屉里；没有会话的那一半，列表本来就铺满
}

/** 只记会话：刷新之后文档页不回来，和手机上一样 */
function save(halves: TabletHalves) {
  const session = lastShown(halves);
  if (session) {
    localStorage.setItem(MOBILE_ACTIVE_KEY, session.sessionId);
    localStorage.setItem(MOBILE_ACTIVE_MACHINE_KEY, session.machineId);
  } else {
    localStorage.removeItem(MOBILE_ACTIVE_KEY);
    localStorage.removeItem(MOBILE_ACTIVE_MACHINE_KEY);
  }
  if (isSplit(halves)) localStorage.setItem(HALVES_KEY, JSON.stringify({ ...halves, shown: halves.shown.map(half => ({ ...half, docs: null })) }));
  else localStorage.removeItem(HALVES_KEY);
}

/** @param tabs 开着的终端：上次在屏幕上的会话还开着才接着看 */
export function useTabletHalves(tabs: Ref[]) {
  const [halves, setHalves] = useState(() => load(tabs));
  useEffect(() => save(halves), [halves]);
  return [halves, setHalves] as const;
}

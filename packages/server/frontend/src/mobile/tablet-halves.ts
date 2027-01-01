import { useEffect, useState, useSyncExternalStore } from 'react';
import { HALVES_KEY, MOBILE_ACTIVE_KEY, MOBILE_ACTIVE_MACHINE_KEY } from '../machine-prefs';
import { linkedProject, savedDocument, saveDocument, useReturnedFromFeishu, type DocumentVisit } from '../feishu';
import { isSameSession } from '../session-key';
import { activate, activeHalf, close, cover, halfOf, isSplit, leave, otherHalf, restore, split, whole, type Half, type Halves, type Ref } from '../split/halves';

// 平板横着拿时左右两半（docs/split-view.md）。规则在 split/halves.ts，和桌面版共用；这里只管这一页怎么记住它们、什么时候放得下，
// 和大平板上左边那一列会话列表（list-column.ts）什么时候放得下。

/** 两半之间空着的一条，分隔条在里面（mobile.html 的 --halves-gap） */
export const HALVES_GAP = 12;
/** 一半至少和一台小手机一样宽，那一条算在里面 */
const HALF_MIN_PX = 360;
/** 短边不到这么长的是手机，横过来也不分 */
const TABLET_MIN_PX = 600;
/** 左边那一列会话列表多宽，和 mobile.html 的 --list-column 一样 */
export const COLUMN_PX = 320;
/** 窗口有这么宽才有那一列。安卓 app 第一次排版之前 innerWidth 是 980，不会误认 */
const COLUMN_WINDOW_PX = 1000;
/** 那一列右边放着两半时，每一半至少这么宽：/clear 和 /compact 还排得进按键条（MobileKeyBar.jsx） */
const HALF_BESIDE_COLUMN_PX = 474;

/** 只看屏幕，不看这个窗口现在有多高：软键盘弹出来时窗口会变矮，那时不能把两半收起来。 */
export const onTablet = () => Math.min(window.screen.width, window.screen.height) >= TABLET_MIN_PX;
/** 窗口多宽。两指放大时不变：iPad 的 Safari 那时把 innerWidth 报成看得见的那一块（app-height.js 里的高度也是这么算的） */
export const windowWidth = () => { const seen = window.visualViewport; return seen ? Math.round(seen.width * seen.scale) : window.innerWidth; };
/** 窗口在安卓 app 第一次排版之前是 980；screen.width 在 iPad 上横竖都是短边。两个取小的 */
export const roomForHalves = () => onTablet() && Math.min(windowWidth(), window.screen.width) >= 2 * HALF_MIN_PX
  && !!(window.screen.orientation as ScreenOrientation | undefined)?.type.startsWith('landscape');
/** width 这么宽的窗口里站得下那一列。halves：它右边正放着两半 */
export const roomForColumn = (width: number, halves: boolean) => onTablet() && width >= (halves ? COLUMN_PX + 2 * HALF_BESIDE_COLUMN_PX + HALVES_GAP : COLUMN_WINDOW_PX);
/** 窗口大小、横竖变了 */
export function onResize(changed: () => void) {
  const orientation = window.screen.orientation as ScreenOrientation | undefined;
  window.addEventListener('resize', changed);
  orientation?.addEventListener('change', changed);
  return () => { window.removeEventListener('resize', changed); orientation?.removeEventListener('change', changed); };
}
/** 平板横着，左右各放得下一台手机那么宽 */
export const useRoomForHalves = () => useSyncExternalStore(onResize, roomForHalves);
/** 折叠屏展开、合上时会变 */
export const useOnTablet = () => useSyncExternalStore(onResize, onTablet);

/** 盖住终端（或自己占一半）的文档页：哪个会话的，从哪个目录找。own：这一半是为它开出来的，关掉它就收起 */
export interface DocsPage extends Ref { cwd: string; recent?: boolean; own?: boolean }
/** 盖住终端（或自己占一半）的项目页。visit：一打开就看的那份文档；list：从会话列表里打开的，关掉它回到列表；own 同上 */
export interface ProjectCover { folderId: string; visit?: DocumentVisit; list?: boolean; own?: boolean }
type Page = DocsPage | ProjectCover;
/** 盖住终端的会话列表抽屉 */
export const DRAWER = 'drawer';
/** 盖在一半前面的只有一样。打开会话时它让开，收起一半时跟着没了，左右对调时跟着走：规则都是 split/halves.ts 里的那一份 */
export type Cover = Page | typeof DRAWER;
type TabletHalves = Halves<Cover>;
type Covered = Pick<Half<Cover>, 'docs'> | undefined;
const isProject = (page: Page): page is ProjectCover => 'folderId' in page;
const pageIn = (half: Covered) => half?.docs === DRAWER ? null : half?.docs ?? null;
/** 盖着这一半的文档页、项目页；盖着的不是它就是 null */
export const docsIn = (half: Covered) => { const page = pageIn(half); return page && !isProject(page) ? page : null; };
export const projectIn = (half: Covered) => { const page = pageIn(half); return page && isProject(page) ? page : null; };
const samePage = (one: Page | null, other: Page) => !!one && (isProject(one) ? isProject(other) && one.folderId === other.folderId
  : !isProject(other) && isSameSession(one, other.machineId, other.sessionId));
/** 这一页开在哪一半 */
export const shownIn = (halves: TabletHalves, page: Page) => halves.shown.find(half => samePage(pageIn(half), page));
/** 这一半是为那一页开出来的：关掉那一页它就收起 */
const standsAlone = (half: Half<Cover> | undefined) => !!pageIn(half)?.own && !half!.session;
const plain = ({ machineId, sessionId }: Ref) => ({ machineId, sessionId });
/** 盖住 id 这一半。它是为原来那一页开出来的，关掉这一页也照样收起 */
const replace = (halves: TabletHalves, id: Half['id'], page: Page) => cover(halves, id, { ...page, own: pageIn(halves.shown.find(half => half.id === id))?.own });

/**
 * 打开文档页、项目页：横着、没分屏时放在会话右边的一半里；分着屏、竖着、在手机上（roomy 为假）都是盖住 id 这一半。
 * 一个会话的文档在屏幕上只有一份（标签本来就是同一组）：已经开着就换到那一半，点它的那个抽屉收起，别的都不动。
 * 项目页也是。不过它在没画出来的那一半里盖着别的会话时，照样盖住 id 这一半：换过去的话，关掉它看到的就是那边的会话了。
 * 在会话列表里点项目不走这里：那一页盖在列表上，关掉就回到列表（openProject）。
 */
export function viewPage(halves: TabletHalves, id: Half['id'], page: Page, roomy: boolean): TabletHalves {
  const on = shownIn(halves, page);
  if (on && (roomy || on.id === id || !isProject(page) || standsAlone(on))) return activate(cover(on.id === id ? halves : shutDrawer(halves, id), on.id, { ...page, own: pageIn(on)!.own }), on.id);
  if (!roomy || isSplit(halves) || !activeHalf(halves).session) return activate(replace(halves, id, page), id);
  const beside = split(halves);
  return cover(beside, beside.active, { ...page, own: true });
}

/** 列表里点了项目：盖住这一半，列表还在它下面。项目页上点了另一个项目：换成那一个，关掉时去的地方不变 */
export function openProject(halves: TabletHalves, id: Half['id'], folderId: string): TabletHalves {
  const from = projectIn(halves.shown.find(half => half.id === id));
  return replace(halves, id, { folderId, list: from ? from.list : true });
}

/** 左边那一列会话列表里点了项目：盖住当前这一半，关掉露出终端，不分屏。已经开着就换到那一半，没画出来的那一半和 viewPage 里一样 */
export function projectFromColumn(halves: TabletHalves, folderId: string, roomy: boolean): TabletHalves {
  const on = shownIn(halves, { folderId }), half = activeHalf(halves);
  return on && (roomy || on === half || standsAlone(on)) ? activate(halves, on.id) : replace(halves, half.id, { folderId });
}

/** 会话列表站到左边那一列去了：盖着终端的抽屉都收起，从抽屉里打开的项目页留着，关掉它露出终端 */
export function shutDrawers(halves: TabletHalves): TabletHalves {
  const onDrawer = (half: Half<Cover>) => half.docs === DRAWER || !!projectIn(half)?.list;
  return halves.shown.some(onDrawer) ? { ...halves, shown: halves.shown.map(half => onDrawer(half) ? { ...half, docs: half.docs === DRAWER ? null : { ...projectIn(half)!, list: undefined } } : half) } : halves;
}

/** 从 id 这一半的抽屉里，或者抽屉里打开的项目页上点开了会话：抽屉收起，不管会话最后在哪一半。它也许就在另一半里，两边对调或者（竖着时）换过去 */
export const shutDrawer = (halves: TabletHalves, id: Half['id']): TabletHalves =>
  halves.shown.some(half => half.id === id && (half.docs === DRAWER || projectIn(half)?.list)) ? cover(halves, id, null) : halves;

/** 收起盖着这一半的抽屉、文档页或项目页，露出下面的终端或列表；为这一页开出来的那一半整个收起 */
export function uncover(halves: TabletHalves, id: Half['id']): TabletHalves {
  const half = halves.shown.find(shown => shown.id === id);
  if (standsAlone(half) && isSplit(halves)) return close(halves, id);
  return cover(halves, id, projectIn(half)?.list && half!.session ? DRAWER : null);
}

/**
 * 会话的标签关了，会话也许是在别处停掉的。什么都没盖着时和桌面版一样：那一半收起，没分屏时换成 next。
 * 盖着列表、文档页或项目页时它们不动，人正在看：只画一半时换掉下面的会话，竖着就是另一半的那个，没分屏是 next；
 * 画着两半时（roomy）这一半没有会话了，关掉那一页才收起；从列表打开的项目页，关掉还是列表。
 */
export function leaveTerminal(halves: TabletHalves, gone: Ref, next: Ref | null, roomy: boolean): TabletHalves {
  const half = halfOf(halves, gone), docs = half?.docs;
  if (!half || !docs) return leave(halves, [gone], next);
  const other = halves.shown.find(shown => shown !== half);
  if (other?.session && !roomy && half.id === halves.active) return { shown: [{ ...half, session: other.session }], active: half.id };
  const rest = !other ? { session: next } : { session: null, docs: docs === DRAWER ? null : projectIn(half)?.list ? docs : { ...docs, own: true } };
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
  const linked = linkedProject();
  // 刷新前在项目页里看着一份文档：那一页回来，关掉是列表。它那一半没有了就放在当前这一半
  return linked ? cover(halves, (halves.shown.find(half => half.id === linked.half) ?? activeHalf(halves)).id, { folderId: linked.folderId, visit: linked.visit, list: true }) : halves;
}

/** 只记会话：刷新之后文档页不回来，和手机上一样。项目页里看着的文档由它自己记（FolderProjectPanel.tsx），那一页让开了就忘掉 */
function save(halves: TabletHalves) {
  const document = savedDocument();
  if (document && !shownIn(halves, document)) saveDocument(null);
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
  useReturnedFromFeishu();
  useEffect(() => save(halves), [halves]);
  return [halves, setHalves] as const;
}

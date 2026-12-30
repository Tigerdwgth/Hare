import { isSameSession } from '../session-key';

// 左右分屏的规则：屏幕是一半或两半，每半放一个会话，文档页可以盖在它的终端前面。桌面版和平板共用，怎么画各管各的。
// 纯函数，测试在 tests/halves.test.ts。
//
// 一个会话绝不同时在两半：终端输出、尺寸在页面和 relay 上都按「连接 + 会话」只认一份，放两份会互相顶掉。

export interface Ref { machineId: string; sessionId: string }
/** session 为 null：这一半还没挑会话。docs：盖在终端前面的文档页（记什么由页面定），null = 看的是终端。 */
export interface Half<D = true> { id: 'a' | 'b'; session: Ref | null; docs: D | null }
/** shown 从左到右，一半或两半。active：键盘、侧栏、快捷键管的那一半。 */
export interface Halves<D = true> { shown: Half<D>[]; active: Half['id'] }

export const LEFT = 0, RIGHT = 1;
export type Side = typeof LEFT | typeof RIGHT;

/** 两边各至少这么宽 */
export const MIN_SIDE_PX = 320;
/** 左边占几分之几，两边都留够 MIN_SIDE_PX */
export const clampShare = (share: number, width: number) => Math.min(Math.max(share, MIN_SIDE_PX / width), 1 - MIN_SIDE_PX / width);

export const whole = <D = true>(session: Ref | null): Halves<D> => ({ shown: [{ id: 'a', session, docs: null }], active: 'a' });

export const isSplit = <D>(halves: Halves<D>) => halves.shown.length === 2;
export const activeHalf = <D>(halves: Halves<D>) => halves.shown.find(half => half.id === halves.active)!;
export const otherHalf = <D>(halves: Halves<D>) => halves.shown.find(half => half.id !== halves.active);
export const halfOf = <D>(halves: Halves<D>, ref: Ref) => halves.shown.find(half => isSameSession(half.session, ref.machineId, ref.sessionId));
/** 空着等人挑会话的一半 */
const vacant = <D>(halves: Halves<D>) => halves.shown.find(half => !half.session && !half.docs);

/** 只放得下一半时画哪一半：当前那一半；它还空着等人挑，就是另一半 */
export function foremost<D>(halves: Halves<D>): Half<D> {
  const active = activeHalf(halves);
  return vacant(halves) === active ? otherHalf(halves) ?? active : active;
}

const change = <D>(halves: Halves<D>, id: Half['id'], next: Partial<Half<D>>): Halves<D> =>
  ({ ...halves, shown: halves.shown.map(half => half.id === id ? { ...half, ...next } : half) });

export function activate<D>(halves: Halves<D>, id: Half['id'] | undefined): Halves<D> {
  return !id || halves.active === id || !halves.shown.some(half => half.id === id) ? halves : { ...halves, active: id };
}

/**
 * 打开一个会话，看它的终端。已经在屏幕上就换到那一半；有一半空着就放进去；否则换掉当前那一半。
 * into：指明放在哪一半（平板上从哪一半的列表里点的）。它正在另一半时两边对换，盖着对面的文档页跟着过去。
 */
export function open<D>(halves: Halves<D>, ref: Ref, into?: Half['id']): Halves<D> {
  const on = halfOf(halves, ref);
  const target = halves.shown.find(half => half.id === into) ?? on ?? vacant(halves) ?? activeHalf(halves);
  if (on && on !== target) return { ...change(swap(halves), on.id, { docs: null }), active: on.id };
  if (on && !on.docs) return activate(halves, on.id);
  return { ...change(halves, target.id, { session: ref, docs: null }), active: target.id };
}

/** 等了一会儿才打开的（新建的会话）：放进当初那一半，键盘留在人现在用的这一半 */
export const openLater = <D>(halves: Halves<D>, ref: Ref, into?: Half['id']): Halves<D> => activate(open(halves, ref, into), halves.active);

/** 旁边多出一半，键盘在那一半里；原来那一半看的是终端 */
function add<D>({ shown: [half] }: Halves<D>, session: Ref | null, side: Side): Halves<D> {
  const added: Half<D> = { id: half.id === 'a' ? 'b' : 'a', session, docs: null }, kept = { ...half, docs: null };
  return { shown: side === LEFT ? [added, kept] : [kept, added], active: added.id };
}

/** 开始分屏，另一半（side）空着等人挑 */
export const split = <D>(halves: Halves<D>, side: Side = RIGHT): Halves<D> => isSplit(halves) ? halves : add(halves, null, side);

/** 「分屏打开」：放到当前这个会话或页面的旁边。没分屏时放右边；分着屏时放进空着的那一半，没有空着的就换掉另一半。 */
export function beside<D>(halves: Halves<D>, ref: Ref): Halves<D> {
  const other = otherHalf(halves);
  if (halfOf(halves, ref) || (!other && !activeHalf(halves).session)) return open(halves, ref);
  return other ? open(halves, ref, (vacant(halves) ?? other).id) : add(halves, ref, RIGHT);
}

/** 拖到左半或右半。屏幕上只有它自己时，它停在那边，另一半空着等人挑。 */
export function drop<D>(halves: Halves<D>, ref: Ref, side: Side): Halves<D> {
  if (isSplit(halves)) return open(halves, ref, halves.shown[side].id);
  if (halfOf(halves, ref)) return add(halves, null, side === LEFT ? RIGHT : LEFT);
  return activeHalf(halves).session ? add(halves, ref, side) : open(halves, ref);
}

/** 左右对调，键盘跟着会话走。每一半的 id 也跟着会话换边：页面上正拿着焦点的那一半还是它自己 */
export const swap = <D>(halves: Halves<D>): Halves<D> => ({ ...halves, shown: [...halves.shown].reverse() });

/** 收起一半：会话照常运行，标签也还开着，另一半占满 */
export function close<D>(halves: Halves<D>, id: Half['id']): Halves<D> {
  const shown = halves.shown.filter(half => half.id !== id);
  return shown.length === 1 ? { shown, active: shown[0].id } : halves;
}

/** 这些会话的标签关了。两半都关掉、或者没分屏时，换成 next（没有就是空的）。 */
export function leave<D>(halves: Halves<D>, gone: Ref[], next: Ref | null): Halves<D> {
  const closing = halves.shown.filter(({ session }) => session && gone.some(ref => isSameSession(session, ref.machineId, ref.sessionId)));
  if (!closing.length) return halves;
  const [half] = closing;
  if (closing.length < halves.shown.length) return close(halves, half.id);
  return { shown: [{ ...half, session: next, docs: null }], active: half.id };
}

/** 会话改名：在哪一半就还在哪一半。另一半还留着一个叫这个名字、已经结束的会话：收起它 */
export function rename<D>(halves: Halves<D>, machineId: string, from: string, to: string): Halves<D> {
  const half = halfOf(halves, { machineId, sessionId: from }), ended = halfOf(halves, { machineId, sessionId: to });
  if (!half) return halves;
  return change(ended ? close(halves, ended.id) : halves, half.id, { session: { machineId, sessionId: to } });
}

/** 文档页盖住这一半的终端；null = 收起来 */
export function cover<D>(halves: Halves<D>, id: Half['id'], docs: D | null): Halves<D> {
  return halves.shown.find(half => half.id === id)?.docs === docs ? halves : change(halves, id, { docs });
}

/** 没有会话的那一半里，最后一页也关了：又空着了，等人挑 */
export function withoutPages<D>(halves: Halves<D>): Halves<D> {
  const page = halves.shown.find(half => !half.session && half.docs);
  return page ? cover(halves, page.id, null) : halves;
}

/** 刷新之后接着看：只认还开着的标签，空着的、重复的那一半不要。什么都不剩是 undefined。 */
export function restore<D>(saved: Halves<D> | undefined, tabs: Ref[]): Halves<D> | undefined {
  const seen = new Set<string>();
  const shown = saved?.shown.filter(({ session, docs }) => {
    if (!session) return !!docs;
    const key = JSON.stringify([session.machineId, session.sessionId]);
    if (seen.has(key) || !tabs.some(tab => isSameSession(tab, session.machineId, session.sessionId))) return false;
    seen.add(key);
    return true;
  }) ?? [];
  if (!shown.length) return undefined;
  const active = shown.some(half => half.id === saved!.active) ? saved!.active : shown[0].id;
  return { shown: shown.length === 1 && shown[0].session ? [{ ...shown[0], docs: null }] : shown, active };
}

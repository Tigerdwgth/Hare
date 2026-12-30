export type SideName = 'left' | 'right';
/** halves.ts 的 LEFT、RIGHT 各叫什么 */
export const SIDES: SideName[] = ['left', 'right'];

/** 在左右分屏的哪一半里；不分屏、在侧栏和对话框里都是 undefined */
export const sideOf = (target: EventTarget | null) =>
  target instanceof Element ? target.closest<HTMLElement>('[data-side]')?.dataset.side as SideName | undefined : undefined;

/** 正能往里打字的地方。只读的不算：复制时临时借用的、触屏上 xterm 自己的那个 */
export const isTextField = (el: Element | null) =>
  ((el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) && !el.readOnly) || (el instanceof HTMLElement && el.isContentEditable);

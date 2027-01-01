import { useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useBackLayer } from './back-stack';

interface PreviewDialogProps {
  label: string;
  onClose: () => void;
  /** 关掉之后。不给就把焦点还给打开前的地方 */
  onClosed?: () => void;
  /** 点在里面那样东西外面也关掉 */
  closeOutside?: boolean;
  style: CSSProperties;
  /** 里面第一个按钮是「关闭」：打开时焦点在它上面 */
  children: ReactNode;
}

/** 对话框里能拿到焦点的元素（Tab 在它们之间转圈） */
function focusablesIn(el: HTMLElement): HTMLElement[] {
  return [...el.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')].filter(item => !item.closest('[inert]'));
}
const DIALOG = '[role=dialog], [role=alertdialog]';

// 盖住整个窗口看一样东西的那一层：附件的预览、文档里放大的图。Esc、返回键、返回手势关掉它。
// 它画在 document.body 上：终端面板自成一层（isolation），留在里面会被旁边展开的文档盖住。
export default function PreviewDialog({ label, onClose, onClosed, closeOutside = false, style, children }: PreviewDialogProps) {
  const dialogRef = useRef<HTMLDivElement>(null);

  useBackLayer(true, onClose, true);

  // 焦点移进来，并且不许被下面的拿走（终端面板显示 / 文档面板回焦都会主动 focus 终端）。后来又盖上来的对话框（往会话里分享）不管
  useLayoutEffect(() => {
    const dialog = dialogRef.current!, opener = document.activeElement;
    const below = new Set<Element | null>([null, ...document.querySelectorAll(DIALOG)]);
    const enter = () => focusablesIn(dialog)[0]?.focus();
    enter();
    const onFocusIn = (e: FocusEvent) => {
      if (e.target instanceof Element && !dialog.contains(e.target) && below.has(e.target.closest(DIALOG))) enter();
    };
    document.addEventListener('focusin', onFocusIn);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      if (!dialog.contains(document.activeElement)) return;   // 已经不在它这儿：上面的对话框里，或者别的会话要到前面来
      if (onClosed) onClosed();
      else if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);   // eslint-disable-line react-hooks/exhaustive-deps

  // 焦点在对话框里，按键本来就到不了输入框；这里只管 Esc 关掉、Tab 在对话框内转圈
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') { e.preventDefault(); onClose(); return; }
    if (e.key !== 'Tab') return;
    const items = focusablesIn(e.currentTarget);
    const i = items.indexOf(document.activeElement as HTMLElement);
    const next = items[(i + (e.shiftKey ? items.length - 1 : 1)) % items.length];
    e.preventDefault();
    next?.focus();
  };

  return createPortal(
    <div
      ref={dialogRef}
      role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}
      onClick={closeOutside ? e => e.target === e.currentTarget && onClose() : undefined}
      onKeyDown={onKeyDown}
      style={{ position: 'fixed', inset: 0, zIndex: 200, display: 'flex', flexDirection: 'column', ...style }}
    >{children}</div>,
    document.body,
  );
}

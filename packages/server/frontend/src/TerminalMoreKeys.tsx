import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useBackLayer } from './back-stack';
import { Icon } from './icons';
import { KEEP_FOCUS, KEY_PRESS } from './mobile/key-press';
import { useT } from './i18n/react';
import { useTheme } from './theme';
import { ignoreKey } from './useDialogFocus';

type Props = {
  /** A function gets whether the popover is open: what asks the machine is mounted only then */
  children: ReactNode | ((open: boolean) => ReactNode);
  /** Text on the key, for a popover that is not More */
  label?: string;
  title?: string;
  /**
   * 面板开在整个底部面板上面，输入框（可能已经长高）始终看得见；样子在 mobile/terminal-controls.css。
   * 弹出的是从屏幕顶到底部面板的透明一层，面板在里面：xterm 不让终端上的触摸变成 click，浏览器就不会因为点了终端而收起弹层；
   * 有这一层，点终端只是收起，也不会顺带点到里面的程序。底部面板不盖：那里的键和输入框一点就用上，浏览器同时收起弹层。
   */
  mobile?: boolean;
  /** 切走的终端还挂着：面板跟着收起，不然它仍占着返回键 */
  visible?: boolean;
};

/** 面板最宽这么多 */
const PANEL_PX = 330;

export default function TerminalMoreKeys({ children, label, title, mobile = false, visible = true }: Props) {
  const t = useT();
  const name = title ?? t('common.more');
  const T = useTheme();
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  /** 手机的底部面板，和里面会往上长出去的输入框 */
  const dockParts = () => {
    const dock = button.current!.closest('.mobile-terminal-dock')!;
    return [dock, dock.querySelector('[data-terminal-composer]')!];
  };
  const place = () => {
    const menu = popup.current!;
    if (mobile) {
      const [dock, composer] = dockParts().map(el => el.getBoundingClientRect());
      menu.style.height = Math.min(dock.top, composer.top) + 'px';
      menu.style.setProperty('--dock-right', window.innerWidth - dock.right + 'px');
      menu.style.setProperty('--dock-width', dock.width + 'px');
      return;
    }
    const rect = button.current!.getBoundingClientRect();
    const { clientWidth, clientHeight } = document.documentElement;
    // 和键的右边对齐；键靠着窗口左边（左右分屏里窄的左半）时往右挪，左边不出窗口
    menu.style.right = Math.max(4, Math.min(clientWidth - rect.right, clientWidth - PANEL_PX - 8)) + 'px';
    menu.style.bottom = clientHeight - rect.top + 4 + 'px';
    menu.style.maxHeight = Math.max(44, rect.top - 8) + 'px';
  };
  useBackLayer(mobile && open, () => popup.current!.hidePopover());
  useEffect(() => { if (open && !visible) popup.current!.hidePopover(); }, [open, visible]);
  // 开着的时候底部面板挪了就跟着挪：转屏、软键盘收放改的是外面那一格的大小，来了要回答的问题改的是它自己
  useEffect(() => {
    if (!mobile || !open) return undefined;
    const observer = new ResizeObserver(place);
    for (const el of [button.current!.closest('.mobile-terminal-dock')!.parentElement!, ...dockParts()]) observer.observe(el);
    return () => observer.disconnect();
  }, [mobile, open]);   // eslint-disable-line react-hooks/exhaustive-deps
  // 键盘还在输入框、终端里：Esc 只收起这一层，不给它们，不然会打断 agent
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || ignoreKey(event)) return;
      event.preventDefault();
      event.stopPropagation();
      popup.current!.hidePopover();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);
  const content = typeof children === 'function' ? children(open) : children;
  return <>
    <button ref={button} type="button" popoverTarget={id} title={name} aria-label={name} data-more={label ? undefined : ''}
      className={mobile ? 'mobile-key' + (label ? ' mobile-key-wide' : '') + (open ? ' on' : '') : undefined}
      style={mobile ? undefined : { minWidth: 36, minHeight: 36, flexShrink: 0, cursor: 'pointer', display: 'grid',
        placeItems: 'center', color: T.termText, ...(label && { padding: '0 7px', fontFamily: T.fontMono, fontSize: T.fontCaption, whiteSpace: 'nowrap' as const }), border: `1px solid ${T.termBorder}`,
        background: T.termPanel, borderRadius: T.radiusMd }}
      {...mobile ? KEY_PRESS : KEEP_FOCUS}
      onClick={place}>
      {mobile ? <span className="mobile-key-cap">{label ?? <Icon name="more" size={20} />}</span> : label ?? <Icon name="more" size={18} />}
    </button>
    <div ref={popup} id={id} popover="auto" aria-label={name} className={mobile ? 'mobile-more-layer' : undefined} {...mobile && KEEP_FOCUS}
      // Closed and opened again at once, the browser sends one toggle event, from open to open: closing is only seen here
      onBeforeToggle={event => { if (event.newState === 'closed') setOpen(false); }}
      onToggle={event => setOpen(event.newState === 'open')}
      style={mobile ? undefined : { inset: 'auto', margin: 0, width: 'max-content', maxWidth: `min(${PANEL_PX}px, calc(100vw - 16px))`,
        padding: 8, overflowY: 'auto', border: `1px solid ${T.termBorder}`, color: T.termText,
        borderRadius: T.radiusMd, background: T.termBase, boxShadow: T.shadow }}
      onClick={event => {
        const beside = mobile && event.target === event.currentTarget;
        if ((beside || (event.target as HTMLElement).closest('button:not([data-keep-open])')) && popup.current!.matches(':popover-open')) popup.current!.hidePopover();
      }}>
      {mobile ? <div className="mobile-more-panel">{content}</div> : <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>{content}</div>}
    </div>
  </>;
}

import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useBackLayer } from './back-stack';
import { Icon } from './icons';
import { KEY_PRESS } from './mobile/key-press';
import { useT } from './i18n/react';
import { useTheme } from './theme';

type Props = {
  children: ReactNode;
  /**
   * 面板开在整个底部面板上面，输入框（可能已经长高）始终看得见；样子在 mobile/terminal-controls.css。
   * 弹出的是盖住整屏的透明一层，面板在里面：xterm 不让终端上的触摸变成 click，浏览器就不会因为点了终端而收起弹层；
   * 有这一层，点旁边只是收起，也不会顺带点到终端里的程序。
   */
  mobile?: boolean;
  /** 切走的终端还挂着：面板跟着收起，不然它仍占着返回键 */
  visible?: boolean;
};

export default function TerminalMoreKeys({ children, mobile = false, visible = true }: Props) {
  const t = useT();
  const T = useTheme();
  const id = useId();
  const button = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const place = () => {
    const rect = button.current!.getBoundingClientRect();
    const menu = popup.current!;
    const { clientWidth, clientHeight } = document.documentElement;
    if (mobile) {
      const dock = button.current!.closest('.mobile-terminal-dock')!;
      const top = Math.min(...[dock, dock.querySelector('[data-terminal-composer]')!].map(el => el.getBoundingClientRect().top));
      menu.style.setProperty('--more-bottom', clientHeight - top + 'px');
      return;
    }
    menu.style.right = Math.max(4, clientWidth - rect.right) + 'px';
    menu.style.bottom = clientHeight - rect.top + 4 + 'px';
    menu.style.maxHeight = Math.max(44, rect.top - 8) + 'px';
  };
  useBackLayer(mobile && open, () => popup.current!.hidePopover());
  useEffect(() => { if (open && !visible) popup.current!.hidePopover(); }, [open, visible]);
  // 开着的时候转屏、软键盘收起：底部面板挪了，跟着挪
  useEffect(() => {
    if (!mobile || !open) return undefined;
    const observer = new ResizeObserver(place);
    observer.observe(document.documentElement);
    return () => observer.disconnect();
  }, [mobile, open]);   // eslint-disable-line react-hooks/exhaustive-deps
  return <>
    <button ref={button} type="button" popoverTarget={id} title={t('common.more')} aria-label={t('common.more')}
      className={mobile ? 'mobile-key' + (open ? ' on' : '') : undefined}
      style={mobile ? undefined : { minWidth: 36, minHeight: 36, flexShrink: 0, cursor: 'pointer', display: 'grid',
        placeItems: 'center', color: T.termText, border: `1px solid ${T.termBorder}`,
        background: T.termPanel, borderRadius: T.radiusMd }}
      {...mobile ? KEY_PRESS : { onPointerDown: event => event.preventDefault() }}
      onClick={place}>
      {mobile ? <span className="mobile-key-cap"><Icon name="more" size={20} /></span> : <Icon name="more" size={18} />}
    </button>
    <div ref={popup} id={id} popover="auto" aria-label={t('common.more')} className={mobile ? 'mobile-more-layer' : undefined}
      onPointerDown={mobile ? event => event.preventDefault() : undefined}
      onToggle={event => setOpen(event.newState === 'open')}
      style={mobile ? undefined : { inset: 'auto', margin: 0, width: 'max-content', maxWidth: 'min(330px, calc(100vw - 16px))',
        padding: 8, overflowY: 'auto', border: `1px solid ${T.termBorder}`, color: T.termText,
        borderRadius: T.radiusMd, background: T.termBase, boxShadow: T.shadow }}
      onClick={event => {
        const beside = mobile && event.target === event.currentTarget;
        if ((beside || (event.target as HTMLElement).closest('button')) && popup.current!.matches(':popover-open')) popup.current!.hidePopover();
      }}>
      {mobile ? <div className="mobile-more-panel">{children}</div> : <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>{children}</div>}
    </div>
  </>;
}

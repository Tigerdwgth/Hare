import { useId, useRef, type ReactNode } from 'react';
import { Icon } from './icons';
import { useT } from './i18n/react';
import { useTheme } from './theme';

export default function TerminalMoreKeys({ children, mobile = false }: { children: ReactNode; mobile?: boolean }) {
  const t = useT();
  const T = useTheme();
  const id = useId();
  const popup = useRef<HTMLDivElement>(null);
  return <>
    <button type="button" popoverTarget={id} title={t('common.more')} aria-label={t('common.more')}
      className={mobile ? 'mobile-key' : undefined}
      style={mobile ? undefined : { minWidth: 36, minHeight: 36, flexShrink: 0, cursor: 'pointer', display: 'grid',
        placeItems: 'center', color: T.termText, border: `1px solid ${T.termBorder}`,
        background: T.termPanel, borderRadius: T.radiusMd }}
      onPointerDown={event => event.preventDefault()}
      onClick={event => {
        const rect = event.currentTarget.getBoundingClientRect();
        const menu = popup.current!;
        menu.style.right = Math.max(4, document.documentElement.clientWidth - rect.right) + 'px';
        menu.style.bottom = document.documentElement.clientHeight - rect.top + 4 + 'px';
        menu.style.maxHeight = Math.max(44, rect.top - 8) + 'px';
      }}>
      <Icon name="more" size={mobile ? 20 : 18} />
    </button>
    <div ref={popup} id={id} popover="auto" aria-label={t('common.more')}
      style={{ inset: 'auto', margin: 0, width: 'max-content', maxWidth: 'min(330px, calc(100vw - 16px))',
        padding: 8, overflowY: 'auto', border: `1px solid ${T.termBorder}`, color: T.termText,
        borderRadius: T.radiusMd, background: T.termBase, boxShadow: T.shadow }}
      onClick={event => {
        if ((event.target as HTMLElement).closest('button') && popup.current!.matches(':popover-open')) popup.current!.hidePopover();
      }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>{children}</div>
    </div>
  </>;
}

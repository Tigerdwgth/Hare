import { useEffect, useRef } from 'react';
import { Icon } from '../icons';
import { useT } from '../i18n/react';
import { useTheme } from '../theme';
import type { SideName } from './side';

/** 还没有会话的地方：整块终端区，或者左右分屏时等着挑会话的那一半（给了 onClose）。 */
export default function EmptyHalf({ side, active, tabsOnTop, onNewSession, onClose }: {
  side?: SideName; active: boolean; tabsOnTop: boolean; onNewSession: () => void; onClose?: () => void;
}) {
  const T = useTheme(), t = useT();
  const root = useRef<HTMLDivElement>(null), waiting = onClose !== undefined;
  // 键盘跟着过来：留在旁边那个终端里，接着打的字就进了它。用 Tab 走到它的按钮上时已经在里面了
  useEffect(() => { if (waiting && active && !root.current!.contains(document.activeElement)) root.current!.focus({ preventScroll: true }); }, [waiting, active]);
  return <div ref={root} className={waiting ? 'split-empty' : undefined} data-side={side} data-active={waiting && active} tabIndex={waiting ? -1 : undefined}
    onKeyDown={event => { if (waiting && event.key === 'Escape') { event.preventDefault(); onClose(); } }}
    style={{
      flex: 1, position: 'relative', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '0.75rem',
      padding: '0 12px', textAlign: 'center', color: T.textMuted,
    }}>
    {waiting && <button type="button" title={t('split.closeTitle')} aria-label={t('split.close')} onClick={onClose}><Icon name="close" size={14} /></button>}
    <div style={{
      width: '56px', height: '56px', borderRadius: '14px', background: T.bgCard, border: `1px solid ${T.border}`,
      display: 'flex', alignItems: 'center', justifyContent: 'center', marginBottom: '0.25rem',
    }}><Icon name={waiting ? 'split' : 'terminal'} size={26} /></div>
    <div style={{ fontSize: '0.9rem', color: T.textSecondary, fontWeight: 500 }}>{t(waiting ? 'split.emptyTitle' : 'dashboard.emptyTitle')}</div>
    <div style={{ fontSize: T.fontCaption, color: T.textMuted }}>
      {t(waiting ? 'split.emptyHint' : tabsOnTop ? 'dashboard.emptyHintTabs' : 'dashboard.emptyHint')}
      <button onClick={onNewSession} style={{ display: 'block', margin: '12px auto', color: T.accent, background: T.bgCard, border: `1px solid ${T.border}`, padding: '8px 16px', borderRadius: T.radiusSm }}>{t('mobile.newSessionButton')}</button>
    </div>
  </div>;
}

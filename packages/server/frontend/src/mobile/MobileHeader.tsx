import { useRef, type ComponentProps, type CSSProperties, type ReactNode } from 'react';
import Avatar from '../Avatar';
import { Icon } from '../icons';
import { useT } from '../i18n/react';
import { sessionHarness } from '../session-harness';
import { LinkNews, TerminalStatus } from '../TerminalHeading';
import { OfflineText } from '../ReconnectBanner';
import type { TerminalLink } from '../composer-session';
import { useTheme } from '../theme';
import LazySheet from './LazySheet';

type ActionItem = ComponentProps<typeof import('./MobileSheet')['MobileActionSheet']>['items'][number];
type Props = {
  title: string; machineId?: string; session?: ComponentProps<typeof TerminalStatus>['session'];
  link: TerminalLink; profile: ComponentProps<typeof Avatar>['profile']; isDark: boolean;
  menuOpen: boolean; onMenu: (open: boolean) => void;
  /** 横屏时收成一行的顶栏点开了 */
  expanded: boolean; onExpand: (expanded: boolean) => void;
  onDrawer: () => void; onSettings: () => void; onUsage: () => void; onTheme: () => void;
  /** 平板横着时：开始左右分屏；分着屏时改给下面这几个。side：这条顶栏管哪一半；quiet：键盘在另一半；tall：有一半是列表，它的顶栏收不成一行，这条也不收 */
  onSplit?: () => void;
  half?: { side: 'left' | 'right'; quiet: boolean; tall: boolean; onSwap: () => void; onClose: () => void };
  /** 平板上排在名字后面的按钮（TabletHeader.tsx） */
  children?: ReactNode;
};

export default function MobileHeader({ title, machineId, session, link, profile, isDark, menuOpen, onMenu, expanded, onExpand, onDrawer, onSettings, onUsage, onTheme, onSplit, half, children }: Props) {
  const T = useTheme(), t = useT(), more = useRef<HTMLButtonElement>(null);
  const harness = session && sessionHarness(session);
  const button: CSSProperties = {
    minWidth: 44, minHeight: 44, padding: 0, flexShrink: 0, display: 'grid', placeItems: 'center',
    background: 'none', border: 0, color: T.textSecondary, font: 'inherit',
  };
  const ellipsis: CSSProperties = { overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' };
  const { offline, away, longDrop } = link;
  // 断线、开发机不在线、连上了还没轮到这个会话，都写在原来那一行里，不另起一行：终端的高矮不变，选中的文字、看的位置都不动
  const trouble = offline ? <>
    <span style={ellipsis}><OfflineText retryAt={offline.retryAt}/></span>
    {offline.retryAt !== null && <span style={{ flexShrink: 0, color: T.accent }}>· {t('mobile.tapToReconnect')}</span>}
  </> : machineId && (away || longDrop) && <span style={ellipsis}>{away ? t('dashboard.machineAway', { machine: machineId }) : t('dashboard.awaitingSession')}</span>;
  const heading = <>
    <strong style={{ ...ellipsis, display: 'block', fontSize: 13, color: half?.quiet ? T.textSecondary : undefined }}>{title}</strong>
    {machineId && <span style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0, color: T.textSecondary, fontSize: T.fontCaption }}>
      <TerminalStatus compact machineId={machineId} session={session} link={link}/>
      {trouble || <span style={ellipsis}>{machineId}{harness && ` · ${t(harness.labelKey)}`}</span>}
    </span>}
  </>;
  const items: ActionItem[] = [
    { key: 'usage', label: t('dashboard.viewUsage'), icon: 'chart', onSelect: onUsage },
    { key: 'theme', label: t('mobile.toggleTheme'), icon: isDark ? 'sun' : 'moon', onSelect: onTheme },
  ];
  if (machineId) items.unshift({ key: 'settings', label: t('settings.title'), icon: 'settings', onSelect: onSettings });
  if (half) items.unshift({ key: 'swap', label: t('split.swap'), icon: 'swap', onSelect: half.onSwap });
  return <>
    <header className="mobile-header" data-terminal={!!machineId && !half?.tall} data-expanded={expanded} data-side={half?.side} style={{
      display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0,
      background: T.bgPanel, borderBottom: `1px solid ${T.border}`,
    }}>
      {machineId && <button className="mobile-landscape-heading" type="button" aria-expanded={expanded}
        aria-label={t(expanded ? 'mobile.hideHeader' : 'mobile.showHeader')} onClick={() => onExpand(!expanded)}
        style={{ ...button, display: undefined, minHeight: 22, fontSize: T.fontCaption, color: half && !half.quiet ? T.textPrimary : T.textSecondary }}>
        <span style={ellipsis}>{title}</span><Icon name={expanded ? 'chevron-up' : 'chevron-down'} size={14}/>
      </button>}
      {machineId && trouble && <button className="mobile-landscape-state terminal-reconnect" type="button" disabled={!offline} onClick={offline?.onRetry}
        style={{ ...button, display: undefined, minHeight: 22, fontSize: T.fontCaption }}>{trouble}</button>}
      {machineId && <LinkNews machineId={machineId} link={link}/>}
      <div className="mobile-header-details" style={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 2 }}>
        <button type="button" onClick={onDrawer} aria-label={t('mobile.sessionList')} title={t('mobile.sessionList')} style={button}><Icon name="menu" size={20}/></button>
        {!machineId && <button type="button" onClick={onSettings} aria-label={t('settings.title')} style={button}><Avatar profile={profile} size={22} radius="50%" style={{ display: 'block' }}/></button>}
        {offline && machineId ? <button className="terminal-reconnect" type="button" onClick={offline.onRetry} style={{ ...button, display: 'block', placeItems: undefined, flex: 1, minWidth: 0, textAlign: 'left', color: T.textPrimary }}>{heading}</button>
          : <div style={{ minWidth: 0, flex: 1 }}>{heading}</div>}
        {children}
      </div>
      {onSplit && <button className="mobile-header-more mobile-header-split" type="button" onClick={onSplit} title={t('split.startTitle')} aria-label={t('split.start')} style={button}><Icon name="split" size={20}/></button>}
      {half && <button className="mobile-header-more mobile-header-split" type="button" onClick={half.onClose} title={t('split.closeTitle')} aria-label={t('split.close')} style={button}><Icon name="close" size={20}/></button>}
      <button className="mobile-header-more" type="button" onClick={() => onMenu(true)} aria-label={t('common.more')} data-more ref={more} style={button}><Icon name="more" size={20}/></button>
    </header>
    {menuOpen && <LazySheet title={t('common.more')} hanging={more} items={items.map(item => ({
      ...item, onSelect: () => { onMenu(false); item.onSelect(); },
    }))} onClose={() => onMenu(false)}/>}
  </>;
}

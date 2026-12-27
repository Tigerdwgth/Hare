import { useState, type ComponentProps, type CSSProperties } from 'react';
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
  questions: number; collapsed: boolean; unseen: boolean; onQuestions: () => void;
  onDrawer: () => void; onSettings: () => void; onUsage: () => void; onBoard?: () => void; onTheme: () => void;
};

export default function MobileHeader({ title, machineId, session, link, profile, isDark, menuOpen, onMenu, questions,
  collapsed, unseen, onQuestions, onDrawer, onSettings, onUsage, onBoard, onTheme }: Props) {
  const T = useTheme(), t = useT();
  const [expanded, setExpanded] = useState(false);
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
    <strong style={{ ...ellipsis, display: 'block', fontSize: 13 }}>{title}</strong>
    {machineId && <span style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0, color: T.textSecondary, fontSize: T.fontCaption }}>
      <TerminalStatus compact machineId={machineId} session={session} link={link}/>
      {trouble || <span style={ellipsis}>{machineId}{harness && ` · ${t(harness.labelKey)}`}</span>}
    </span>}
  </>;
  const items: ActionItem[] = [
    { key: 'usage', label: t('dashboard.viewUsage'), icon: 'chart', onSelect: onUsage },
    { key: 'theme', label: t('mobile.toggleTheme'), icon: isDark ? 'sun' : 'moon', onSelect: onTheme },
  ];
  if (machineId) {
    items.unshift({ key: 'settings', label: t('settings.title'), icon: 'settings', onSelect: onSettings });
    if (onBoard) items.push({ key: 'board', label: t('mobile.taskBoard'), icon: 'board', onSelect: onBoard });
  }
  return <>
    <header className="mobile-header" data-terminal={!!machineId} data-expanded={expanded} style={{
      display: 'flex', alignItems: 'center', gap: 2, flexShrink: 0,
      background: T.bgPanel, borderBottom: `1px solid ${T.border}`,
    }}>
      {machineId && <button className="mobile-landscape-heading" type="button" aria-expanded={expanded}
        aria-label={t(expanded ? 'mobile.hideHeader' : 'mobile.showHeader')} onClick={() => setExpanded(!expanded)}
        style={{ ...button, display: undefined, minHeight: 22, fontSize: T.fontCaption }}>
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
        {!machineId && onBoard && <button type="button" onClick={onBoard} title={t('mobile.taskBoard')} aria-label={t('mobile.boardShort')} style={button}><Icon name="board" size={20}/></button>}
      </div>
      {questions > 0 && <button className="mobile-question-count" type="button"
        onClick={onQuestions} aria-expanded={!collapsed} aria-label={t(unseen ? 'messages.newQuestions' : 'messages.pendingQuestions', { count: questions })}
        style={{ ...button, fontSize: T.fontCaption }}>
        <span style={{ borderRadius: T.radiusPill, padding: '2px 8px', ...(unseen ? { background: T.danger, border: `1px solid ${T.danger}`, color: T.bgPanel, fontWeight: 700 }
          : { background: T.accentDim, border: `1px solid ${T.borderAccent}`, color: T.accent }) }}>{questions}</span>
      </button>}
      <button className="mobile-header-more" type="button" onClick={() => onMenu(true)} aria-label={t('common.more')} style={button}><Icon name="more" size={20}/></button>
    </header>
    {menuOpen && <LazySheet title={t('common.more')} items={items.map(item => ({
      ...item, onSelect: () => { onMenu(false); item.onSelect(); },
    }))} onClose={() => onMenu(false)}/>}
  </>;
}

import { useTheme } from './theme';
import { useT } from './i18n/react';
import { Icon } from './icons';

// 会话行上、状态灯右侧的消息徽标（docs/session-messaging.md 6.1 / 6.2）。桌面版 SessionTabs 与
// 手机版 MobileSessionList 共用。数据来自 session-messages.js 的 sessionBadges()。
//   · 数字：发给这个会话、自己还没在页面上看过的消息数；
//   · 双向箭头（swap）：这个会话有「已送达、等回复」的对话；
//   · 灰色暂停（pause）：有发给它、还在排队的消息（悬停看原因：对方在忙 / 等权限 / 有人在打字…）。
// 首屏就要画，所以单独成一个小文件，消息面板本体是懒加载的。

/**
 * @param {{ badge?: {unread:number, awaiting:boolean, queued:number, queuedReasons:string[]}, size?: 'sm'|'md', onOpen: () => void }} props
 */
export default function SessionMessageBadge({ badge, size = 'sm', onOpen }) {
  const T = useTheme();
  const t = useT();
  if (!badge || (!badge.unread && !badge.awaiting && !badge.queued)) return null;
  const font = size === 'md' ? T.fontCaption : T.fontBadge;
  const iconSize = size === 'md' ? 13 : 11;
  return (
    <button type="button" aria-label={t('sessions.menuViewMessages')}
      onClick={(e) => { e.stopPropagation(); onOpen(); }}
      onMouseDown={(e) => e.stopPropagation()} onTouchStart={(e) => e.stopPropagation()}
      className="sess-msg-badge" style={{
        border: 0, padding: 0, background: 'none', cursor: 'pointer',
        display: 'inline-flex', alignItems: 'center', gap: '3px', flexShrink: 0,
      }}>
      {badge.unread > 0 && (
        <span
          title={t('sessions.badgeUnreadTitle', { count: badge.unread })}
          aria-label={t('sessions.badgeUnreadAria', { count: badge.unread })}
          style={{
            minWidth: size === 'md' ? '18px' : '15px', height: size === 'md' ? '18px' : '15px',
            padding: '0 4px', borderRadius: T.radiusPill, background: T.accentFill, color: T.onAccent,
            fontSize: font, fontWeight: 600, lineHeight: size === 'md' ? '18px' : '15px', textAlign: 'center',
          }}
        >{badge.unread > 99 ? '99+' : badge.unread}</span>
      )}
      {badge.awaiting && (
        <span title={t('sessions.badgeAwaitingTitle')} aria-label={t('sessions.badgeAwaitingAria')} style={{ color: T.accent, display: 'inline-flex' }}><Icon name="swap" size={iconSize} /></span>
      )}
      {badge.queued > 0 && (
        <span
          title={badge.queuedReasons.length
            ? t('sessions.badgeQueuedReasonsTitle', { count: badge.queued, reasons: badge.queuedReasons.join(t('sessions.badgeReasonSeparator')) })
            : t('sessions.badgeQueuedTitle', { count: badge.queued })}
          aria-label={t('sessions.badgeQueuedAria')}
          style={{ color: T.textMuted, opacity: 0.8, display: 'inline-flex' }}
        ><Icon name="pause" size={iconSize} /></span>
      )}
    </button>
  );
}

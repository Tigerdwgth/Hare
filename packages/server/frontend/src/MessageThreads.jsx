import { memo, useEffect } from 'react';
import { useTheme } from './theme';
import { threadStateLabel, describeStatus, statusTone, senderLabel } from './session-messages';
import { formatClock, formatDateTime } from './i18n';
import { useT } from './i18n/react';
import { Icon } from './icons';

// 会话间消息的线程视图：桌面版消息抽屉（MessagesPanel）与手机版消息页（mobile/MobileMessages）共用。
// 只在打开消息界面时才用到，随那两个懒加载块走，不进首屏。第一期只读（人不能从页面发消息）。

/** 今天的只写时:分，别的日子带上月日（中文「11月5日 09:03」，英文「Nov 5 09:03」）。调用方要订阅语言（useT）。 */
function formatTime(ts, today = new Date().toDateString()) {
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const hm = formatClock(d);
  if (d.toDateString() === today) return hm;
  return `${formatDateTime(d, { month: 'short', day: 'numeric' })} ${hm}`;
}

/** 状态标签的配色：失败标红（不弹提示打扰人，只在这里标红）、排队灰、等回复强调色、其余绿。 */
function chipColors(T, state) {
  if (state === 'failed' || state === 'expired') return { color: T.danger, background: T.dangerDim, border: T.danger };
  if (state === 'pending') return { color: T.textMuted, background: T.bgCard, border: T.border };
  if (state === 'awaiting') return { color: T.accent, background: T.accentDim, border: T.borderAccent };
  return { color: T.success, background: T.successDim, border: 'transparent' };
}

export function StateChip({ state }) {
  const T = useTheme();
  useT();   // 标签按当前语言取词，换语言要重渲染
  const c = chipColors(T, state);
  return (
    <span
      data-thread-state={state}
      style={{
        flexShrink: 0, whiteSpace: 'nowrap', fontSize: T.fontCaption, fontWeight: 500,
        padding: '0 6px', borderRadius: T.radiusPill,
        color: c.color, background: c.background, border: `1px solid ${c.border}`,
      }}
    >{threadStateLabel(state)}</span>
  );
}

/** 会话名：给了 onOpenSession 就是可点的（点了打开那个会话的终端）。 */
function SessionName({ sessionRef, sessionLabel, onOpenSession }) {
  const T = useTheme();
  const t = useT();
  const label = sessionLabel(sessionRef);
  if (!onOpenSession) return <span style={{ color: T.textSecondary }}>{label}</span>;
  return (
    <button
      type="button"
      className="msg-session-link"
      title={t('messages.openSessionTerminal', { target: `${sessionRef.machineId}:${sessionRef.sessionId}` })}
      onClick={(e) => { e.stopPropagation(); onOpenSession(sessionRef); }}
      style={{
        background: 'none', border: 'none', padding: 0, cursor: 'pointer',
        color: T.accent, fontFamily: T.fontSans, fontSize: 'inherit', fontWeight: 500,
        minWidth: 0, minHeight: T.controlSize, maxWidth: '100%',
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}
    >{label}</button>
  );
}

/** 一条消息的对话气泡。线程发起方的在左边，对方的在右边。 */
function Bubble({ message, leftSide, sessionLabel, onOpenSession }) {
  const T = useTheme();
  const t = useT();
  const tone = statusTone(message.status);
  return (
    <div
      data-message-id={message.id}
      style={{ display: 'flex', flexDirection: 'column', alignItems: leftSide ? 'flex-start' : 'flex-end', gap: '2px' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: T.fontCaption, color: T.textMuted, maxWidth: '100%' }}>
        {message.from ? <SessionName sessionRef={message.from} sessionLabel={sessionLabel} onOpenSession={onOpenSession} />
          : <span>{senderLabel(message, sessionLabel)}</span>}
        {message.auto && (
          <span title={t('messages.autoReplyTitle')} style={{
            flexShrink: 0, border: `1px solid ${T.border}`, borderRadius: '3px', padding: '0 3px', fontSize: T.fontCaption,
          }}>{t('messages.autoReply')}</span>
        )}
        <span style={{ flexShrink: 0 }}>{formatTime(message.createdAt)}</span>
      </div>
      <div style={{
        maxWidth: '92%', padding: '6px 9px', borderRadius: '10px',
        background: leftSide ? T.bgCard : T.accentDim,
        border: `1px solid ${tone === 'failed' ? T.danger : T.border}`,
        color: T.textPrimary, fontSize: T.fontCaption, lineHeight: 1.45,
        whiteSpace: 'pre-wrap', wordBreak: 'break-word', overflowWrap: 'anywhere',
      }}>{message.text}</div>
      <div
        data-message-status={message.status}
        style={{ fontSize: T.fontCaption, color: tone === 'failed' ? T.danger : T.textMuted }}
      >{describeStatus(message)}</div>
    </div>
  );
}

/**
 * 线程展开后的对话。展开着的时候来了新消息也算看到了：每次消息变化都把它们交给 onSeen（发已读）。
 */
export function ThreadConversation({ thread, sessionLabel, onOpenSession, onSeen }) {
  useEffect(() => { onSeen?.(thread.messages); }, [thread.messages, onSeen]);
  const starter = thread.first;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px', padding: '8px 4px 4px' }}>
      {thread.messages.map(m => (
        <Bubble
          key={m.id} message={m}
          leftSide={m.from && starter.from
            ? m.from.machineId === starter.from.machineId && m.from.sessionId === starter.from.sessionId
            : m.from === starter.from && m.fromUser === starter.fromUser}
          sessionLabel={sessionLabel} onOpenSession={onOpenSession}
        />
      ))}
    </div>
  );
}

/** 线程行的标题：发起方 → 接收方、首句、时间、状态。 */
export const ThreadHeader = memo(function ThreadHeader({ thread, sessionLabel, onOpenSession, today }) {
  const T = useTheme();
  const t = useT();
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0, flex: 1 }}>
      {/* 两个名字一行放不下时收件人换到下一行，不截断 */}
      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '2px 5px', minWidth: 0, fontSize: T.fontCaption }}>
        <span style={{ minWidth: 0, display: 'inline-flex', overflow: 'hidden' }}>
          {thread.from ? <SessionName sessionRef={thread.from} sessionLabel={sessionLabel} onOpenSession={onOpenSession} />
            : <span>{senderLabel(thread.first, sessionLabel)}</span>}
        </span>
        <Icon name="arrow-right" size={12} style={{ color: T.textMuted }} />
        <span style={{ minWidth: 0, display: 'inline-flex', overflow: 'hidden', flex: '1 1 auto' }}>
          <SessionName sessionRef={thread.to} sessionLabel={sessionLabel} onOpenSession={onOpenSession} />
        </span>
        <StateChip state={thread.state} />
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
        <span style={{
          flex: 1, minWidth: 0, color: T.textSecondary, fontSize: T.fontCaption,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>{thread.first.text}</span>
        {thread.messages.length > 1 && (
          <span style={{ color: T.textMuted, fontSize: T.fontCaption, flexShrink: 0 }}>{t('messages.messageCount', { count: thread.messages.length })}</span>
        )}
        <span style={{ color: T.textMuted, fontSize: T.fontCaption, flexShrink: 0 }}>{formatTime(thread.lastAt, today)}</span>
      </div>
    </div>
  );
});

export function UnseenDot({ show }) {
  const T = useTheme();
  const t = useT();
  return (
    <span
      aria-label={show ? t('messages.unread') : undefined}
      style={{ width: '6px', height: '6px', borderRadius: '50%', flexShrink: 0, background: show ? T.accentFill : 'transparent' }}
    />
  );
}

export function EmptyThreads({ text }) {
  const T = useTheme();
  return <div style={{ padding: '2rem 1rem', textAlign: 'center', color: T.textMuted, fontSize: T.fontCaption }}>{text}</div>;
}

/** 列表被 relay 截断时的说明（只拉最近的一页）。 */
export function TruncatedNote({ show }) {
  const T = useTheme();
  const t = useT();
  if (!show) return null;
  return <div style={{ padding: '6px 10px', color: T.textMuted, fontSize: T.fontCaption }}>{t('messages.truncatedNote')}</div>;
}

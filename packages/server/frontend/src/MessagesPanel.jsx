import { useEffect, useMemo, useState } from 'react';
import { useTheme } from './theme';
import { filterThreads, hasUnseen } from './session-messages';
import { useT } from './i18n/react';
import {
  ThreadHeader, ThreadConversation, UnseenDot, EmptyThreads, TruncatedNote,
} from './MessageThreads';
import { Icon } from './icons';
import GroupMessageForm from './GroupMessageForm';

// 桌面版的会话间消息抽屉（docs/session-messaging.md 6.1）。懒加载，不进首屏块。
//
// 盖在终端区右侧，不挤压终端：终端区一变窄就触发 resize，tmux 窗口跟着缩，连累同时在看的
// 其他观众（LESSONS_LEARNED「2026-11-05」）。所以它是浮层而不是并排的一栏 —— 浮层外壳
// （绝对定位、宽度、阴影）在 Dashboard 里，这里只填满外壳。

const KINDS = [
  { key: 'all', labelKey: 'messages.filterAll' },
  { key: 'awaiting', labelKey: 'messages.filterAwaiting' },
  { key: 'failed', labelKey: 'messages.filterFailed' },
];

/**
 * @param {{
 *   threads: object[], hasMore: boolean,
 *   sessionFilter: {machineId:string, sessionId:string}|null, onClearSessionFilter: () => void,
 *   sessionLabel: (ref: object) => string, canSee: (machineId: string, sessionId: string) => boolean,
 *   onSeen: (messages: object[]) => void, onOpenSession: (ref: object) => void, onClose: () => void,
 * }} props
 */
export default function MessagesPanel({
  threads, hasMore, sessionFilter, onClearSessionFilter, sessionLabel, canSee, onSeen, onOpenSession, onClose, groupSend,
}) {
  const T = useTheme();
  const t = useT();
  const [kind, setKind] = useState('all');
  const today = new Date().toDateString();
  const [expanded, setExpanded] = useState(() => new Set());

  // Esc 关抽屉（与右键菜单、弹窗一致）
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const shown = useMemo(
    () => filterThreads(threads, { session: sessionFilter, kind }),
    [threads, sessionFilter, kind]
  );

  // 筛到某个会话（右键「查看消息」）时线程全部展开：本来就是来看这个会话的对话的
  const isOpen = (threadId) => !!sessionFilter || expanded.has(threadId);
  const toggle = (threadId) => setExpanded((prev) => {
    const next = new Set(prev);
    if (next.has(threadId)) next.delete(threadId); else next.add(threadId);
    return next;
  });

  return (
    <div
      role="dialog"
      aria-label={t('messages.panelTitle')}
      className="hare-fade"
      style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
    >
      <style>{`.msg-thread-row:hover { background: ${T.bgHover} !important; } .msg-session-link:hover { text-decoration: underline; }`}</style>
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '10px 12px', borderBottom: `1px solid ${T.border}` }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: '0.82rem', fontWeight: 600 }}>{t('messages.panelTitle')}</div>
          <div style={{ fontSize: '0.64rem', color: T.textMuted, marginTop: '2px' }}>{t('messages.panelSubtitle')}</div>
        </div>
        <button
          type="button" onClick={onClose} title={t('messages.closeTitle')} aria-label={t('messages.closeAria')}
          style={{ background: 'none', border: 'none', color: T.textMuted, cursor: 'pointer', padding: '2px 6px', display: 'inline-flex' }}
        ><Icon name="close" size={15} /></button>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: '4px', padding: '6px 12px', borderBottom: `1px solid ${T.border}`, flexWrap: 'wrap' }}>
        {KINDS.map(k => (
          <button
            key={k.key} type="button" className="view-pill"
            aria-pressed={kind === k.key}
            onClick={() => setKind(k.key)}
            style={{
              background: kind === k.key ? T.accentDim : 'none',
              border: `1px solid ${kind === k.key ? T.borderAccent : 'transparent'}`,
              color: kind === k.key ? T.accent : T.textMuted,
              borderRadius: T.radiusPill, cursor: 'pointer', padding: '2px 10px',
              fontSize: '0.7rem', fontFamily: T.fontSans,
            }}
          >{t(k.labelKey)}</button>
        ))}
        {sessionFilter && (
          <span style={{
            display: 'inline-flex', alignItems: 'center', gap: '4px', marginLeft: 'auto',
            fontSize: '0.68rem', color: T.textSecondary, border: `1px solid ${T.border}`,
            borderRadius: T.radiusPill, padding: '1px 4px 1px 8px', maxWidth: '60%',
          }}>
            <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t('messages.onlySession', { session: sessionLabel(sessionFilter) })}</span>
            <button
              type="button" onClick={onClearSessionFilter} aria-label={t('messages.clearSessionFilterAria')} title={t('messages.clearSessionFilterTitle')}
              style={{ background: 'none', border: 'none', color: T.textMuted, cursor: 'pointer', padding: '0 4px', display: 'inline-flex' }}
            ><Icon name="close" size={12} /></button>
          </span>
        )}
      </div>

      {groupSend && <GroupMessageForm {...groupSend} />}
      <div style={{ flex: 1, overflowY: 'auto', padding: '4px 0' }}>
        {shown.length === 0 && (
          <>
            <EmptyThreads text={threads.length === 0 ? t('messages.emptyNoMessages') : t('messages.emptyNoMatch')} />
            {threads.length > 0 && <div style={{ textAlign: 'center' }}>
              <button type="button" style={{ background: T.bgHover, color: T.accent, border: 'none', borderRadius: T.radiusSm, padding: '4px 12px', cursor: 'pointer' }}
                onClick={() => { setKind('all'); onClearSessionFilter(); }}>{t('messages.resetFilters')}</button>
            </div>}
          </>
        )}
        {shown.map(th => {
          const open = isOpen(th.threadId);
          return (
            <div key={th.threadId} data-thread-id={th.threadId} style={{ borderBottom: `1px solid ${T.border}` }}>
              <div
                className="msg-thread-row"
                role="button" tabIndex={0} aria-expanded={open}
                onClick={() => { if (!sessionFilter) toggle(th.threadId); }}
                onKeyDown={(e) => {
                  if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ') && !sessionFilter) {
                    e.preventDefault();
                    toggle(th.threadId);
                  }
                }}
                style={{
                  display: 'flex', alignItems: 'center', gap: '6px', padding: '8px 12px',
                  cursor: sessionFilter ? 'default' : 'pointer',
                }}
              >
                <UnseenDot show={hasUnseen(th, canSee)} />
                <ThreadHeader thread={th} sessionLabel={sessionLabel} onOpenSession={onOpenSession} today={today} />
              </div>
              {open && (
                <div style={{ padding: '0 12px 10px' }}>
                  <ThreadConversation thread={th} sessionLabel={sessionLabel} onOpenSession={onOpenSession} onSeen={onSeen} />
                </div>
              )}
            </div>
          );
        })}
        <TruncatedNote show={hasMore} />
      </div>
    </div>
  );
}

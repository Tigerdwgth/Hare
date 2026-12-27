import { useMemo, useState } from 'react';
import { useTheme } from '../theme';
import { filterThreads, hasUnseen, senderLabel } from '../session-messages';
import {
  ThreadHeader, ThreadConversation, UnseenDot, EmptyThreads, TruncatedNote,
} from '../MessageThreads';
import { MobileSheetShell } from './MobileSheet';
import { useT } from '../i18n/react';
import { useBackLayer } from '../back-stack';
import GroupMessageForm from '../GroupMessageForm';

// 手机版的会话间消息（docs/session-messaging.md 6.2），第一期只读。懒加载，不进首屏块。
//  · 顶栏 ✉ → 整页：全部线程列表 → 点一条进线程页（对话气泡），‹ 返回列表；
//  · 会话 ⋯ →「消息」→ 底部面板：这个会话相关的线程，全部展开。
// 线程视图与桌面版抽屉共用 MessageThreads.jsx。

const ROW_MIN_HEIGHT = 56;

function PageHeader({ title, onBack, backLabel }) {
  const T = useTheme();
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: '4px', margin: '0 calc(-1 * var(--safe-right)) 0 calc(-1 * var(--safe-left))',
      padding: '2px calc(4px + var(--safe-right)) 2px calc(4px + var(--safe-left))',
      borderBottom: `1px solid ${T.border}`, background: T.bgPanel, flexShrink: 0,
    }}>
      <button
        type="button" onClick={onBack} aria-label={backLabel}
        style={{
          minWidth: '44px', minHeight: '44px', background: 'none', border: 'none',
          color: T.textSecondary, fontSize: '1.2rem', flexShrink: 0,
        }}
      >‹</button>
      <span style={{
        flex: 1, minWidth: 0, fontSize: T.fontBody, fontWeight: 600,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>{title}</span>
    </div>
  );
}

/**
 * 整页：线程列表 ↔ 线程页。
 * @param {{ threads: object[], hasMore: boolean, sessionLabel: Function, canSee: Function,
 *           onSeen: Function, onOpenSession: Function, onClose: () => void }} props
 */
export default function MobileMessagesPage({ threads, hasMore, sessionLabel, canSee, onSeen, onOpenSession, onClose, groupSend }) {
  const today = new Date().toDateString();
  const T = useTheme();
  const t = useT();
  const [openId, setOpenId] = useState(null);
  // 线程被 relay 删掉了（终态且已取走）就回到列表，不留一个空页
  const thread = openId ? threads.find(item => item.threadId === openId) || null : null;
  useBackLayer(thread !== null, () => setOpenId(null));

  if (thread) {
    return (
      <div role="dialog" aria-label={t('mobile.threadAria')} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: T.bgBase }}>
        <PageHeader title={`${senderLabel(thread.first, sessionLabel)} → ${sessionLabel(thread.to)}`} onBack={() => setOpenId(null)} backLabel={t('mobile.backToMessages')} />
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch', padding: '8px 12px calc(16px + var(--safe-bottom))' }}>
          <ThreadConversation thread={thread} sessionLabel={sessionLabel} onOpenSession={onOpenSession} onSeen={onSeen} />
        </div>
      </div>
    );
  }

  return (
    <div role="dialog" aria-label={t('mobile.sessionMessages')} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: T.bgBase }}>
      <PageHeader title={t('mobile.sessionMessages')} onBack={onClose} backLabel={t('mobile.closeMessages')} />
      {groupSend && <GroupMessageForm {...groupSend} />}
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch', paddingBottom: 'var(--safe-bottom)' }}>
        {threads.length === 0 && <EmptyThreads text={t('mobile.noMessages')} />}
        {threads.map(item => (
          <button
            key={item.threadId}
            type="button"
            data-thread-id={item.threadId}
            onClick={() => setOpenId(item.threadId)}
            style={{
              display: 'flex', alignItems: 'center', gap: '8px',
              font: 'inherit', cursor: 'pointer',
              minHeight: `${ROW_MIN_HEIGHT}px`, padding: '10px 12px',
              width: '100%', border: 0, borderBottom: `1px solid ${T.border}`, textAlign: 'left',
              color: T.textPrimary, background: 'none', fontFamily: T.fontSans,
            }}
          >
            <UnseenDot show={hasUnseen(item, canSee)} />
            {/* 列表行里会话名不做成链接：整行是「进线程」的大目标，手指点不准两种意思 */}
            <ThreadHeader thread={item} sessionLabel={sessionLabel} today={today} />
            <span aria-hidden="true" style={{ color: T.textMuted, flexShrink: 0 }}>›</span>
          </button>
        ))}
        <TruncatedNote show={hasMore} />
      </div>
    </div>
  );
}

/**
 * 底部面板：一个会话相关的线程，全部展开（打开即算看过）。
 * @param {{ session: {machineId:string, sessionId:string}, threads: object[], sessionLabel: Function,
 *           onSeen: Function, onOpenSession: Function, onClose: () => void }} props
 */
export function MobileSessionMessagesSheet({ session, threads, sessionLabel, onSeen, onOpenSession, onClose }) {
  const T = useTheme();
  const t = useT();
  const shown = useMemo(() => filterThreads(threads, { session }), [threads, session]);
  const today = new Date().toDateString();
  return (
    <MobileSheetShell title={t('mobile.messages')} subtitle={sessionLabel(session)} onClose={onClose}>
      <div style={{ overflowY: 'auto', WebkitOverflowScrolling: 'touch', padding: '0 12px' }}>
        {shown.length === 0 && <EmptyThreads text={t('mobile.noSessionMessages')} />}
        {shown.map(item => (
          <div key={item.threadId} data-thread-id={item.threadId} style={{ borderTop: `1px solid ${T.border}`, padding: '10px 0' }}>
            <ThreadHeader thread={item} sessionLabel={sessionLabel} today={today} />
            <ThreadConversation thread={item} sessionLabel={sessionLabel} onOpenSession={onOpenSession} onSeen={onSeen} />
          </div>
        ))}
      </div>
    </MobileSheetShell>
  );
}

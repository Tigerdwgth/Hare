import { useMemo, useState } from 'react';
import { useTheme } from '../theme';
import { filterThreads, hasUnseen } from '../session-messages';
import {
  ThreadHeader, ThreadConversation, UnseenDot, EmptyThreads, TruncatedNote,
} from '../MessageThreads';
import { MobileSheetShell } from './MobileSheet';

// 手机版的会话间消息（docs/session-messaging.md 6.2），第一期只读。懒加载，不进首屏块。
//  · 顶栏 ✉ → 整页：全部线程列表 → 点一条进线程页（对话气泡），‹ 返回列表；
//  · 会话 ⋯ →「消息」→ 底部面板：这个会话相关的线程，全部展开。
// 线程视图与桌面版抽屉共用 MessageThreads.jsx。

const ROW_MIN_HEIGHT = 56;

function PageHeader({ title, onBack, backLabel }) {
  const T = useTheme();
  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: '4px', padding: '2px 4px',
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
        flex: 1, minWidth: 0, fontSize: '0.88rem', fontWeight: 600,
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>{title}</span>
      <span style={{ color: T.textMuted, fontSize: '0.68rem', paddingRight: '10px', flexShrink: 0 }}>只读</span>
    </div>
  );
}

/**
 * 整页：线程列表 ↔ 线程页。
 * @param {{ threads: object[], hasMore: boolean, sessionLabel: Function, canSee: Function,
 *           onSeen: Function, onOpenSession: Function, onClose: () => void }} props
 */
export default function MobileMessagesPage({ threads, hasMore, sessionLabel, canSee, onSeen, onOpenSession, onClose }) {
  const T = useTheme();
  const [openId, setOpenId] = useState(null);
  // 线程被 relay 删掉了（终态且已取走）就回到列表，不留一个空页
  const thread = openId ? threads.find(t => t.threadId === openId) || null : null;

  if (thread) {
    return (
      <div role="dialog" aria-label="消息线程" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: T.bgBase }}>
        <PageHeader title={`${sessionLabel(thread.from)} → ${sessionLabel(thread.to)}`} onBack={() => setOpenId(null)} backLabel="返回消息列表" />
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch', padding: '8px 12px 16px' }}>
          <ThreadConversation thread={thread} sessionLabel={sessionLabel} onOpenSession={onOpenSession} onSeen={onSeen} />
        </div>
      </div>
    );
  }

  return (
    <div role="dialog" aria-label="会话间消息" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', background: T.bgBase }}>
      <PageHeader title="会话间消息" onBack={onClose} backLabel="关闭消息" />
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', WebkitOverflowScrolling: 'touch' }}>
        {threads.length === 0 && <EmptyThreads text="还没有会话间消息" />}
        {threads.map(t => (
          <div
            key={t.threadId}
            role="button"
            data-thread-id={t.threadId}
            onClick={() => setOpenId(t.threadId)}
            style={{
              display: 'flex', alignItems: 'center', gap: '8px',
              minHeight: `${ROW_MIN_HEIGHT}px`, padding: '10px 12px',
              borderBottom: `1px solid ${T.border}`,
            }}
          >
            <UnseenDot show={hasUnseen(t, canSee)} />
            {/* 列表行里会话名不做成链接：整行是「进线程」的大目标，手指点不准两种意思 */}
            <ThreadHeader thread={t} sessionLabel={sessionLabel} />
            <span aria-hidden="true" style={{ color: T.textMuted, flexShrink: 0 }}>›</span>
          </div>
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
  const shown = useMemo(() => filterThreads(threads, { session }), [threads, session]);
  return (
    <MobileSheetShell title="消息" subtitle={sessionLabel(session)} onClose={onClose}>
      <div style={{ overflowY: 'auto', WebkitOverflowScrolling: 'touch', padding: '0 12px' }}>
        {shown.length === 0 && <EmptyThreads text="这个会话还没有收发过会话间消息" />}
        {shown.map(t => (
          <div key={t.threadId} data-thread-id={t.threadId} style={{ borderTop: `1px solid ${T.border}`, padding: '10px 0' }}>
            <ThreadHeader thread={t} sessionLabel={sessionLabel} />
            <ThreadConversation thread={t} sessionLabel={sessionLabel} onOpenSession={onOpenSession} onSeen={onSeen} />
          </div>
        ))}
      </div>
    </MobileSheetShell>
  );
}

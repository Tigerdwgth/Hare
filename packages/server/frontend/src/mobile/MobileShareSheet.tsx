import { useEffect, useMemo, useRef, useState } from 'react';
import { draftOf } from '../composer-draft';
import type { DraftStore } from '../composer-drafts';
import ErrorText from '../ErrorText';
import { formatBytes } from '../i18n';
import { useT } from '../i18n/react';
import { DIALOG_LAYER } from '../layers';
import { shortMachineId } from '../machine-name';
import { nativeApp } from '../native/app';
import type { SessionRef } from '../native/host';
import { deliver, finishShare, isTooLarge, readShare, type Share } from '../native/share';
import { effectiveSessionPhase } from '../pixel-office/sessionPhase';
import type { AgentPhase } from '../pixel-office/types';
import { sessionKey } from '../session-key';
import { compareSessionActivity, distinctSessionTitles, getRunningSessionCommand, getRunningSessionDetail } from '../session-list-utils';
import { searchSessionsAndFolders } from '../session-search';
import { SessionLight, SessionName, SessionsLoading } from '../SessionListParts';
import SessionSearch from '../SessionSearch';
import { MAX_UPLOAD_BYTES } from '../upload-transport';
import { useTheme } from '../theme';
import { MobileSheetShell } from './MobileSheet';

export type ShareSession = SessionRef & { cwd?: string; statusPhase?: AgentPhase };
export type OpenSession = (machineId: string, sessionId: string, command: string[], cwd?: string) => void;

/** 从别的 app 分享进来：挑一个会话，打开它的终端，文字放进输入框，文件上传。发不发由用户在终端里决定。 */
export default function MobileShareSheet({ share, sessions, drafts, onOpen }: {
  share: Share; sessions: ShareSession[] | null; drafts: DraftStore; onOpen: OpenSession;
}) {
  const t = useT();
  const T = useTheme();
  const [query, setQuery] = useState('');
  const [reading, setReading] = useState(false);
  const [error, setError] = useState('');
  const shownRef = useRef(false);
  useEffect(() => {
    shownRef.current = true;
    return () => { shownRef.current = false; };
  }, []);
  const names = useMemo(() => distinctSessionTitles(sessions ?? []), [sessions]);
  const sorted = useMemo(() => [...sessions ?? []].sort(compareSessionActivity), [sessions]);
  const shown = query.trim() ? searchSessionsAndFolders(null, sorted, query).sessions : sorted;
  const usable = share.items.some(item => !isTooLarge(item));

  async function send(session: ShareSession) {
    setReading(true);
    setError('');
    try {
      const delivery = await readShare(nativeApp!.request, share);
      if (!shownRef.current) return;   // 读的时候关掉了，或者退出了登录
      deliver(draftOf(drafts, session.machineId, session.sessionId), delivery);
      onOpen(session.machineId, session.sessionId, getRunningSessionCommand(session), session.cwd);
      finishShare(share.id);
    } catch (reason) {
      setError(t('mobile.shareReadFailed', { error: (reason as Error).message }));
      setReading(false);
    }
  }

  return <div style={{ position: 'relative', zIndex: DIALOG_LAYER }}>
    <MobileSheetShell title={t('mobile.shareTitle')} onClose={() => finishShare(share.id)}>
      <p style={{ margin: 0, padding: '0 16px 8px', fontSize: T.fontCaption, color: T.textSecondary }}>{t('mobile.shareHint')}</p>
      <ul style={{ margin: 0, padding: '0 16px 8px', listStyle: 'none', maxHeight: '20vh', overflowY: 'auto', flexShrink: 0, fontSize: T.fontCaption, color: T.textSecondary }}>
        {share.items.map((item, index) => <li key={index} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {item.kind === 'text' ? item.text ?? item.name : <>{item.name} <span style={{ color: T.textMuted }}>{formatBytes(item.size)}</span></>}
          {isTooLarge(item) && <span style={{ color: T.danger }}> {t('terminal.uploadTooLarge', { mb: MAX_UPLOAD_BYTES / 1024 / 1024 })}</span>}
        </li>)}
      </ul>
      {error && <div style={{ padding: '0 16px' }}><ErrorText compact>{error}</ErrorText></div>}
      {reading && <div role="status" style={{ padding: '4px 16px 8px', fontSize: T.fontCaption, color: T.textMuted }}>{t('common.loading')}</div>}
      {usable && (sessions === null ? <SessionsLoading /> : <>
        <div style={{ padding: '0 16px 8px', flexShrink: 0 }}><SessionSearch query={query} onChange={setQuery} /></div>
        <div style={{ overflowY: 'auto', minHeight: 0 }}>
          {shown.map(session => <button key={sessionKey(session.machineId, session.sessionId)} type="button" disabled={reading} data-share-session
            onClick={() => { void send(session); }} style={{
              display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', gap: '2px 10px', alignItems: 'center', width: '100%', minHeight: 56,
              padding: '8px 16px', textAlign: 'left', background: 'none', border: 'none', borderTop: `1px solid ${T.border}`,
              color: T.textPrimary, fontSize: T.fontBody, fontFamily: T.fontSans, opacity: reading ? 0.6 : 1,
            }}>
            <SessionLight phase={effectiveSessionPhase(session)} />
            <SessionName name={names.get(sessionKey(session.machineId, session.sessionId))!} />
            <span style={{ gridColumn: 2, fontSize: T.fontCaption, color: T.textSecondary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {shortMachineId(session.machineId)} · {getRunningSessionDetail(session)}
            </span>
          </button>)}
          {shown.length === 0 && <p role="status" style={{ textAlign: 'center', color: T.textSecondary }}>{t(query.trim() ? 'sessions.noMatches' : 'sessions.noRunning')}</p>}
        </div>
      </>)}
    </MobileSheetShell>
  </div>;
}

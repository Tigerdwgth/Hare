import { useEffect, useState } from 'react';
import { useTheme, makeInputBase } from './theme';
import { getRunningSessionTitle, sessionAddress } from './session-list-utils';
import { useT } from './i18n/react';
import { describeServerMessage } from './i18n/server-errors';
import { useDialogFocus, useOverlayClose } from './useDialogFocus';
import { DIALOG_LAYER, OVERLAY } from './layers';

type Target = { machineId: string; sessionId: string };
type Owners = { owner: string | null; availableUsers: string[] };

/**
 * 管理员把一个会话转交给另一个用户（改会话主人）。
 * 名单和当前主人借共享接口读（管理员可读任何会话），转交走 POST /api/session-owners。
 * 成功后 relay 会重推会话列表，这里直接关掉对话框。
 */
export default function SessionTransfer({ token, session, onClose }: { token: string; session: Target; onClose: () => void }) {
  const T = useTheme();
  const t = useT();
  const [state, setState] = useState<Owners | null>(null);
  const [owner, setOwner] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const close = () => { if (!busy) onClose(); };
  const ref = useDialogFocus(close);
  const { machineId, sessionId } = session;

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/session-shares?${new URLSearchParams({ machineId, sessionId })}`, {
      headers: { Authorization: `Bearer ${token}` },
    }).then(async res => {
      const data = await res.json();
      if (!res.ok) throw new Error(describeServerMessage(data, t('sessions.transferLoadFailed')));
      if (!cancelled) setState({ owner: data.owner ?? null, availableUsers: data.availableUsers || [] });
    }).catch((e: Error) => { if (!cancelled) setError(e.message); });
    return () => { cancelled = true; };
  }, [token, machineId, sessionId, t]);

  async function transfer() {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/session-owners', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ machineId, sessionId, owner }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(describeServerMessage(data, t('sessions.transferFailed')));
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }

  const candidates = (state?.availableUsers || []).filter(u => u !== state?.owner);
  const buttonStyle = { minHeight: T.controlSize, padding: '4px 12px', fontSize: T.fontBody, background: T.bgHover, color: T.textPrimary, border: `1px solid ${T.border}`, borderRadius: T.radiusSm, cursor: 'pointer' };

  return (
    <div ref={ref} role="dialog" aria-modal="true" aria-labelledby="session-transfer-title" className="hare-fade"
      {...useOverlayClose(close)}
      style={{ ...OVERLAY, zIndex: DIALOG_LAYER, background: T.scrim, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 16 }}>
      <div className="hare-pop" style={{ width: '100%', maxWidth: 420, padding: 20, background: T.bgCard, color: T.textPrimary, border: `1px solid ${T.border}`, borderRadius: T.radiusLg, fontFamily: T.fontSans }}>
        <h2 id="session-transfer-title" style={{ fontSize: T.fontTitle, margin: 0 }}>{t('sessions.transferTitle')}</h2>
        <p style={{ overflowWrap: 'anywhere' }}>{getRunningSessionTitle(session)}<br /><small style={{ color: T.textMuted }}>{sessionAddress(session)}</small></p>
        {state && <p>{t('sessions.transferCurrentOwner', { owner: state.owner || t('sessions.unowned') })}</p>}
        <p style={{ color: T.textMuted, fontSize: '0.82rem' }}>{t('sessions.transferHint')}</p>
        {error && <p role="alert" style={{ color: T.danger }}>{error}</p>}
        {!state && !error && <p role="status">{t('sessions.sharingLoading')}</p>}
        <form onSubmit={e => { e.preventDefault(); if (owner) transfer(); }}>
          {state && <>
            <label htmlFor="session-transfer-user" style={{ display: 'block', marginBottom: 8 }}>{t('sessions.transferTo')}</label>
            <select id="session-transfer-user" value={owner} disabled={busy} onChange={e => setOwner(e.target.value)} style={{ ...makeInputBase(T), width: '100%', marginBottom: 12 }}>
              <option value="">{t('sessions.sharingPickUser')}</option>
              {candidates.map(u => <option key={u} value={u}>{u}</option>)}
            </select>
          </>}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" disabled={busy} onClick={onClose} style={{ ...buttonStyle, minHeight: T.dialogButton }}>{t('common.cancel')}</button>
            {state && <button type="submit" disabled={busy || !owner} style={{ ...buttonStyle, minHeight: T.dialogButton }}>{t('sessions.transferSubmit')}</button>}
          </div>
        </form>
      </div>
    </div>
  );
}

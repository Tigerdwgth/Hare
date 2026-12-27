import { readSessionToken } from './session-ticket';
import { useDialogFocus, useOverlayClose } from './useDialogFocus';
import { DIALOG_LAYER } from './layers';
import { useState } from 'react';
import { useTheme, makeInputBase } from './theme';
import { useT } from './i18n/react';
import { describeServerMessage } from './i18n/server-errors';

export default function ChangePasswordModal({ onClose, onSuccess }) {
  const dialogRef = useDialogFocus(onClose);
  const T = useTheme();
  const t = useT();
  const inputBase = makeInputBase(T);
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');

    if (newPassword.length < 6) {
      setError(t('auth.newPasswordTooShort'));
      return;
    }
    if (newPassword !== confirmPassword) {
      setError(t('auth.newPasswordsDiffer'));
      return;
    }

    setLoading(true);
    try {
      const token = readSessionToken();
      const res = await fetch('/api/change-password', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${token}`
        },
        body: JSON.stringify({ oldPassword, newPassword })
      });

      if (res.ok) {
        const { token: renewedToken } = await res.json();
        onSuccess(renewedToken);
      } else {
        setError(describeServerMessage(await res.json().catch(() => null), t('auth.changePasswordFailed')));
      }
    } catch {
      setError(t('common.networkError'));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={t('auth.changePasswordTitle')} className="hare-fade" style={{
      position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
      background: T.scrim, display: 'flex',
      alignItems: 'center', justifyContent: 'center', zIndex: DIALOG_LAYER
    }} {...useOverlayClose(onClose)}>
      <div className="hare-pop" style={{
        maxHeight: '100%', overflowY: 'auto', background: T.material, backdropFilter: 'blur(16px)', border: `1px solid ${T.border}`,
        borderRadius: T.radiusLg, padding: '1.5rem',
        width: '100%', maxWidth: '400px',
        boxShadow: T.shadow
      }}>
        <h3 style={{ margin: '0 0 1rem 0', color: T.textPrimary, fontSize: T.fontTitle }}>
          {t('auth.changePasswordTitle')}
        </h3>

        {error && (
          <div role="alert" className="form-error">{error}</div>
        )}

        <form onSubmit={handleSubmit}>
          <div style={{ marginBottom: '0.75rem' }}>
            <label htmlFor="old-password" style={{ display: 'block', color: T.textSecondary, fontSize: '0.8rem', marginBottom: '0.35rem' }}>
              {t('auth.oldPassword')}
            </label>
            <input
              type="password"
              id="old-password" name="old-password"
              autoComplete="current-password"
              value={oldPassword}
              onChange={e => setOldPassword(e.target.value)}
              style={inputBase}
            />
          </div>

          <div style={{ marginBottom: '0.75rem' }}>
            <label htmlFor="new-password" style={{ display: 'block', color: T.textSecondary, fontSize: '0.8rem', marginBottom: '0.35rem' }}>
              {t('auth.newPassword')}
            </label>
            <input
              type="password"
              id="new-password" name="new-password"
              autoComplete="new-password"
              value={newPassword}
              onChange={e => setNewPassword(e.target.value)}
              style={inputBase}
            />
          </div>

          <div style={{ marginBottom: '1rem' }}>
            <label htmlFor="confirm-password" style={{ display: 'block', color: T.textSecondary, fontSize: '0.8rem', marginBottom: '0.35rem' }}>
              {t('auth.confirmNewPassword')}
            </label>
            <input
              type="password"
              id="confirm-password" name="confirm-password"
              autoComplete="new-password"
              value={confirmPassword}
              onChange={e => setConfirmPassword(e.target.value)}
              style={inputBase}
            />
          </div>

          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <button
              type="button"
              onClick={onClose}
              style={{
                flex: 1, minHeight: T.dialogButton, padding: '4px 8px',
                background: T.bgHover, color: T.textPrimary,
                border: `1px solid ${T.border}`, borderRadius: T.radiusSm,
                cursor: 'pointer', fontSize: T.fontBody
              }}
            >
              {t('common.cancel')}
            </button>
            <button
              type="submit"
              disabled={loading}
              style={{
                flex: 1, minHeight: T.dialogButton, padding: '4px 8px',
                background: loading ? T.bgHover : T.accentFill,
                color: loading ? T.textMuted : T.onAccent, border: 'none', borderRadius: T.radiusSm,
                cursor: loading ? 'not-allowed' : 'pointer',
                fontSize: T.fontBody, fontWeight: 600,
                opacity: loading ? 0.7 : 1
              }}
            >
              {loading ? t('auth.changingPassword') : t('auth.confirmChange')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

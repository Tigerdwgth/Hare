import { useDialogFocus, useOverlayClose } from './useDialogFocus';
import { DIALOG_LAYER } from './layers';
import { useState } from 'react';
import { useTheme, makeInputBase } from './theme';
import { useT } from './i18n/react';
import { describeServerMessage } from './i18n/server-errors';
import { Icon } from './icons';

export default function AddUser({ token, onClose }) {
  const dialogRef = useDialogFocus(onClose);
  const T = useTheme();
  const t = useT();
  const inputBase = makeInputBase(T);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError]       = useState('');
  const [success, setSuccess]   = useState('');
  const [loading, setLoading]   = useState(false);
  const [focused, setFocused]   = useState('');

  async function handleSubmit(e) {
    e.preventDefault();
    setError(''); setSuccess('');
    setLoading(true);
    try {
      const res = await fetch('/api/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ username, password }),
      });
      const data = await res.json();
      if (res.ok) {
        setSuccess(t('auth.userCreated', { username: data.username }));
        setUsername(''); setPassword('');
      } else {
        setError(describeServerMessage(data, t('auth.createFailed')));
      }
    } catch {
      setError(t('auth.connectFailed'));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={t('auth.addUserTitle')}
      {...useOverlayClose(onClose)}
      style={{
        position: 'fixed', inset: 0,
        background: T.scrim,
        backdropFilter: 'blur(4px)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        zIndex: DIALOG_LAYER, fontFamily: T.fontSans,
        animation: 'fadeIn 0.15s ease',
      }}
    >
      <style>{`
        @keyframes fadeIn { from{opacity:0} to{opacity:1} }
        @keyframes slideUp { from{opacity:0;transform:translateY(12px)} to{opacity:1;transform:translateY(0)} }
        .modal-input:focus { border-color: ${T.borderAccent} !important; box-shadow: 0 0 0 3px ${T.accentDim}; }
        .modal-submit:hover:not(:disabled) { background: ${T.accentFillHover} !important; }
        .modal-cancel:hover { background: ${T.bgHover} !important; color: ${T.textPrimary} !important; }
      `}</style>

      <div style={{
        background: T.material, backdropFilter: 'blur(16px)', maxHeight: '100%', overflowY: 'auto',
        border: `1px solid ${T.border}`,
        borderRadius: T.radiusLg,
        padding: '1.75rem',
        width: '100%', maxWidth: '340px',
        boxShadow: T.shadow,
        animation: 'slideUp 0.2s ease',
      }}>
        {/* 标题 */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1.25rem' }}>
          <div>
            <div style={{ color: T.textPrimary, fontWeight: 600, fontSize: '0.95rem' }}>{t('auth.addUserTitle')}</div>
            <div style={{ color: T.textMuted, fontSize: '0.75rem', marginTop: '2px' }}>{t('auth.addUserSubtitle')}</div>
          </div>
          <button
            onClick={onClose}
            aria-label={t('common.close')}
            title={t('common.close')}
            style={{
              background: T.bgHover, border: `1px solid ${T.border}`,
              color: T.textMuted, borderRadius: '6px',
              cursor: 'pointer', width: '28px', height: '28px',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            }}
          ><Icon name="close" size={15} /></button>
        </div>

        {/* 消息 */}
        {error && (
          <div role="alert" className="form-error">{error}</div>
        )}
        {success && (
          <div role="status" style={{
            background: T.successDim, border: '1px solid rgba(16,185,129,0.25)',
            borderRadius: T.radiusSm, padding: '0.5rem 0.75rem',
            color: T.success, fontSize: '0.82rem', marginBottom: '1rem',
          }}>{success}</div>
        )}

        <form onSubmit={handleSubmit}>
          <div style={{ marginBottom: '0.75rem' }}>
            <label htmlFor="add-username" style={{ display: 'block', color: T.textSecondary, fontSize: '0.75rem', marginBottom: '0.3rem', fontWeight: 500 }}>{t('auth.username')}</label>
            <input
              id="add-username" className="modal-input"
              placeholder={t('auth.usernamePlaceholder')}
              value={username}
              onChange={e => setUsername(e.target.value)}
              style={{ ...inputBase, border: `1px solid ${focused === 'u' ? T.borderAccent : T.border}` }}
              onFocus={() => setFocused('u')}
              onBlur={() => setFocused('')}
            />
          </div>
          <div style={{ marginBottom: '1.25rem' }}>
            <label htmlFor="add-password" style={{ display: 'block', color: T.textSecondary, fontSize: '0.75rem', marginBottom: '0.3rem', fontWeight: 500 }}>{t('auth.password')}</label>
            <input
              id="add-password" className="modal-input"
              type="password"
              placeholder={t('auth.addUserPasswordPlaceholder')}
              value={password}
              onChange={e => setPassword(e.target.value)}
              style={{ ...inputBase, border: `1px solid ${focused === 'p' ? T.borderAccent : T.border}` }}
              onFocus={() => setFocused('p')}
              onBlur={() => setFocused('')}
            />
          </div>
          <div style={{ display: 'flex', gap: '0.5rem' }}>
            <button
              className="modal-submit"
              type="submit"
              disabled={loading}
              style={{
                flex: 1, padding: '0.55rem',
                background: loading ? T.bgHover : T.accentFill,
                color: loading ? T.textMuted : T.onAccent, border: 'none',
                borderRadius: T.radiusSm, cursor: loading ? 'not-allowed' : 'pointer',
                fontSize: '0.85rem', fontWeight: 600, fontFamily: T.fontSans,
                opacity: loading ? 0.7 : 1, transition: 'background 0.15s',
              }}
            >
              {loading ? t('auth.creatingUser') : t('auth.createUser')}
            </button>
            <button
              className="modal-cancel"
              type="button"
              onClick={onClose}
              style={{
                flex: 1, padding: '0.55rem',
                background: 'none', color: T.textMuted,
                border: `1px solid ${T.border}`,
                borderRadius: T.radiusSm, cursor: 'pointer',
                fontSize: '0.85rem', fontFamily: T.fontSans,
                transition: 'background-color 0.15s, border-color 0.15s, color 0.15s, opacity 0.15s, box-shadow 0.15s',
              }}
            >{t('common.cancel')}</button>
          </div>
        </form>
      </div>
    </div>
  );
}

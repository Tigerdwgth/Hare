import { useState } from 'react';
import AuthFrame from './AuthFrame';
import { useT } from './i18n/react';
import { describeServerMessage } from './i18n/server-errors';

export default function Register({ onLogin, onBack }) {
  const t = useT();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    if (password !== confirm) { setError(t('auth.passwordsDiffer')); return; }
    if (password.length < 6) { setError(t('auth.passwordTooShort')); return; }
    setLoading(true);
    try {
      const res = await fetch('/api/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password })
      });
      const data = await res.json();
      if (res.ok) {
        onLogin(data.token);
      } else {
        setError(describeServerMessage(data, t('auth.registerFailed')));
      }
    } catch {
      setError(t('common.networkError'));
    } finally {
      setLoading(false);
    }
  }

  return (
    <AuthFrame title={t('auth.registerTitle')} error={error}>
      <form className="auth-fields" onSubmit={handleSubmit}>
        <label>{t('auth.username')}
          <input name="username" autoComplete="username" placeholder={t('auth.registerUsernamePlaceholder')}
            value={username} onChange={e => setUsername(e.target.value)} autoFocus />
        </label>
        <label>{t('auth.password')}
          <input name="new-password" type="password" autoComplete="new-password" placeholder={t('auth.registerPasswordPlaceholder')}
            value={password} onChange={e => setPassword(e.target.value)} />
        </label>
        <label>{t('auth.confirmPasswordPlaceholder')}
          <input name="confirm-password" type="password" autoComplete="new-password" placeholder={t('auth.confirmPasswordPlaceholder')}
            value={confirm} onChange={e => setConfirm(e.target.value)} />
        </label>
        <button className="auth-submit" type="submit" disabled={loading}>{t(loading ? 'auth.registering' : 'auth.register')}</button>
      </form>
      <p className="auth-footer">{t('auth.haveAccount')}<button className="auth-link" onClick={onBack}>{t('auth.signIn')}</button></p>
    </AuthFrame>
  );
}

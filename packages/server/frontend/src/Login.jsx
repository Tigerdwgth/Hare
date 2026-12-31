import { useState } from 'react';
import AuthFrame from './AuthFrame';
import { useLocaleState, useT } from './i18n/react';
import { describeServerMessage } from './i18n/server-errors';
import { currentSubscription } from './notify-client';
import { FirstRunLanguage, LanguageSwitch } from './LanguagePicker';
import { Icon } from './icons';
import { nativeApp } from './native/app';
export default function Login({ onLogin, onRegister, isDark, onToggleTheme, initialError = '' }) {
  const t = useT();
  // 谁都没选过界面语言（第一次打开）：卡片里先问语言，点一下再出登录表单（docs/i18n.md 第 4 节）
  const firstRun = useLocaleState().source === 'guess';
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError]       = useState(initialError);
  const [loading, setLoading]   = useState(false);

  async function handleSubmit(e) {
    e.preventDefault();
    setError('');
    setLoading(true);
    try {
      const subscription = await currentSubscription();
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password, ...(subscription && { subscription: subscription.toJSON() }) }),
      });
      if (res.ok) {
        const { token } = await res.json();
        onLogin(token);
      } else {
        setError(describeServerMessage(await res.json().catch(() => null), t('auth.badCredentials')));
      }
    } catch {
      setError(t('common.networkError'));
    } finally {
      setLoading(false);
    }
  }

  return (
    <AuthFrame title={t('auth.brand')} dark={isDark} error={error} tools={<>
      {!firstRun && <LanguageSwitch />}
      {onToggleTheme && <button type="button" onClick={onToggleTheme} title={t(isDark ? 'auth.switchToLight' : 'auth.switchToDark')}>
        <Icon name={isDark ? 'sun' : 'moon'} size={16} />
      </button>}
    </>}>
      {firstRun ? <FirstRunLanguage /> : <>
        <form className="auth-fields" onSubmit={handleSubmit} autoComplete="on">
          <label>{t('auth.username')}
            <input name="username" autoComplete="username" placeholder={t('auth.usernamePlaceholder')}
              value={username} onChange={e => setUsername(e.target.value)} autoFocus />
          </label>
          <label>{t('auth.password')}
            <input type="password" name="password" autoComplete="current-password" placeholder={t('auth.passwordPlaceholder')}
              value={password} onChange={e => setPassword(e.target.value)} />
          </label>
          <button className="auth-submit" type="submit" disabled={loading}>{t(loading ? 'auth.signingIn' : 'auth.signIn')}</button>
        </form>
        {/* iOS 版不能建账号，见 docs/mobile-apps.md 第 7 节 */}
        <p className="auth-footer">{nativeApp?.platform === 'ios' ? t('auth.askAdmin')
          : <>{t('auth.noAccount')}<button className="auth-link" onClick={onRegister}>{t('auth.register')}</button></>}</p>
      </>}
    </AuthFrame>
  );
}

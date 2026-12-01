import { useState } from 'react';
import { useTheme, makeInputBase } from './theme';
import { FULL_VIEWPORT_HEIGHT } from './mobile-layout-config';
import { useLocaleState, useT } from './i18n/react';
import { describeServerMessage } from './i18n/server-errors';
import { currentSubscription } from './notify-client';
import { FirstRunLanguage, LanguageSwitch } from './LanguagePicker';
import { Icon } from './icons';
import { rgba } from './accent/color';
import brandMark from './assets/brand/mark.svg';
import brandMarkDark from './assets/brand/mark-dark.svg';

// 顶部一团强调色的光晕 + 细网格。光晕用强调色的填充色（src/accent），跟着用户选的强调色变
const GRID_BG = (T, isDark) => isDark
  ? `radial-gradient(ellipse 80% 60% at 50% -10%, ${rgba(T.accentFill, 0.18)} 0%, transparent 70%),
     linear-gradient(rgba(255,255,255,0.025) 1px, transparent 1px),
     linear-gradient(90deg, rgba(255,255,255,0.025) 1px, transparent 1px)`
  : `radial-gradient(ellipse 80% 60% at 50% -10%, ${rgba(T.accentFill, 0.1)} 0%, transparent 70%),
     linear-gradient(rgba(0,0,0,0.04) 1px, transparent 1px),
     linear-gradient(90deg, rgba(0,0,0,0.04) 1px, transparent 1px)`;

export default function Login({ onLogin, onRegister, isDark, onToggleTheme, initialError = '' }) {
  const T = useTheme();
  const t = useT();
  // 谁都没选过界面语言（第一次打开）：卡片里先问语言，点一下再出登录表单（docs/i18n.md 第 4 节）
  const firstRun = useLocaleState().source === 'guess';
  const inputBase = makeInputBase(T);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError]       = useState(initialError);
  const [loading, setLoading]   = useState(false);
  const [focused, setFocused]   = useState('');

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
    <div style={{
      display: 'flex', justifyContent: 'center', alignItems: 'center',
      height: FULL_VIEWPORT_HEIGHT, background: T.bgBase,
      backgroundImage: GRID_BG(T, isDark !== false),
      backgroundSize: '100% 100%, 32px 32px, 32px 32px',
      fontFamily: T.fontSans,
    }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@300;400;500;600;700&family=JetBrains+Mono:wght@400;500&display=swap');
        .login-input:focus { border-color: ${T.borderAccent} !important; box-shadow: 0 0 0 3px ${T.accentDim}; }
        .login-btn:hover:not(:disabled) { background: ${T.accentFillHover} !important; transform: translateY(-1px); box-shadow: 0 4px 20px ${rgba(T.accentFill, 0.35)}; }
        .login-btn { transition: all 0.15s ease; }
        .login-card { animation: fadeUp 0.4s ease both; }
        @keyframes fadeUp { from { opacity:0; transform:translateY(16px); } to { opacity:1; transform:translateY(0); } }
      `}</style>

      <div className="login-card" style={{
        background: T.bgCard,
        border: `1px solid ${T.border}`,
        borderRadius: T.radiusLg,
        padding: '2.25rem 2rem',
        width: '100%',
        maxWidth: '360px',
        boxShadow: '0 24px 64px rgba(0,0,0,0.5), 0 0 0 1px rgba(255,255,255,0.04) inset',
        position: 'relative',
      }}>
        {/* 右上角：界面语言（第一次打开时下面整张卡片就是选语言，这里不重复）与主题切换 */}
        <div style={{ position: 'absolute', top: '1rem', right: '1rem', display: 'flex', gap: '6px' }}>
          {!firstRun && <LanguageSwitch />}
          {onToggleTheme && (
            <button
              onClick={onToggleTheme}
              title={isDark !== false ? t('auth.switchToLight') : t('auth.switchToDark')}
              style={{
                background: 'none', border: `1px solid ${T.border}`,
                color: T.textMuted, borderRadius: T.radiusSm,
                cursor: 'pointer', padding: '5px 7px', display: 'flex', alignItems: 'center',
              }}
            ><Icon name={isDark !== false ? 'sun' : 'moon'} size={15} /></button>
          )}
        </div>
        {/* Logo */}
        <div style={{ textAlign: 'center', marginBottom: '1.75rem' }}>
          {/* 品牌标志（docs/brand/README.md）：深色界面用杏橙版，浅色用陶橙版 */}
          <img
            src={isDark !== false ? brandMarkDark : brandMark} alt="Hare" draggable={false}
            style={{ display: 'inline-block', width: '56px', height: '56px', marginBottom: '0.5rem' }}
          />
          <div style={{ color: T.textPrimary, fontWeight: 600, fontSize: '1.05rem', letterSpacing: '-0.01em' }}>
            {t('auth.brand')}
          </div>
          <div style={{ color: T.textMuted, fontSize: '0.78rem', marginTop: '2px' }}>Dashboard</div>
        </div>

        {error && (
          <div style={{
            background: T.dangerDim, border: `1px solid rgba(239,68,68,0.25)`,
            borderRadius: T.radiusSm, padding: '0.5rem 0.75rem',
            color: '#fca5a5', fontSize: '0.82rem', marginBottom: '1rem',
          }}>{error}</div>
        )}

        {firstRun ? <FirstRunLanguage /> : (<>
        <form onSubmit={handleSubmit} autoComplete="on">
          <div style={{ marginBottom: '0.75rem' }}>
            <label style={{ display: 'block', color: T.textSecondary, fontSize: '0.78rem', marginBottom: '0.35rem', fontWeight: 500 }}>{t('auth.username')}</label>
            <input
              className="login-input"
              type="text"
              name="username"
              autoComplete="username"
              placeholder={t('auth.usernamePlaceholder')}
              value={username}
              onChange={e => setUsername(e.target.value)}
              autoFocus
              style={{ ...inputBase, border: `1px solid ${focused === 'u' ? T.borderAccent : T.border}` }}
              onFocus={() => setFocused('u')}
              onBlur={() => setFocused('')}
            />
          </div>
          <div style={{ marginBottom: '1.25rem' }}>
            <label style={{ display: 'block', color: T.textSecondary, fontSize: '0.78rem', marginBottom: '0.35rem', fontWeight: 500 }}>{t('auth.password')}</label>
            <input
              className="login-input"
              type="password"
              name="password"
              autoComplete="current-password"
              placeholder={t('auth.passwordPlaceholder')}
              value={password}
              onChange={e => setPassword(e.target.value)}
              style={{ ...inputBase, border: `1px solid ${focused === 'p' ? T.borderAccent : T.border}` }}
              onFocus={() => setFocused('p')}
              onBlur={() => setFocused('')}
            />
          </div>
          <button
            className="login-btn"
            type="submit"
            disabled={loading}
            style={{
              width: '100%', padding: '0.6rem', minHeight: '44px',
              background: loading ? T.bgHover : T.accentFill,
              color: loading ? T.textMuted : T.onAccent, border: 'none',
              borderRadius: T.radiusSm, cursor: loading ? 'not-allowed' : 'pointer',
              fontSize: '0.875rem', fontWeight: 600, fontFamily: T.fontSans,
              opacity: loading ? 0.7 : 1,
            }}
          >
            {loading ? t('auth.signingIn') : t('auth.signIn')}
          </button>
        </form>

        <p style={{ textAlign: 'center', marginTop: '1.25rem', fontSize: '0.8rem', color: T.textMuted }}>
          {t('auth.noAccount')}
          <span onClick={onRegister} style={{ color: T.accent, cursor: 'pointer', marginLeft: '4px', fontWeight: 500 }}>{t('auth.register')}</span>
        </p>
        </>)}
      </div>
    </div>
  );
}

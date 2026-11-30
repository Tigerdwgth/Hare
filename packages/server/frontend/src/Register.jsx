import { useState } from 'react';
import { FULL_VIEWPORT_HEIGHT } from './mobile-layout-config';
import { useT } from './i18n/react';
import { describeServerMessage } from './i18n/server-errors';
import { useTheme } from './theme';

export default function Register({ onLogin, onBack }) {
  const t = useT();
  // 这一页一直是固定的 GitHub 深色底（不随深浅主题），强调色用深底上的那一份（term* 令牌）
  const T = useTheme();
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
    <div style={{ display:'flex', justifyContent:'center', alignItems:'center', height: FULL_VIEWPORT_HEIGHT, background:'#0d1117' }}>
      <form onSubmit={handleSubmit} style={{ background:'#161b22', padding:'2rem', borderRadius:'8px', minWidth:'320px', border:'1px solid #30363d' }}>
        <h2 style={{ color:'#e6edf3', marginBottom:'1.5rem', textAlign:'center', fontSize:'1.2rem' }}>{t('auth.registerTitle')}</h2>
        {error && <p style={{ color:'#f85149', fontSize:'0.85rem', margin:'0 0 1rem' }}>{error}</p>}
        <input
          placeholder={t('auth.registerUsernamePlaceholder')}
          value={username}
          onChange={e => setUsername(e.target.value)}
          autoFocus
          style={inputStyle}
        />
        <input
          type="password"
          placeholder={t('auth.registerPasswordPlaceholder')}
          value={password}
          onChange={e => setPassword(e.target.value)}
          style={inputStyle}
        />
        <input
          type="password"
          placeholder={t('auth.confirmPasswordPlaceholder')}
          value={confirm}
          onChange={e => setConfirm(e.target.value)}
          style={inputStyle}
        />
        <button type="submit" disabled={loading} style={btnStyle(T, loading)}>
          {loading ? t('auth.registering') : t('auth.register')}
        </button>
        <p style={{ textAlign:'center', marginTop:'1rem', fontSize:'0.82rem', color:'#8b949e' }}>
          {t('auth.haveAccount')}
          <span onClick={onBack} style={{ color: T.termAccent, cursor:'pointer', marginLeft:'4px' }}>{t('auth.signIn')}</span>
        </p>
      </form>
    </div>
  );
}

const inputStyle = {
  display:'block', width:'100%', marginBottom:'0.75rem', padding:'0.5rem 0.75rem',
  borderRadius:'6px', border:'1px solid #30363d', background:'#0d1117',
  color:'#e6edf3', boxSizing:'border-box', outline:'none'
};

const btnStyle = (T, loading) => ({
  width:'100%', padding:'0.5rem', background: loading ? '#21262d' : T.termAccentFill,
  color: loading ? '#8b949e' : T.termOnAccent, border: `1px solid ${loading ? '#30363d' : T.termAccentFill}`, borderRadius:'6px',
  cursor: loading ? 'not-allowed' : 'pointer', fontSize:'0.9rem'
});

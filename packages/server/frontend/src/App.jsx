import { useEffect, useState } from 'react';
import Login from './Login';
import Register from './Register';
import Dashboard from './Dashboard';
import { ThemeContext, getTheme } from './theme';
import { AccentStyle, useAccentState } from './accent/react';
import { useSignedInSession } from './signed-in-session';
import { disablePush } from './notify-client';

export default function App() {
  const session = useSignedInSession();
  const { token } = session;
  const [page, setPage]   = useState('login');
  const [logoutError, setLogoutError] = useState('');
  const [isDark, setIsDark] = useState(
    localStorage.getItem('theme') !== 'light'
  );

  function toggleTheme() {
    const next = !isDark;
    setIsDark(next);
    localStorage.setItem('theme', next ? 'dark' : 'light');
  }

  function handleLogin(t) {
    setLogoutError('');
    setPage('login');
    session.login(t);
  }

  async function signOut() {
    try {
      await disablePush(token);
    } catch (error) {
      setLogoutError(error.message);
    } finally {
      handleLogout();
    }
  }

  function handleLogout() {
    session.logout();
    setPage('login');
  }

  // 强调色是主题的一个输入（docs/appearance.md）：本机记的那份在第一次渲染前就读好了，登录页也是这个颜色
  const theme = getTheme(isDark, useAccentState().value);
  // html 的底色跟主题走：平板上软键盘弹出、页面被推动的那一瞬间，露出来的是它，不能是默认的白
  useEffect(() => { document.documentElement.style.backgroundColor = theme.bgBase; }, [theme.bgBase]);

  return (
    <ThemeContext.Provider value={theme}>
      <AccentStyle />
      {session.error && <div role="alert">{session.error}</div>}
      {token
        ? <Dashboard key={session.loginId} token={token} onLogout={signOut} onAuthFailed={session.refresh} onTokenRenewed={session.renew} isDark={isDark} onToggleTheme={toggleTheme} />
        : page === 'register'
          ? <Register onLogin={handleLogin} onBack={() => setPage('login')} />
          : <Login initialError={logoutError} onLogin={handleLogin} onRegister={() => setPage('register')} isDark={isDark} onToggleTheme={toggleTheme} />
      }
    </ThemeContext.Provider>
  );
}

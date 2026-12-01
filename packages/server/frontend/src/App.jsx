import { useState } from 'react';
import Login from './Login';
import Register from './Register';
import Dashboard from './Dashboard';
import { ThemeContext, getTheme } from './theme';
import { AccentStyle, useAccentState } from './accent/react';
import { useSignedInSession } from './signed-in-session';

export default function App() {
  const session = useSignedInSession();
  const { token } = session;
  const [page, setPage]   = useState('login');
  const [isDark, setIsDark] = useState(
    localStorage.getItem('theme') !== 'light'
  );

  function toggleTheme() {
    const next = !isDark;
    setIsDark(next);
    localStorage.setItem('theme', next ? 'dark' : 'light');
  }

  function handleLogout() {
    session.logout();
    setPage('login');
  }

  // 强调色是主题的一个输入（docs/appearance.md）：本机记的那份在第一次渲染前就读好了，登录页也是这个颜色
  const theme = getTheme(isDark, useAccentState().value);

  return (
    <ThemeContext.Provider value={theme}>
      <AccentStyle />
      {session.error && <div role="alert">{session.error}</div>}
      {token
        ? <Dashboard key={session.loginId} token={token} onLogout={handleLogout} onAuthFailed={session.refresh} onTokenRenewed={session.renew} isDark={isDark} onToggleTheme={toggleTheme} />
        : page === 'register'
          ? <Register onLogin={ticket => { setPage('login'); session.login(ticket); }} onBack={() => setPage('login')} />
          : <Login onLogin={session.login} onRegister={() => setPage('register')} isDark={isDark} onToggleTheme={toggleTheme} />
      }
    </ThemeContext.Provider>
  );
}

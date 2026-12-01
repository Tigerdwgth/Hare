import { useState } from 'react';
import Login from '../Login';
import fontStylesheet from '../assets/fonts/fonts.css?url';
import Register from '../Register';
import { ThemeContext, getTheme } from '../theme';
import { AccentStyle, useAccentState } from '../accent/react';
import { useSignedInSession } from '../signed-in-session';
import MobileShell from './MobileShell';

// 手机版的根组件。登录态与主题**沿用桌面版的同一份 localStorage 键**
// （'token' / 'theme'）：同一个浏览器里在桌面版登录过，打开 /m 就不必再登一次，
// 反之亦然；退出登录也是两边同时生效。
//
// 登录页与注册页直接复用桌面版组件 —— 它们本来就是 maxWidth:360 的居中卡片，
// 在手机上是正常形态，没有另写一份的理由。

export default function MobileApp() {
  const session = useSignedInSession();
  const { token } = session;
  const [page, setPage] = useState('login');
  const [isDark, setIsDark] = useState(() => localStorage.getItem('theme') !== 'light');

  function toggleTheme() {
    const next = !isDark;
    setIsDark(next);
    localStorage.setItem('theme', next ? 'dark' : 'light');
  }

  const accent = useAccentState().value;

  return (
    <ThemeContext.Provider value={getTheme(isDark, accent)}>
      <AccentStyle />
      {session.error && <div role="alert">{session.error}</div>}
      {token
        ? <MobileShell key={session.loginId} token={token} onAuthFailed={session.refresh} isDark={isDark} onToggleTheme={toggleTheme} />
        : page === 'register'
          ? <Register onLogin={ticket => { setPage('login'); session.login(ticket); }} onBack={() => setPage('login')} />
          : <>
              <link rel="stylesheet" href={fontStylesheet} />
              <Login onLogin={session.login} onRegister={() => setPage('register')} isDark={isDark} onToggleTheme={toggleTheme} />
            </>
      }
    </ThemeContext.Provider>
  );
}

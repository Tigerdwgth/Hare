import { useEffect, useState } from 'react';
import Login from '../Login';
import fontStylesheet from '../assets/fonts/fonts.css?url';
import Register from '../Register';
import { DARK, ThemeContext, getTheme } from '../theme';
import { AccentStyle, useAccentState } from '../accent/react';
import { useSignedInSession } from '../signed-in-session';
import MobileShell from './MobileShell';
import { nativeApp } from '../native/app';
import { STATUS_BAR_LAYER } from '../layers';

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

  const theme = getTheme(isDark, useAccentState().value);
  // 软键盘推动页面时露出来的是 html 的底色（同 App.jsx）
  useEffect(() => {
    document.documentElement.style.backgroundColor = theme.bgBase;
    nativeApp?.appearance(isDark, theme.bgBase);
  }, [isDark, theme.bgBase]);

  return (
    <ThemeContext.Provider value={theme}>
      <AccentStyle />
      {/* 安卓和浏览器标签页的状态栏颜色（React 把它放进 head） */}
      <meta name="theme-color" content={theme.bgBase} />
      {/* iOS 主屏幕版的状态栏固定是白字（black-translucent，只在启动时读一次）：浅色主题下给它垫一条深底，
          盖在每一页上面。没有顶部安全区的地方高度是 0。app 里状态栏的字色跟着页面走，不用垫 */}
      {!isDark && !nativeApp && <div data-status-bar aria-hidden="true" style={{
        position: 'fixed', top: 0, left: 0, right: 0, height: 'var(--safe-top)', zIndex: STATUS_BAR_LAYER, background: DARK.bgBase, pointerEvents: 'none',
      }} />}
      {session.error && <div role="alert">{session.error}</div>}
      {token
        ? <MobileShell key={session.loginId} token={token} onLogout={session.signOut} onAuthFailed={session.refresh} isDark={isDark} onToggleTheme={toggleTheme} />
        : page === 'register'
          ? <Register onLogin={ticket => { setPage('login'); session.login(ticket); }} onBack={() => setPage('login')} />
          : <>
              <link rel="stylesheet" href={fontStylesheet} />
              <Login initialError={session.signOutError} onLogin={session.login} onRegister={() => setPage('register')} isDark={isDark} onToggleTheme={toggleTheme} />
            </>
      }
    </ThemeContext.Provider>
  );
}

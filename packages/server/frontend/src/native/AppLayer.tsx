// 手机版主界面里只有 app 才需要的那一层（MobileShell 挂一次）。
import { useEffect } from 'react';
import { nativeApp } from './app';
import type { SessionRef } from './host';

/** 屏幕上是哪个会话的终端：app 不为正在看的会话弹通知。页面切到后台、被别的页面盖住、退出登录都算没在看。 */
function useVisibleSession(terminal: SessionRef | null) {
  const { machineId, sessionId } = terminal ?? {};
  useEffect(() => {
    const report = () => nativeApp!.tell('session.visible',
      machineId && sessionId && document.visibilityState !== 'hidden' ? { machineId, sessionId } : null);
    report();   // 没在看也报：重新加载之后，app 那边还是上一页的会话
    document.addEventListener('visibilitychange', report);
    return () => document.removeEventListener('visibilitychange', report);
  }, [machineId, sessionId]);
  useEffect(() => () => nativeApp!.tell('session.visible', null), []);
}

export function AppLayer({ terminal }: { terminal: SessionRef | null }) {
  useVisibleSession(terminal);
  return null;
}

// 手机版主界面里只有 app 才需要的那一层（MobileShell 挂一次）。
import { useEffect } from 'react';
import { LazyPanel } from '../LazyPanel';
import { lazyPanel } from '../lazy-chunk';
import type { OpenSession, ShareSession } from '../mobile/MobileShareSheet';
import type { DraftStore } from '../composer-drafts';
import { DIALOG_LAYER } from '../layers';
import { nativeApp } from './app';
import type { SessionRef } from './host';
import { finishShare, useOfferedShare } from './share';

const MobileShareSheet = lazyPanel(() => import('../mobile/MobileShareSheet'));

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

/** @param sessions 还没收到会话列表时是 null（分享常常把 app 冷启动起来） */
export function AppLayer({ terminal, sessions, drafts, onOpen }: {
  terminal: SessionRef | null; sessions: ShareSession[] | null; drafts: DraftStore; onOpen: OpenSession;
}) {
  useVisibleSession(terminal);
  const share = useOfferedShare();
  return share && <LazyPanel overlayZIndex={DIALOG_LAYER} onClose={() => finishShare(share.id)}><MobileShareSheet key={share.id} share={share} sessions={sessions} drafts={drafts} onOpen={onOpen} /></LazyPanel>;
}

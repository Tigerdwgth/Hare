import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { clearStoredDrafts } from './composer-drafts';
import { t } from './i18n';
import { clearSignedInState } from './machine-prefs';
import { disablePush } from './notify-client';
import { useSessionRefresh } from './session-refresh';
import { migrateSessionTicket, readLoginId, readSessionToken, signIn, ticketStore } from './session-ticket';

/** 退出登录最多等推送退订这么久：断网、Service Worker 没反应时也要能退出 */
export const SIGN_OUT_PUSH_TIMEOUT_MS = 4000;

export function useSignedInSession() {
  const [error, setError] = useState<string | null>(() => {
    try {
      migrateSessionTicket();
      return null;
    } catch (reason) {
      return t('common.signInSaveFailed', { error: (reason as Error).message });
    }
  });
  const { subscribe } = ticketStore();
  const token = useSyncExternalStore(subscribe, readSessionToken);
  const loginId = useSyncExternalStore(subscribe, readLoginId);
  // 没写完的话不留给下一个人，在别的标签页退出的也算
  useEffect(() => { if (!token) clearStoredDrafts(); }, [token]);
  const currentToken = useCallback(() => readLoginId() === loginId ? readSessionToken() : null, [loginId]);
  // In the app the write is confirmed later, and the reason already says what to do
  const notStored = (reason: Error) => setError(reason.message);
  function renew(ticket: string) {
    if (loginId === null || !currentToken()) return;
    try {
      ticketStore().renew(loginId, ticket)?.catch(notStored);
    } catch (reason) {
      setError(t('common.signInSaveFailed', { error: (reason as Error).message }));
      return;
    }
    setError(null);
  }
  function logout() {
    if (!currentToken()) return;
    clearSignedInState();
    setError(null);
    ticketStore().signOut(loginId)?.catch(notStored);
  }
  const [signOutError, setSignOutError] = useState('');
  function login(ticket: string) {
    setSignOutError('');
    setError(null);
    signIn(ticket)?.catch(notStored);
  }
  /** 用户点的「退出登录」：先关掉这台设备的推送（否则上一个账号的通知还会送来）再退出；没关成也退出，原因留给登录页显示。 */
  async function signOut() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(t('notify.signOutPushTimeout'))), SIGN_OUT_PUSH_TIMEOUT_MS);
    });
    try {
      await Promise.race([disablePush(token), timeout]);
    } catch (reason) {
      setSignOutError((reason as Error).message);
    } finally {
      clearTimeout(timer);
      logout();
    }
  }
  const refresh = useSessionRefresh(Boolean(token), currentToken, renew, logout);
  return { token, loginId, error, signOutError, login, renew, signOut, refresh };
}

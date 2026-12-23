import { useCallback, useState, useSyncExternalStore } from 'react';
import { t } from './i18n';
import { clearSignedInState } from './machine-prefs';
import { disablePush } from './notify-client';
import { useSessionRefresh } from './session-refresh';
import { LOGIN_ID, SESSION_CHANGED, migrateSessionTicket, readLoginId, readSessionToken, signIn, ticketKey } from './session-ticket';

/** 退出登录最多等推送退订这么久：断网、Service Worker 没反应时也要能退出 */
export const SIGN_OUT_PUSH_TIMEOUT_MS = 4000;

function subscribe(change: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea === localStorage && (event.key === null || event.key === LOGIN_ID || event.key.startsWith('hare:session-ticket:'))) change();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(SESSION_CHANGED, change);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(SESSION_CHANGED, change);
  };
}

export function useSignedInSession() {
  const [error, setError] = useState<string | null>(() => {
    try {
      migrateSessionTicket();
      return null;
    } catch (reason) {
      return t('common.signInSaveFailed', { error: (reason as Error).message });
    }
  });
  const token = useSyncExternalStore(subscribe, readSessionToken);
  const loginId = useSyncExternalStore(subscribe, readLoginId);
  const currentToken = useCallback(() => readLoginId() === loginId ? readSessionToken() : null, [loginId]);
  function renew(ticket: string) {
    if (loginId === null || !currentToken()) return;
    const key = ticketKey(loginId);
    try {
      localStorage.setItem(key, ticket);
    } catch (reason) {
      setError(t('common.signInSaveFailed', { error: (reason as Error).message }));
      return;
    }
    setError(null);
    if (readLoginId() !== loginId) localStorage.removeItem(key);
    window.dispatchEvent(new Event(SESSION_CHANGED));
  }
  function logout() {
    if (!currentToken()) return;
    clearSignedInState();
    localStorage.removeItem(loginId === null ? 'token' : ticketKey(loginId));
    setError(null);
    localStorage.setItem(LOGIN_ID, '');
    window.dispatchEvent(new Event(SESSION_CHANGED));
  }
  const [signOutError, setSignOutError] = useState('');
  function login(ticket: string) {
    setSignOutError('');
    signIn(ticket);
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

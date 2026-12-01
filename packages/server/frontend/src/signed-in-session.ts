import { useCallback, useState, useSyncExternalStore } from 'react';
import { t } from './i18n';
import { clearSignedInState } from './machine-prefs';
import { useSessionRefresh } from './session-refresh';
import { LOGIN_ID, SESSION_CHANGED, migrateSessionTicket, readLoginId, readSessionToken, signIn, ticketKey } from './session-ticket';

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
  const refresh = useSessionRefresh(Boolean(token), currentToken, renew, logout);
  return { token, loginId, error, login: signIn, renew, logout, refresh };
}

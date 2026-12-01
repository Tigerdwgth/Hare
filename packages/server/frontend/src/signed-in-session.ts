import { useCallback, useSyncExternalStore } from 'react';
import { clearSignedInState } from './machine-prefs';
import { useSessionRefresh } from './session-refresh';

const LOGIN_ID = 'signInId';
const CHANGED = 'hare-sign-in-changed';
const readToken = () => localStorage.getItem('token');
const readLoginId = () => localStorage.getItem(LOGIN_ID);

function subscribe(change: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea === localStorage && (event.key === 'token' || event.key === LOGIN_ID || event.key === null)) change();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(CHANGED, change);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(CHANGED, change);
  };
}

export function useSignedInSession() {
  const token = useSyncExternalStore(subscribe, readToken);
  const loginId = useSyncExternalStore(subscribe, readLoginId);
  const currentToken = useCallback(() => readLoginId() === loginId ? readToken() : null, [loginId]);
  function login(ticket: string) {
    // This id spans renewals. A new login must mount a new workspace, including on other tabs.
    localStorage.setItem(LOGIN_ID, Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'));
    localStorage.setItem('token', ticket);
    window.dispatchEvent(new Event(CHANGED));
  }
  function renew(ticket: string) {
    if (!currentToken()) return;
    localStorage.setItem('token', ticket);
    window.dispatchEvent(new Event(CHANGED));
  }
  function logout() {
    if (!currentToken()) return;
    clearSignedInState();
    localStorage.removeItem('token');
    localStorage.removeItem(LOGIN_ID);
    window.dispatchEvent(new Event(CHANGED));
  }
  const refresh = useSessionRefresh(Boolean(token), currentToken, renew, logout);
  return { token, loginId, login, renew, logout, refresh };
}

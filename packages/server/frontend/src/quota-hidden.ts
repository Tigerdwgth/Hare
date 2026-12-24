import { useSyncExternalStore } from 'react';

// 这个浏览器不显示哪些额度：整条额度条，或者单个账号（docs/usage.md）。设置「外观」和额度条的面板改的是同一份。

const HIDDEN_KEY = 'accountQuotaHidden';

export interface Hidden { bar: boolean; accounts: string[] }

const listeners = new Set<() => void>();
let read: { saved: string | null; hidden: Hidden } | undefined;

function storedHidden(): Hidden {
  const saved = localStorage.getItem(HIDDEN_KEY);
  if (read?.saved !== saved) read = { saved, hidden: saved ? JSON.parse(saved) : { bar: false, accounts: [] } };
  return read!.hidden;
}

export function saveHidden(next: Partial<Hidden>) {
  localStorage.setItem(HIDDEN_KEY, JSON.stringify({ ...storedHidden(), ...next }));
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

export function useQuotaHidden(): Hidden {
  return useSyncExternalStore(subscribe, storedHidden);
}

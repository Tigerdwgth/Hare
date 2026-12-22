import { useEffect, useState } from 'react';
import { t } from './i18n';

interface Tab {
  machineId: string;
  sessionId: string;
  command?: string[];
  cwd?: string;
}

function restore(key: string): { tabs: Tab[], error: string | null } {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return { tabs: [], error: null };
    const records = JSON.parse(raw);
    if (!Array.isArray(records) || !records.every(tab => typeof tab?.machineId === 'string' && typeof tab.sessionId === 'string')) {
      throw new Error(t('common.invalidTabs'));
    }
    // A folder destination is only meaningful for a launch still awaiting confirmation.
    return { tabs: records.map(({ folderId, ...tab }) => tab), error: null };
  } catch (e) {
    return { tabs: [], error: t('common.tabReadFailed', { error: (e as Error).message }) };
  }
}

/** 这台浏览器上次是否开着终端（模块加载时就要知道，好提前拉终端分块）。 */
export function hasSavedTabs(key: string) {
  return restore(key).tabs.length > 0;
}

export function useOpenTerminals(key: string) {
  const [initial] = useState(() => restore(key));
  const [tabs, setTabs] = useState(initial.tabs);
  const [error, setError] = useState(initial.error);
  useEffect(() => {
    if (tabs === initial.tabs) return;
    try {
      localStorage.setItem(key, JSON.stringify(tabs));
      setError(null);
    } catch (e) {
      setError(t('common.tabSaveFailed', { error: (e as Error).message }));
    }
  }, [key, tabs, initial]);
  return { tabs, setTabs, error };
}

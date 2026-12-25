import { sessionKey } from './session-key';

interface Tab { machineId: string; sessionId: string }

/** The order in which the open sessions were looked at: closing one goes back to the one before it. Kept for this visit to the page. */
export function createLastViewed() {
  let keys: string[] = [];
  return {
    see(key: string) { keys = [...keys.filter(other => other !== key), key]; },
    /** The names of sessions change; the session stays the same. */
    rename(machineId: string, from: string, to: string) {
      const old = sessionKey(machineId, from);
      keys = keys.map(key => key === old ? sessionKey(machineId, to) : key);
    },
    /** The one looked at last; the first of them if none has been. */
    latest<T extends Tab>(tabs: T[]): T | undefined {
      const at = (tab: T) => keys.indexOf(sessionKey(tab.machineId, tab.sessionId));
      return tabs.reduce<T | undefined>((best, tab) => best && at(best) >= at(tab) ? best : tab, undefined);
    },
  };
}

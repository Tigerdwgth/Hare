import { useState } from 'react';
import { loadFileMachine, saveFileMachine, resolveDefaultMachine } from './machine-prefs';

/** Storage 是浏览器边界；失败留在界面上，当前选择仍由 React 状态保存。 */
export default function useMachinePreference(machines: { machineId: string }[]) {
  const [preference, setPreference] = useState(() => {
    try {
      return { saved: loadFileMachine(), failed: false };
    } catch {
      return { saved: null, failed: true };
    }
  });
  function choose(machineId: string) {
    try {
      saveFileMachine(machineId);
      setPreference({ saved: machineId, failed: false });
    } catch {
      setPreference({ saved: machineId, failed: true });
    }
  }
  return { machineId: resolveDefaultMachine(machines, preference.saved), choose, storageFailed: preference.failed };
}

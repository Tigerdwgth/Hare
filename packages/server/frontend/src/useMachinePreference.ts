import { useState } from 'react';
import { loadPreferredMachine, savePreferredMachine, loadFileMachine, saveFileMachine, resolveDefaultMachine } from './machine-prefs';

/** Storage 是浏览器边界；失败留在界面上，当前选择仍由 React 状态保存。 */
export default function useMachinePreference(machines: { machineId: string }[], scope: 'launch' | 'files') {
  const [preference, setPreference] = useState(() => {
    try {
      return { saved: scope === 'launch' ? loadPreferredMachine() : loadFileMachine(), failed: false };
    } catch {
      return { saved: null, failed: true };
    }
  });
  function choose(machineId: string) {
    try {
      if (scope === 'launch') savePreferredMachine(machineId);
      else saveFileMachine(machineId);
      setPreference({ saved: machineId, failed: false });
    } catch {
      setPreference({ saved: machineId, failed: true });
    }
  }
  return { machineId: resolveDefaultMachine(machines, preference.saved), choose, storageFailed: preference.failed };
}

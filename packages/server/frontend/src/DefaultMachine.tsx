import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { patchProfile } from './account-preference';
import type { Profile } from './profile';
import { shortMachineId } from './machine-name';
import { useT } from './i18n/react';
import { useTheme } from './theme';
import ErrorText from './ErrorText';

type Machine = { machineId: string };
type Account = { token: string; onlineMachines: Machine[] | null; value: string | null; save: (value: string | null) => Promise<void> };
const DefaultMachineContext = createContext<Account | null>(null);

export function DefaultMachineProvider({ token, profile, onSaved, onlineMachines, children }: {
  token: string; onlineMachines: Machine[] | null; profile: Profile | null; onSaved: (profile: Profile) => void; children: ReactNode;
}) {
  const value = profile?.defaultMachine ?? null;
  async function save(defaultMachine: string | null) {
    onSaved(await patchProfile<Profile>(token, { defaultMachine }));
  }
  return <DefaultMachineContext.Provider value={{ token, onlineMachines, value, save }}>{children}</DefaultMachineContext.Provider>;
}

export function useLaunchMachine(machines: Machine[]) {
  const account = useContext(DefaultMachineContext);
  const value = account ? account.value : null;
  const [chosen, choose] = useState<string | null>(null);
  const preferred = chosen === null ? value : chosen;
  const machine = machines.find(m => m.machineId === preferred) || machines[0];
  return { machineId: machine ? machine.machineId : '', choose, defaultMachine: value };
}

/** Stable partition: the default comes first; every other machine keeps its order. */
export function defaultFirst<M extends Machine>(machines: M[], value: string | null): M[] {
  return [...machines.filter(m => m.machineId === value), ...machines.filter(m => m.machineId !== value)];
}

export function SetDefaultMachine({ machineId }: { machineId: string }) {
  const account = useContext(DefaultMachineContext);
  const t = useT();
  const T = useTheme();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!account) return null;
  async function save() {
    setBusy(true); setError(null);
    try { await account!.save(machineId); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <>
    {machineId && machineId !== account.value && <button type="button" disabled={busy} onClick={save}
      style={{ background: 'transparent', color: T.accent, border: 'none', padding: '6px', fontSize: T.fontCaption, cursor: 'pointer' }}>{t('settings.setDefaultMachine')}</button>}
    {error && <ErrorText compact>{t('settings.machineSaveFailed', { error })}</ErrorText>}
  </>;
}

export function DefaultMachineSetting() {
  const account = useContext(DefaultMachineContext);
  const t = useT();
  const T = useTheme();
  const [machines, setMachines] = useState<Array<Machine & { online: boolean }>>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const token = account ? account.token : '';
  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    fetch('/api/launch-machines', { headers: { Authorization: `Bearer ${token}` }, signal: controller.signal })
      .then(async r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.json(); })
      .then(setMachines)
      .catch((e: Error) => { if (!controller.signal.aborted) setLoadError(e.message); });
    return () => controller.abort();
  }, [token]);
  if (!account) return null;
  async function pick(value: string) {
    setBusy(true); setSaveError(null);
    try { await account!.save(value || null); }
    catch (e) { setSaveError((e as Error).message); }
    finally { setBusy(false); }
  }
  const available = new Map(machines.map(m => [m.machineId, { ...m, online: account.onlineMachines === null && m.online }]));
  if (account.onlineMachines !== null) {
    for (const m of account.onlineMachines) available.set(m.machineId, { machineId: m.machineId, online: true });
  }
  const options = defaultFirst([...available.values()], account.value);
  if (account.value && !options.some(m => m.machineId === account.value)) options.unshift({ machineId: account.value, online: false });
  return <div style={{ margin: '16px 0' }}>
    <label style={{ display: 'grid', gap: '8px', fontSize: '0.8rem', color: T.textSecondary }}>
      {t('settings.defaultMachine')}
      <select value={account.value || ''} disabled={busy} onChange={e => void pick(e.target.value)}
        style={{ width: '100%', padding: '8px', fontSize: '16px', background: T.bgInput, color: T.textPrimary, border: `1px solid ${T.border}`, borderRadius: T.radiusSm }}>
        <option value="">{t('settings.noDefaultMachine')}</option>
        {options.map(m => <option key={m.machineId} value={m.machineId}>
          {shortMachineId(m.machineId)} · {t(m.online ? 'settings.machineOnline' : 'settings.machineOffline')}{m.machineId === account.value ? ` · ${t('settings.machineDefault')}` : ''}
        </option>)}
      </select>
    </label>
    {loadError && <ErrorText>{t('settings.machineLoadFailed', { error: loadError })}</ErrorText>}
    {saveError && <ErrorText>{t('settings.machineSaveFailed', { error: saveError })}</ErrorText>}
  </div>;
}

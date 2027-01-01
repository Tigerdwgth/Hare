import { useRef, useState } from 'react';
import { makeInputBase, useTheme } from './theme';
import { useT } from './i18n/react';
import { DEFAULT_LAUNCH_COMMAND, launchChoices, sameCommand } from './launch-config';
import { useLaunchMachine, defaultFirst, SetDefaultMachine } from './DefaultMachine';
import { shortMachineId } from './machine-name';
import { loadLastDir } from './machine-prefs';
import { ignoreKey } from './useDialogFocus';

function SessionFields({ machine, onCreate, onCancel, cwdSuggestions, T, initialCwd, initialCommand = DEFAULT_LAUNCH_COMMAND, error, setError }: {
  machine: Machine;
  onCreate: (machineId: string, cwd: string, command: string[]) => void | Promise<void>;
  onCancel: () => void;
  cwdSuggestions: string[];
  T: ReturnType<typeof useTheme>;
  initialCwd?: string;
  initialCommand?: string[];
  error: string;
  setError: (message: string) => void;
}) {
  const t = useT();
  const [cwd, setCwd] = useState(
    () => initialCwd ?? (loadLastDir(machine.machineId) || machine.defaultWorkDir || '')
  );
  const [command, setCommand] = useState(initialCommand);
  const choices = launchChoices(machine);

  const [pending, setPending] = useState(false);
  const directoryInput = useRef<HTMLInputElement>(null);
  const canCreate = !!cwd.trim() && !pending;
  async function submit() {
    const field = directoryInput.current!;
    setPending(true);
    setError('');
    try {
      await onCreate(machine.machineId, cwd.trim(), command);
      // The user can cancel or switch machines while the launch awaits confirmation. A list that is only hidden (Activity) has lost
      // its refs, but the field is still in the page.
      if (field.isConnected) onCancel();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      directoryInput.current?.focus();
    } finally { setPending(false); }
  }
  const inputStyle = {
    ...makeInputBase(T), minHeight: '44px', fontSize: '16px', fontFamily: T.fontMono,
    borderColor: error ? T.danger : T.borderHover,
  };

  return (
    <form style={{ padding: '12px 0 0' }} onSubmit={e => { e.preventDefault(); if (canCreate) submit(); }}>
      {!choices.some(c => sameCommand(c.cmd, command)) && <div>{command.join(' ')}</div>}
      <div style={{ fontSize: T.fontCaption, color: T.textMuted, marginBottom: '6px' }}>{t('mobile.launchCommand')}</div>
      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '10px' }}>
        {choices.map(({ label, cmd }) => {
          const chosen = sameCommand(command, cmd);
          return <button
            key={label}
            type="button"
            aria-pressed={chosen}
            title={cmd.join(' ')}
            onClick={() => setCommand(cmd)}
            style={{
              minHeight: T.controlSize, padding: '6px 12px', borderRadius: T.radiusSm,
              background: chosen ? T.accentDim : 'transparent',
              border: `1px solid ${chosen ? T.borderAccent : T.border}`,
              color: chosen ? T.accent : T.textSecondary,
              fontSize: '0.8rem', fontFamily: T.fontMono,
            }}
          >{label}</button>;
        })}
      </div>

      <div style={{ fontSize: T.fontCaption, color: T.textMuted, marginBottom: '6px' }}>{t('mobile.workDirLabel')}</div>
      <input
        ref={directoryInput}
        name="cwd"
        aria-label={t('mobile.workDirLabel')}
        aria-invalid={!!error}
        value={cwd}
        onChange={e => { setCwd(e.target.value); setError(''); }}
        onKeyDown={e => { if (e.key === 'Enter' && ignoreKey(e.nativeEvent)) e.preventDefault(); }}
        placeholder="/home/you/project"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        style={inputStyle}
      />
      {cwdSuggestions.length > 0 && (
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px' }}>
          {cwdSuggestions.map(dir => (
            <button
              key={dir}
              type="button"
              onClick={() => { setCwd(dir); setError(''); }}
              title={dir}
              style={{
                minHeight: T.controlSize, maxWidth: '100%', padding: '4px 10px',
                borderRadius: T.radiusPill, border: `1px solid ${T.border}`,
                background: 'transparent', color: T.textSecondary,
                fontSize: T.fontCaption, fontFamily: T.fontMono,
                overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
              }}
            >{dir}</button>
          ))}
        </div>
      )}

      <div style={{ display: 'flex', gap: '8px', marginTop: '12px' }}>
        <button
          type="button"
          onClick={onCancel}
          style={{
            flex: 1, minHeight: '44px', borderRadius: T.radiusSm,
            border: `1px solid ${T.border}`, background: 'transparent',
            color: T.textSecondary, fontSize: T.fontBody, fontFamily: T.fontSans,
          }}
        >{t('common.cancel')}</button>
        <button
          type="submit"
          disabled={!canCreate}
          style={{
            flex: 2, minHeight: '44px', borderRadius: T.radiusSm, border: 'none',
            background: canCreate ? T.accentFill : T.bgHover,
            color: canCreate ? T.onAccent : T.textMuted,
            fontSize: T.fontBody, fontWeight: 600, fontFamily: T.fontSans,
          }}
        >{t(pending ? 'dashboard.launchPending' : 'mobile.launchHere')}</button>
      </div>
    </form>
  );
}


type Machine = { machineId: string; defaultWorkDir?: string; launchOptions?: { label: string; command: string[] }[] };
type Session = { machineId: string; cwd: string };

export default function NewSessionPanel({ machines, sessions = [], initialDirectory, initialCommand, onCreate, onCancel, T }: {
  machines: Machine[];
  sessions?: Session[];
  initialDirectory?: (machine: Machine) => string | undefined;
  initialCommand?: string[] | ((machine: Machine) => string[] | undefined);
  onCreate: (machineId: string, cwd: string, command: string[]) => void | Promise<void>;
  onCancel: () => void;
  T: ReturnType<typeof useTheme>;
}) {
  const t = useT();
  // A disappearing machine unmounts its fields while its launch is still reporting the failure.
  const [error, setError] = useState('');
  const { machineId, choose, defaultMachine } = useLaunchMachine(machines);
  const offline = defaultMachine !== null && !machines.some(m => m.machineId === defaultMachine);
  const options = defaultFirst(offline ? [{ machineId: defaultMachine }, ...machines] : machines, defaultMachine);
  const machine = machines.find(m => m.machineId === machineId);
  const cwdSuggestions = [...new Set(sessions.filter(s => s.machineId === machineId).map(s => s.cwd).filter(Boolean))].slice(0, 6);
  return <div>
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: T.space1 }}>
    <select aria-label={t('dashboard.pickMachine')} value={machineId} onChange={e => { setError(''); choose(e.target.value); }}
      style={{ ...makeInputBase(T), width: 0, flex: '1 1 12em', minHeight: T.controlSize, fontSize: '16px' }}>
      {!machineId && <option value="" disabled>{t('mobile.noOnlineMachines')}</option>}
      {options.map(m => <option key={m.machineId} value={m.machineId} disabled={offline && m.machineId === defaultMachine}>{shortMachineId(m.machineId)}{m.machineId === defaultMachine ? ` · ${t('settings.machineDefault')}` : ''}</option>)}
    </select>
    <SetDefaultMachine machineId={machineId} />
    </div>
    {offline && <p style={{ margin: '0 12px 8px', fontSize: T.fontCaption, color: T.textMuted }}>{t('settings.defaultMachineOffline', { name: shortMachineId(defaultMachine) })}</p>}
    {machine ? <SessionFields key={machineId} machine={machine} cwdSuggestions={cwdSuggestions}
      initialCwd={initialDirectory ? initialDirectory(machine) : undefined} initialCommand={typeof initialCommand === 'function' ? initialCommand(machine) : initialCommand}
      T={T} onCreate={onCreate} onCancel={onCancel} error={error} setError={setError} />
      : <><p>{t('mobile.noOnlineMachines')}</p><button onClick={onCancel}>{t('common.cancel')}</button></>}
    {error && <p role="alert" style={{ color: T.danger }}>{error}</p>}
  </div>;
}

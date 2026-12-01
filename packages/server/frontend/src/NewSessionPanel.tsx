import { useRef, useState } from 'react';
import { useTheme } from './theme';
import { useT } from './i18n/react';
import { CLI_CMDS, DEFAULT_LAUNCH_COMMAND } from './launch-config';
import { useLaunchMachine, defaultFirst, SetDefaultMachine } from './DefaultMachine';
import { shortMachineId } from './machine-name';
import { loadLastDir } from './machine-prefs';

function SessionFields({ machine, onCreate, onCancel, cwdSuggestions, T, initialCwd, initialCommand = DEFAULT_LAUNCH_COMMAND }: {
  machine: { machineId: string; defaultWorkDir?: string };
  onCreate: (machineId: string, cwd: string, command: string[]) => void | Promise<void>;
  onCancel: () => void;
  cwdSuggestions: string[];
  T: ReturnType<typeof useTheme>;
  initialCwd?: string;
  initialCommand?: string[];
}) {
  const t = useT();
  const [cwd, setCwd] = useState(
    () => initialCwd ?? (loadLastDir(machine.machineId) || machine.defaultWorkDir || '')
  );
  const [command, setCommand] = useState(initialCommand);

  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const directoryInput = useRef<HTMLInputElement>(null);
  const canCreate = !!cwd.trim() && !pending;
  async function submit() {
    setPending(true);
    setError('');
    try {
      await onCreate(machine.machineId, cwd.trim(), command);
      // The user can cancel or switch machines while the launch awaits confirmation.
      if (directoryInput.current) onCancel();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
      directoryInput.current?.focus();
    } finally { setPending(false); }
  }
  const inputStyle = {
    width: '100%', padding: '10px 12px', minHeight: '44px',
    borderRadius: T.radiusSm, border: `1px solid ${T.border}`,
    background: T.bgInput, color: T.textPrimary,
    // 16px 以下 iOS Safari 一聚焦就整页放大
    fontSize: '16px', fontFamily: T.fontMono, outline: 'none',
  };

  return (
    <div style={{ padding: '12px', borderBottom: `1px solid ${T.border}`, background: T.bgCard }}>
      {!CLI_CMDS.some(c => c.cmd[0] === command[0]) && <div>{command.join(' ')}</div>}
      <div style={{ fontSize: '0.72rem', color: T.textMuted, marginBottom: '6px' }}>{t('mobile.launchCommand')}</div>
      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '10px' }}>
        {CLI_CMDS.map(({ label, cmd }) => (
          <button
            key={label}
            type="button"
            onClick={() => setCommand(cmd)}
            style={{
              minHeight: '38px', padding: '6px 14px', borderRadius: T.radiusPill,
              background: command[0] === label ? T.accentDim : 'transparent',
              border: `1px solid ${command[0] === label ? T.borderAccent : T.border}`,
              color: command[0] === label ? T.accent : T.textSecondary,
              fontSize: '0.8rem', fontFamily: T.fontMono,
            }}
          >{label}</button>
        ))}
      </div>

      <div style={{ fontSize: '0.72rem', color: T.textMuted, marginBottom: '6px' }}>{t('mobile.workDirLabel')}</div>
      <input
        ref={directoryInput}
        aria-label={t('mobile.workDirLabel')}
        aria-invalid={!!error}
        value={cwd}
        onChange={e => { setCwd(e.target.value); setError(''); }}
        placeholder="/home/you/project"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        style={inputStyle}
      />
      {error && <p role="alert" style={{ color: T.danger }}>{error}</p>}
      {cwdSuggestions.length > 0 && (
        <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginTop: '8px' }}>
          {cwdSuggestions.map(dir => (
            <button
              key={dir}
              type="button"
              onClick={() => setCwd(dir)}
              title={dir}
              style={{
                minHeight: '32px', maxWidth: '100%', padding: '4px 10px',
                borderRadius: T.radiusPill, border: `1px solid ${T.border}`,
                background: 'transparent', color: T.textSecondary,
                fontSize: '0.72rem', fontFamily: T.fontMono,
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
            color: T.textSecondary, fontSize: '0.85rem', fontFamily: T.fontSans,
          }}
        >{t('common.cancel')}</button>
        <button
          type="button"
          disabled={!canCreate}
          onClick={submit}
          style={{
            flex: 2, minHeight: '44px', borderRadius: T.radiusSm, border: 'none',
            background: canCreate ? T.accentFill : T.bgHover,
            color: canCreate ? T.onAccent : T.textMuted,
            fontSize: '0.85rem', fontWeight: 600, fontFamily: T.fontSans,
          }}
        >{t('mobile.launchHere')}</button>
      </div>
    </div>
  );
}


type Machine = { machineId: string; defaultWorkDir?: string };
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
  const { machineId, choose, defaultMachine } = useLaunchMachine(machines);
  const offline = defaultMachine !== null && !machines.some(m => m.machineId === defaultMachine);
  const options = defaultFirst(offline ? [{ machineId: defaultMachine }, ...machines] : machines, defaultMachine);
  const machine = machines.find(m => m.machineId === machineId);
  const cwdSuggestions = [...new Set(sessions.filter(s => s.machineId === machineId).map(s => s.cwd).filter(Boolean))].slice(0, 6);
  return <div>
    <select aria-label={t('dashboard.pickMachine')} value={machineId} onChange={e => choose(e.target.value)}
      style={{ maxWidth: '100%', fontSize: '16px', margin: '8px 12px', padding: '6px 8px', background: T.bgInput, color: T.textPrimary, border: `1px solid ${T.border}`, borderRadius: T.radiusSm }}>
      {!machineId && <option value="" disabled>{t('mobile.noOnlineMachines')}</option>}
      {options.map(m => <option key={m.machineId} value={m.machineId} disabled={offline && m.machineId === defaultMachine}>{shortMachineId(m.machineId)}{m.machineId === defaultMachine ? ` · ${t('settings.machineDefault')}` : ''}</option>)}
    </select>
    <SetDefaultMachine machineId={machineId} />
    {offline && <p style={{ margin: '0 12px 8px', fontSize: '0.75rem', color: T.textMuted }}>{t('settings.defaultMachineOffline', { name: shortMachineId(defaultMachine) })}</p>}
    {machine ? <SessionFields key={machineId} machine={machine} cwdSuggestions={cwdSuggestions}
      initialCwd={initialDirectory ? initialDirectory(machine) : undefined} initialCommand={typeof initialCommand === 'function' ? initialCommand(machine) : initialCommand}
      T={T} onCreate={onCreate} onCancel={onCancel} />
      : <><p>{t('mobile.noOnlineMachines')}</p><button onClick={onCancel}>{t('common.cancel')}</button></>}
  </div>;
}

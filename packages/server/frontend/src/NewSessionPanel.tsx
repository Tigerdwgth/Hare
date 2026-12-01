import { useState } from 'react';
import { useTheme } from './theme';
import { useT } from './i18n/react';
import { CLI_CMDS, DEFAULT_LAUNCH_COMMAND } from './launch-config';
import { loadLastDir } from './machine-prefs';

export default function NewSessionPanel({ machine, onCreate, onCancel, cwdSuggestions, T, initialCwd }: {
  machine: { machineId: string; defaultWorkDir?: string } | null;
  onCreate: (machineId: string, cwd: string, command: string[]) => void;
  onCancel: () => void;
  cwdSuggestions: string[];
  T: ReturnType<typeof useTheme>;
  initialCwd?: string;
}) {
  const t = useT();
  const [cwd, setCwd] = useState(
    () => initialCwd ?? (loadLastDir(machine?.machineId) || machine?.defaultWorkDir || '')
  );
  const [cmdLabel, setCmdLabel] = useState(CLI_CMDS[0]?.label || DEFAULT_LAUNCH_COMMAND[0]);

  const canCreate = !!machine && !!cwd.trim();
  const inputStyle = {
    width: '100%', padding: '10px 12px', minHeight: '44px',
    borderRadius: T.radiusSm, border: `1px solid ${T.border}`,
    background: T.bgInput, color: T.textPrimary,
    // 16px 以下 iOS Safari 一聚焦就整页放大
    fontSize: '16px', fontFamily: T.fontMono, outline: 'none',
  };

  return (
    <div style={{ padding: '12px', borderBottom: `1px solid ${T.border}`, background: T.bgCard }}>
      <div style={{ fontSize: '0.72rem', color: T.textMuted, marginBottom: '6px' }}>{t('mobile.launchCommand')}</div>
      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap', marginBottom: '10px' }}>
        {CLI_CMDS.map(({ label }) => (
          <button
            key={label}
            type="button"
            onClick={() => setCmdLabel(label)}
            style={{
              minHeight: '38px', padding: '6px 14px', borderRadius: T.radiusPill,
              background: cmdLabel === label ? T.accentDim : 'transparent',
              border: `1px solid ${cmdLabel === label ? T.borderAccent : T.border}`,
              color: cmdLabel === label ? T.accent : T.textSecondary,
              fontSize: '0.8rem', fontFamily: T.fontMono,
            }}
          >{label}</button>
        ))}
      </div>

      <div style={{ fontSize: '0.72rem', color: T.textMuted, marginBottom: '6px' }}>{t('mobile.workDirLabel')}</div>
      <input
        value={cwd}
        onChange={e => setCwd(e.target.value)}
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
          onClick={() => onCreate(machine!.machineId, cwd.trim(), CLI_CMDS.find(c => c.label === cmdLabel)?.cmd || DEFAULT_LAUNCH_COMMAND)}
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


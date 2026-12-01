import { useTheme } from './theme';
import { shortMachineId, machineTitle } from './machine-name';
import { useT } from './i18n/react';

// 侧栏顶部的开发机下拉。只有一台机器时不显示（没得选）。
// 每台机器的负载（CPU / 内存 / GPU 与「跑 / 闲 / 等」）在「设置」面板里，见 SettingsModal.tsx。
export default function MachineSelector({ machines, currentMachine, onSelect }) {
  const T = useTheme();
  const t = useT();
  if (!(machines?.length > 1)) return null;

  return (
    <div style={{ marginBottom: '1rem', padding: '0 0.75rem' }}>
      <label style={{
        display: 'block',
        color: T.textSecondary,
        fontSize: '0.8rem',
        marginBottom: '0.5rem'
      }}>
        {t('dashboard.machineScope')}
      </label>
      <select
        aria-label={t('dashboard.pickMachine')}
        value={currentMachine || ''}
        onChange={(e) => onSelect(e.target.value)}
        style={{
          width: '100%',
          padding: '0.5rem',
          background: T.bgBase,
          border: `1px solid ${T.border}`,
          borderRadius: T.radiusSm,
          color: T.textPrimary,
          fontSize: '0.875rem',
          cursor: 'pointer'
        }}
      >
        <option value="">{t('dashboard.allMachines')}</option>
        {machines.map(m => (
          // 显示短名（完整名常带 DNS 域或一串随机后缀，下拉里会被截断）；
          // 完整名放 title，和侧栏的机器胶囊同一份规则（machine-name.js）
          <option key={m.machineId} value={m.machineId} title={machineTitle(m.machineId)}>
            {t('dashboard.machineOption', { name: shortMachineId(m.machineId), count: m.sessionCount })}
          </option>
        ))}
      </select>
    </div>
  );
}

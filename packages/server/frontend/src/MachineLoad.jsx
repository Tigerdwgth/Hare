import { useTheme } from './theme';
import { shortMachineId, machineTitle } from './machine-name';
import { loadView, loadCounts, pct } from './machine-load';
import { useMachineLoad } from './machine-load-store';
import { useT } from './i18n/react';

// 机器负载的小条（docs/machine-load-and-migration.md 6.1 / 6.2）。桌面「设置」面板（SettingsModal）每台机器一行，
// 手机负载面板共用同一行。数据与规则在 machine-load.js；没数据（旧 daemon / 离线）显示「—」。

function levelColor(T, x) {
  if (!Number.isFinite(x)) return T.textMuted;
  if (x < 0.6) return T.success;
  if (x < 0.85) return T.warning;
  return T.danger;
}

/** 一根小条 + 百分比。 */
export function LoadBar({ label, value, title, width = 34 }) {
  const T = useTheme();
  return (
    <span title={title} data-load={label} style={{ display: 'inline-flex', alignItems: 'center', gap: '3px', whiteSpace: 'nowrap' }}>
      <span style={{ color: T.textMuted }}>{label}</span>
      <span aria-hidden="true" style={{ width: `${width}px`, height: '4px', borderRadius: '2px', background: T.bgHover, overflow: 'hidden', flexShrink: 0 }}>
        <span style={{ display: 'block', height: '100%', width: pct(value) === '—' ? '0%' : pct(value), background: levelColor(T, value) }} />
      </span>
      <span style={{ color: T.textSecondary, fontFamily: T.fontMono }}>{pct(value)}</span>
    </span>
  );
}

/** 「跑 2 · 闲 3 · 等 1」：这个人看得见的会话（relay 现算）。 */
export function LoadCounts({ load }) {
  const T = useTheme();
  const t = useT();
  const c = loadCounts(load);
  if (!c) return null;
  return (
    <span className="load-counts" title={t('machines.countsTitle')} style={{ color: T.textMuted, fontSize: T.fontCaption, flexShrink: 0, whiteSpace: 'nowrap' }}>
      <span style={{ color: c.running ? T.warning : T.textMuted }}>{t('machines.countRunning', { n: c.running })}</span>
      {' · '}{t('machines.countIdle', { n: c.idle })}{' · '}
      <span style={{ color: c.waiting ? T.warning : T.textMuted }}>{t('machines.countWaiting', { n: c.waiting })}</span>
    </span>
  );
}

/** CPU / 内存 / 各张 GPU 的小条；没数据时一个「—」。 */
export function LoadBars({ stats }) {
  const T = useTheme();
  const t = useT();
  const view = loadView(stats);
  if (!view) return <span className="load-none" title={t('machines.noLoadTitle')} style={{ color: T.textMuted }}>—</span>;
  return (
    <span style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '3px 8px' }}>
      <LoadBar label="CPU" value={view.cpu} title={t('machines.cpuTitle', { pct: pct(view.cpu) })} />
      <LoadBar label={t('machines.memLabel')} value={view.mem}
        title={view.memText ? t('machines.memTitleWithDetail', { pct: pct(view.mem), detail: view.memText }) : t('machines.memTitle', { pct: pct(view.mem) })} />
      {view.gpus.map(g => <LoadBar key={g.label} label={g.label} value={g.util} title={g.title} width={28} />)}
      {view.gpuError && <span title={t('machines.gpuErrorTitle', { error: view.gpuError })} style={{ color: T.warning }}>{t('machines.gpuError')}</span>}
    </span>
  );
}

/** 桌面「设置」面板：一台机器一行，只展示负载。 */
export function MachineLoadRow({ machineId, entry }) {
  const T = useTheme();
  return (
    <div
      className="machine-load-row"
      data-machine-id={machineId}
      title={machineTitle(machineId)}
      style={{
        display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: '3px', width: '100%',
        padding: '5px 6px', marginBottom: '3px', textAlign: 'left',
        background: 'transparent',
        border: `1px solid ${T.border}`, borderRadius: T.radiusSm,
        color: T.textSecondary, fontFamily: T.fontSans, fontSize: T.fontCaption,
      }}
    >
      <span style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
        <span style={{ flex: 1, minWidth: 0, fontSize: T.fontCaption, fontWeight: 600, color: T.textPrimary, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {shortMachineId(machineId)}
        </span>
        <LoadCounts load={entry?.load} />
      </span>
      <LoadBars stats={entry?.stats} />
    </div>
  );
}

/** 每台开发机一行 */
export function MachineLoadRows({ loads, machines }) {
  const { byMachine } = useMachineLoad(loads);
  return machines.map(({ machineId }) => <MachineLoadRow key={machineId} machineId={machineId} entry={byMachine[machineId]} />);
}

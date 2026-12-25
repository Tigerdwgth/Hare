import { useT } from './i18n/react';
import { Icon } from './icons';
import { SessionLight } from './SessionListParts';
import { sessionLightTitle } from './session-light';
import { effectiveSessionPhase } from './pixel-office/sessionPhase';
import { sessionHarness, type HarnessSession } from './session-harness';
import { canStopSession, getRunningSessionTitle, getSessionGitLabel, sessionAddress } from './session-list-utils';
import { useTheme } from './theme';

type Session = HarnessSession & Parameters<typeof effectiveSessionPhase>[0] & {
  sessionId: string; machineId: string; cwd?: string;
  /** 停止已发出、还没回话（usePendingSessionActions.ts） */
  stopping?: boolean;
};

export function TerminalStatus({ session, connected, ended = false, compact = false }: {
  session?: Session; connected: boolean; ended?: boolean; compact?: boolean;
}) {
  const T = useTheme(), t = useT();
  const phase = connected && session ? effectiveSessionPhase(session) : null;
  const label = phase ? sessionLightTitle(phase)
    : t(ended ? 'sessions.tabEnded' : connected ? 'dashboard.awaitingSession' : 'pixel.phaseOffline');
  return <span style={{
    display: 'inline-flex', alignItems: 'center', gap: 5, whiteSpace: 'nowrap', color: T.textSecondary, fontSize: T.fontCaption,
  }}>
    {phase ? <SessionLight phase={phase} /> : <span role="img" aria-label={label} title={label} style={{
      width: 12, height: 12, borderRadius: '50%', flexShrink: 0, background: T.textMuted,
    }} />}
    {!compact && <span aria-hidden="true">{label}</span>}
  </span>;
}

export function TerminalHeading({ terminal, session, connected, ended, onModel, onStop, onMigrate }: {
  terminal: Session; session?: Session; connected: boolean; ended: boolean;
  onModel: (model: string) => void; onStop: () => void; onMigrate?: () => void;
}) {
  const T = useTheme(), t = useT();
  const shown = session ?? terminal;
  const harness = session && sessionHarness(session);
  const git = getSessionGitLabel(session);
  const ellipsis = { overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' } as const;
  const button = {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', height: 28, minWidth: 30,
    padding: '0 7px', background: T.bgCard, border: `1px solid ${T.border}`, color: T.textSecondary,
    borderRadius: T.radiusSm, font: 'inherit', cursor: connected ? 'pointer' : 'default',
  };
  return <header data-terminal-heading style={{
    display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', alignItems: 'center', columnGap: 8, rowGap: 2,
    padding: '6px 10px', borderBottom: `1px solid ${T.border}`, flexShrink: 0, background: T.bgPanel,
  }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
        <strong title={sessionAddress(shown)} style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: T.fontBody }}>
          {getRunningSessionTitle(shown)}
        </strong>
        <TerminalStatus session={session} connected={connected} ended={ended} />
      </div>
    <div style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: T.fontCaption, opacity: connected ? 1 : 0.6 }}>
      {harness?.id === 'claude' && ['Opus', 'Fable'].map(label => <button key={label} type="button" className="model-pill"
        disabled={!connected} title={t('dashboard.modelSwitch', { model: label })}
        style={button} onClick={() => onModel(label)}>{label}</button>)}
      {onMigrate && <button type="button" disabled={!connected} style={button}
        title={t('migrate.dialogLabel')} aria-label={t('migrate.dialogLabel')} onClick={onMigrate}><Icon name="truck" size={15} /></button>}
      {session && canStopSession(session) && <button type="button" disabled={!connected || session.stopping} style={button}
        title={t(session.stopping ? 'sessions.stopping' : 'mobile.stopSession')} aria-label={t('mobile.stopSession')} onClick={onStop}><Icon name="stop" size={15} /></button>}
    </div>
    <div style={{ gridColumn: '1 / -1', minWidth: 0, display: 'flex', gap: 6, alignItems: 'center', color: T.textSecondary, fontSize: T.fontCaption }}>
      <span style={{ ...ellipsis, maxWidth: '30%', flexShrink: 0 }} title={terminal.machineId}>{terminal.machineId}</span>
      {harness && <><span aria-hidden="true">·</span><span>{t(harness.labelKey)}</span></>}
      {shown.cwd && <><Icon name="folder" size={12} /><span style={{ ...ellipsis, direction: 'rtl', textAlign: 'left', minWidth: 0 }} title={shown.cwd}><bdi dir="ltr">{shown.cwd}</bdi></span></>}
      {git && <span style={{ ...ellipsis, maxWidth: '30%', flexShrink: 0 }} title={git.title}>{git.ref}</span>}
    </div>
  </header>;
}

import { useT } from './i18n/react';
import { Icon } from './icons';
import { SessionLight, SessionName } from './SessionListParts';
import { OfflineText } from './ReconnectBanner';
import type { TerminalLink } from './composer-session';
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

/** 灯只在连着的时候有颜色。短暂断线时字不变，免得一两秒里变来变去 */
export function TerminalStatus({ machineId, session, link, compact = false }: {
  machineId: string; session?: Session; link: TerminalLink; compact?: boolean;
}) {
  const T = useTheme(), t = useT();
  const { connected, ended, away, longDrop, offline } = link;
  const phase = session && !longDrop ? effectiveSessionPhase(session) : null;
  const label = offline ? t('common.offline') : phase ? sessionLightTitle(phase)
    : away ? t('dashboard.machineAway', { machine: machineId }) : t(ended ? 'sessions.tabEnded' : 'dashboard.awaitingSession');
  return <span className="terminal-status" style={{
    display: 'inline-flex', alignItems: 'center', gap: 5, whiteSpace: 'nowrap', color: T.textSecondary, fontSize: T.fontCaption,
    // 长的那两句不能把标题挤没：倒数让出一点，机器名最多占七成
    minWidth: 0, maxWidth: away ? '70%' : undefined, flexShrink: !compact && offline ? 0.3 : 0,
  }}>
    {phase && connected ? <SessionLight phase={phase} /> : <span role="img" aria-label={label} title={label} style={{
      width: 12, height: 12, borderRadius: '50%', flexShrink: 0, background: T.textMuted,
    }} />}
    {!compact && <span className="terminal-status-text" aria-hidden="true" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{offline ? <OfflineText retryAt={offline.retryAt} /> : label}</span>}
  </span>;
}

/** 念给读屏的：断线、开发机不在线各说一次，不念倒数。一直挂着，里面的字变了才会念 */
export function LinkNews({ machineId, link: { offline, away } }: { machineId: string; link: TerminalLink }) {
  const t = useT();
  return <span role="status" style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)' }}>
    {offline ? t('common.offline') : away && t('dashboard.machineAway', { machine: machineId })}
  </span>;
}

export function TerminalHeading({ terminal, session, link, side, active = true, quiet = false, onModel, onStop, onMigrate, onSplit, onCloseHalf }: {
  terminal: Session; session?: Session; link: TerminalLink;
  /** 左右分屏时它在哪一半，是不是键盘所在的那一半 */
  side?: 'left' | 'right'; active?: boolean;
  /** 断线由另一半的标题行来说：这里只有状态，不再放一个「立即重连」、不再念一遍 */
  quiet?: boolean;
  onModel: (model: string) => void; onStop: () => void; onMigrate?: () => void;
  onSplit?: () => void; onCloseHalf?: () => void;
}) {
  const T = useTheme(), t = useT();
  const { connected, offline } = link;
  const shown = session ?? terminal;
  const harness = session && sessionHarness(session);
  const git = getSessionGitLabel(session);
  const ellipsis = { overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' } as const;
  const button = {
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', height: 28, minWidth: 30,
    padding: '0 7px', background: T.bgCard, border: `1px solid ${T.border}`, color: T.textSecondary,
    borderRadius: T.radiusSm, font: 'inherit', cursor: connected ? 'pointer' : 'default',
  };
  // 分着屏时终端、文档都由这里的标题命名：同样的按钮有两套，读屏时要听得出是哪一边的
  const titleId = side && `split-title-${side}`;
  return <header data-terminal-heading data-side={side} data-active={side && active} aria-current={side && active ? 'true' : undefined} role={side && 'group'} aria-labelledby={titleId} style={{
    display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', alignItems: 'center', columnGap: 8, rowGap: 2,
    padding: '6px 10px', borderBottom: `1px solid ${T.border}`, flexShrink: 0, background: T.bgPanel, containerType: 'inline-size',
  }}>
      {/* 和右边的按钮一样高：断线、会话结束时按钮会来会去，这一行变高矮，终端就跟着变 */}
      <div className="terminal-title" style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, minHeight: 28 }}>
        <strong id={titleId} title={sessionAddress(shown)} style={{ minWidth: 0, overflow: 'hidden', fontSize: T.fontBody }}>
          <SessionName name={getRunningSessionTitle(shown)} />
        </strong>
        <TerminalStatus machineId={terminal.machineId} session={session} link={link} />
        <LinkNews machineId={terminal.machineId} link={quiet ? { ...link, offline: undefined } : link} />
        {/* 靠右：前面那句话一直在变长变短，按钮不能跟着跑 */}
        {offline && !quiet && <button type="button" className="terminal-reconnect" disabled={offline.retryAt === null} onClick={offline.onRetry} style={{
          ...button, flexShrink: 0, marginLeft: 'auto', background: T.accentDim, borderColor: T.borderAccent, color: T.accent, fontSize: T.fontCaption, cursor: 'pointer', opacity: offline.retryAt === null ? 0.6 : 1,
        }}>{t('common.reconnectNow')}</button>}
      </div>
    {/* 窄了放不下两组按钮：断线时让开的是这几个，它们这时本来就按不了（Dashboard.jsx 的样式） */}
    <div className="terminal-tools" style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: T.fontCaption }}>
      <div className="terminal-actions" style={{ display: 'flex', alignItems: 'center', gap: 4, opacity: connected ? 1 : 0.6 }}>
        {harness?.id === 'claude' && ['Opus', 'Fable'].map(label => <button key={label} type="button" className="model-pill"
          disabled={!connected} title={t('dashboard.modelSwitch', { model: label })}
          style={button} onClick={() => onModel(label)}>{label}</button>)}
        {onMigrate && <button type="button" disabled={!connected} style={button}
          title={t('migrate.dialogLabel')} aria-label={t('migrate.dialogLabel')} onClick={onMigrate}><Icon name="truck" size={15} /></button>}
        {session && canStopSession(session) && <button type="button" disabled={!connected || session.stopping} style={button}
          title={t(session.stopping ? 'sessions.stopping' : 'mobile.stopSession')} aria-label={t('mobile.stopSession')} onClick={onStop}><Icon name="stop" size={15} /></button>}
      </div>
      {onSplit && <button type="button" style={{ ...button, cursor: 'pointer' }} title={t('split.startTitle')} aria-label={t('split.start')} onClick={onSplit}><Icon name="split" size={15} /></button>}
      {onCloseHalf && <button type="button" style={{ ...button, cursor: 'pointer' }} title={t('split.closeTitle')} aria-label={t('split.close')} onClick={onCloseHalf}><Icon name="close" size={14} /></button>}
    </div>
    <div style={{ gridColumn: '1 / -1', minWidth: 0, display: 'flex', gap: 6, alignItems: 'center', color: T.textSecondary, fontSize: T.fontCaption }}>
      <span style={{ ...ellipsis, maxWidth: '30%', flexShrink: 0 }} title={terminal.machineId}>{terminal.machineId}</span>
      {harness && <><span aria-hidden="true">·</span><span style={{ flexShrink: 0, whiteSpace: 'nowrap' }}>{t(harness.labelKey)}</span></>}
      {shown.cwd && <><Icon name="folder" size={12} /><span style={{ ...ellipsis, direction: 'rtl', textAlign: 'left', minWidth: 0 }} title={shown.cwd}><bdi dir="ltr">{shown.cwd}</bdi></span></>}
      {git && <span style={{ ...ellipsis, maxWidth: '30%', flexShrink: 0 }} title={git.title}>{git.ref}</span>}
    </div>
  </header>;
}

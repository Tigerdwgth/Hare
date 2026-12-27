import { useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { lazyPanel } from './lazy-chunk';
import { LazyDialog } from './LazyPanel';
import { Icon } from './icons';
import { useT } from './i18n/react';
import type { AgentPhase } from './pixel-office/types';
import { sessionLightStyle, sessionLightTitle } from './session-light';
import { useTheme } from './theme';

// 只有管理员在空列表里点「添加开发机」才用到，不进首屏
const MachinesPanel = lazyPanel(() => import('./MachinesPanel'));

export function SessionLight({ phase }: { phase: AgentPhase }) {
  const T = useTheme();
  const label = sessionLightTitle(phase);
  return <span role="img" aria-label={label} title={label} style={{
    width: 12, height: 12, flexShrink: 0, borderRadius: '50%', display: 'inline-grid', placeItems: 'center',
    color: T.bgPanel, fontSize: 11, fontWeight: 800, lineHeight: 1, ...sessionLightStyle(T, phase, 3),
  }}>{phase === 'done' && <Icon name="check" size={11} />}</span>;
}

/** Both fragments show whole while the name fits. In a narrow row only the first one is shortened. `mark` tells two sessions of one name apart. */
export function SessionName({ name, mark }: { name: string; mark?: string }) {
  const chars = Array.from(name);
  // The tail is the last third, but no more than four wide or eight narrow characters: those fit a narrow row uncut.
  // No width in percent for it: on the phone that would count from the name's own width, and cut short names
  let end = chars.length, room = 8;
  // Names that need a mark are the same up to the end: the mark takes the place of the tail
  while (!mark && end > chars.length * 2 / 3 && (room -= chars[end - 1] > '\u2e7f' ? 2 : 1) >= 0) end--;
  // pre: titles contain spaces, and one at the cut would be lost at the edge of its box
  return <span style={{ display: 'flex', maxWidth: '100%', whiteSpace: 'pre' }}>
    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{chars.slice(0, end).join('')}</span>
    <span style={{ flexShrink: 0 }}>{chars.slice(end).join('')}</span>
    {mark && <span className="sess-mark">{mark}</span>}
  </span>;
}

export function NeedsYou({ count, children }: { count: number; children: ReactNode }) {
  const T = useTheme();
  const t = useT();
  if (!count) return null;
  const title = t('sessions.needsYou', { count });
  return <section className="needs-you" aria-label={title} style={{ marginBottom: T.space2 }}>
    <h3 style={{ font: 'inherit', fontSize: '0.82rem', fontWeight: 700, color: T.textPrimary,
      borderBottom: `1px solid ${T.border}`, margin: 0, padding: '7px 9px' }}>{title}</h3>
    {children}
  </section>;
}

/** 会话不在列表里的开发机，不在线或者连上了还没报来：说一声，免得像是没了。排在最后，搜不到东西时也说 */
export function AwayMachines({ away, machines }: { away: readonly string[]; machines: { machineId: string }[] }) {
  const T = useTheme();
  const t = useT();
  return away.map(machine => <p key={machine} className="away-machine" style={{ margin: 0, padding: '8px 12px', color: T.textMuted, fontSize: T.fontCaption }}>
    {machines.some(m => m.machineId === machine) ? `${machine} · ${t('dashboard.awaitingSession')}` : t('sessions.machineAway', { machine })}
  </p>);
}

/** 还没收到第一份开发机列表（首屏握手中）：先说「连接中」，不能当成没有开发机、没有会话。 */
export function SessionsLoading() {
  const T = useTheme();
  const t = useT();
  const bar = (width: string) => <span aria-hidden="true" style={{ display: 'block', height: 10, width, borderRadius: T.radiusSm, background: T.bgHover }} />;
  return <div className="sessions-loading" style={{ padding: '14px 12px', display: 'grid', gap: 10, color: T.textMuted, fontSize: '0.8rem' }}>
    <span role="status">{t('common.connecting')}</span>
    {bar('80%')}{bar('62%')}{bar('70%')}
  </div>;
}

export function EmptySessions({ hasMachines, isAdmin, token }: { hasMachines: boolean; isAdmin: boolean; token: string }) {
  const T = useTheme();
  const t = useT();
  const [adding, setAdding] = useState(false);
  return <div className="empty-sessions" style={{ padding: '20px 12px', color: T.textSecondary, fontSize: T.fontBody }}>
    <strong style={{ color: T.textPrimary }}>{t(hasMachines ? 'sessions.noRunning' : 'mobile.noOnlineMachines')}</strong>
    <p>{t(hasMachines ? 'sessions.emptyStartHint' : isAdmin ? 'sessions.emptyAdminHint' : 'sessions.emptyInviteHint')}</p>
    {isAdmin && <button type="button" onClick={() => setAdding(true)} style={{ background: T.accentDim, color: T.accent,
      font: 'inherit', fontWeight: 600, border: `1px solid ${T.borderAccent}`, borderRadius: T.radiusSm, minHeight: 44,
      padding: '4px 12px', cursor: 'pointer' }}>{t('machines.addMachine')}</button>}
    {adding && createPortal(<LazyDialog dialog={MachinesPanel} token={token} onClose={() => setAdding(false)} />, document.body)}
  </div>;
}

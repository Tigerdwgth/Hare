import type { ReactNode } from 'react';
import { formatRelativeTime } from '../i18n';
import { effectiveSessionPhase } from '../pixel-office/sessionPhase';
import type { AgentPhase } from '../pixel-office/types';
import { shortMachineId } from '../machine-name';
import { Act, Block, FirstOf, Light } from './parts';
import { usePage } from './page-context';
import type { State, WorkRow } from './project-work';
import { keyOf, type Session } from './waiting';

/** Light, title, one line of facts; the button stands beside them when there is room and below them when not. */
function Row({ session, phase, fact, state, at, action }: { session: Session; phase: AgentPhase; fact: string; state: State | 'waiting-you'; at: number; action?: ReactNode }) {
  const { p, now, nameOf, folderId, source: { username, openSession } } = usePage(), { owner } = session;
  // Whose session it is, if not the user's
  const facts = [fact, shortMachineId(session.machineId), owner && owner !== username && p('ownedBy', { name: owner }), formatRelativeTime(at, { now })];
  return <article className="pp-row">
    <Light phase={phase} />
    <div className="pp-row-main">
      <div className="pp-row-top">
        <button type="button" className="pp-title" onClick={() => openSession(session, folderId)}>{nameOf(session)}</button>
        <p className="pp-who" data-state={state}>{facts.filter(Boolean).map((text, i) => <span key={i}>{text}</span>)}</p>
      </div>
      {action && <div className="pp-acts">{action}</div>}
    </div>
  </article>;
}

const REASON = { permission: 'wantsPermission', question: 'askedInTerminal' } as const;

export function WaitingBlock() {
  const { p, folderId, source: { openSession }, work: { waiting } } = usePage();
  if (!waiting.length) return null;
  return <Block title={p('waiting')} count={waiting.length} urgent>
    <div className="pp-card">
      {waiting.map(session => {
        const phase = effectiveSessionPhase(session), asks = phase === 'permission' || phase === 'question';
        return <Row key={keyOf(session)} session={session} phase={phase} state="waiting-you" at={session.statusAt!} fact={p(asks ? REASON[phase] : 'doneUnseen')}
          action={<Act main onClick={() => openSession(session, folderId)}>{p(asks ? 'goTerminal' : 'goLook')}</Act>} />;
      })}
    </div>
  </Block>;
}

const PHASE = { asking: 'question', working: 'working', idle: 'idle' } as const;
const STATE_TEXT = { asking: 'stateAsking', working: 'stateWorking', idle: 'stateIdle' } as const;

export function WorkRows({ rows }: { rows: WorkRow[] }) {
  const { p } = usePage();
  return <FirstOf items={rows} first={8}>{({ session, state, at }) => <Row key={keyOf(session)} session={session} phase={PHASE[state]} state={state} at={at} fact={p(STATE_TEXT[state])} />}</FirstOf>;
}

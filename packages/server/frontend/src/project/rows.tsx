import { useState, type ReactNode } from 'react';
import { answerErrorText } from '../QuestionCards';
import { formatRelativeTime } from '../i18n';
import { useT } from '../i18n/react';
import { effectiveSessionPhase } from '../pixel-office/sessionPhase';
import type { AgentPhase } from '../pixel-office/types';
import { shortMachineId } from '../machine-name';
import { FAILED_STATUSES, PENDING_STATUSES } from '../session-messages';
import { Act, Block, Light, MenuButton, RequestAct, type MenuItem } from './parts';
import { usePage, type PageValue, type Question } from './page-context';
import { reportOf, type Last, type ProjectWork, type State, type WorkRow } from './project-work';
import { useTaskActions } from './task-actions';
import { DAY, keyOf, type Session, type SessionRef, type Task } from './waiting';

const SHOWN = 8;

interface RowProps {
  phase: AgentPhase | null; title: string; tooltip?: string; at: number; onTitle: () => void; menu?: MenuItem[];
  /** The first line under the title; the age comes last. */
  facts: (string | false | null)[]; state?: State | 'waiting-you'; children?: ReactNode; actions?: ReactNode;
}
/** Light, title, one line of facts; the buttons stand beside them when there is room and below them when not. */
function Row({ phase, title, tooltip, at, onTitle, menu, facts, state, children, actions }: RowProps) {
  const { p, now } = usePage();
  return <article className="pp-row">
    <Light phase={phase} />
    <div className="pp-row-main">
      <div className="pp-row-top">
        <button type="button" className="pp-title" title={tooltip} onClick={onTitle}>{title}</button>
        <p className="pp-who" data-state={state}>
          {[...facts, formatRelativeTime(at, { now })].filter(Boolean).map((fact, i) => <span key={i}>{fact}</span>)}
        </p>
        {children}
      </div>
      {actions && <div className="pp-acts">{actions}</div>}
    </div>
    {menu && <MenuButton label={p('rowMenu', { title })} items={menu} />}
  </article>;
}

/** Who has it, whose session that is if not the user's, and who handed it over. */
function people(page: PageValue, session?: Session, task?: Task): string[] {
  const { p, whoOf, nameOf, source: { username }, isGone } = page;
  const worker = session ?? task?.assignee, owner = session?.owner, by = task?.handedBy;
  return [
    worker && !isGone(worker) && (task ? whoOf(worker) : shortMachineId(worker.machineId)),
    owner && owner !== username && p('ownedBy', { name: owner }),
    by?.ref ? p('bySession', { name: nameOf(by.ref) }) : by?.user === username && p('byYou'),
  ].filter((text): text is string => !!text);
}
const goneWorker = ({ p, isGone, nameOf }: PageValue, task?: Task) => isGone(task?.assignee) && p('stateGone', { name: nameOf(task!.assignee!) });

function useOpenRow(session?: SessionRef, task?: Task) {
  const { source, folderId, show, liveOf } = usePage();
  const live = session ?? liveOf(task?.assignee);
  return () => live ? source.openSession(live, folderId) : show({ kind: 'detail', taskId: task!.id });
}

/** A task with unfinished parts cannot be approved yet: the row says which ones to look at first. A closed part never gets finished, it can only leave. */
function useReview(task: Task | undefined) {
  const { p, source: { tasks }, show } = usePage();
  if (task?.status !== 'in_review') return null;
  const blocked = task.progress.done < task.progress.total;
  const parts = tasks.list.filter(part => part.parentId === task.id && part.status !== 'done');
  const open = parts.filter(part => part.status !== 'canceled'), closed = blocked && !open.length ? parts : [];
  const titles = (open.length ? open : closed).map(part => part.title).join(' / ');
  return {
    note: blocked && <p className="pp-note">{p(open.length ? 'finishFirst' : 'closedParts', { titles })}</p>,
    actions: <>
      {!blocked && <RequestAct main request={callbacks => tasks.review(task, 'approve', undefined, callbacks)}>{p('approve')}</RequestAct>}
      {/* the part keeps the project it has, which may be known only from this task */}
      {closed.length > 0 && <RequestAct main request={callbacks => closed.map(part => (
        tasks.update(part, { parentId: null, ...(part.folderId && { folderId: part.folderId }) }, callbacks))).some(Boolean)}>{p('dropParts')}</RequestAct>}
      <Act onClick={() => show({ kind: 'send-back', taskId: task.id, title: task.title })}>{p('sendBack')}</Act>
    </>,
  };
}

/** Answer a question of an agent without leaving the page: its options, or a sentence of one's own. */
function Answer({ q }: { q: Question }) {
  const { p, source: { messaging } } = usePage(), t = useT();
  const [writing, setWriting] = useState(!q.options.length), [text, setText] = useState('');
  const state = messaging.answering.get(q.id), pending = !!state?.pending;
  return <>
    {q.options.map((option, choice) => <Act key={option} main disabled={pending} onClick={() => messaging.answerQuestion(q, { choice })}>{option}</Act>)}
    {writing ? <form className="pp-write" onSubmit={event => { event.preventDefault(); if (text.trim()) messaging.answerQuestion(q, { text: text.trim() }); }}>
      <input className="pp-input" autoFocus={!!q.options.length} aria-label={p('writeAnswer')} placeholder={p('writeAnswer')} maxLength={2000} readOnly={pending} value={text} onChange={event => setText(event.target.value)} />
      <button type="submit" className="pp-act" disabled={pending || !text.trim()}>{p('send')}</button>
    </form> : <Act onClick={() => setWriting(true)}>{p('writeAnswer')}</Act>}
    {state?.error && <p className="pp-note" role="alert">{answerErrorText(t, state.error)}</p>}
  </>;
}

function Waiting({ session, task, last }: ProjectWork['waiting'][number]) {
  const page = usePage(), { p, source: { messaging, openSession }, folderId, nameOf } = page;
  const { menu } = useTaskActions(), open = useOpenRow(session, task), review = useReview(task);
  const phase = session ? effectiveSessionPhase(session) : 'done', title = task?.title ?? nameOf(session!);
  const questions = session && phase === 'question' ? messaging.questions.filter(q => keyOf(q.from) === keyOf(session)) : [];
  const reviewer = review && task!.reviewer !== 'human' && task!.reviewer;
  const reason = phase === 'permission' ? p('wantsPermission') : phase === 'question' ? p(questions.length ? 'askedYou' : 'askedInTerminal')
    : reviewer ? p('reviewerGone', { name: nameOf(reviewer) }) : p(review ? 'doneReview' : task ? 'stoppedUnseen' : 'doneUnseen');
  const at = questions.length ? questions[0].createdAt : review ? task!.statusSince : session!.statusAt!;
  return <Row phase={phase} title={title} tooltip={task?.id} at={at} onTitle={open} menu={task && menu(task, session)}
    state="waiting-you" facts={[reason, ...people(page, session, task), goneWorker(page, task)]}
    actions={review ? review.actions : !questions.length && <Act main onClick={() => openSession(session!, folderId)}>{p(phase === 'done' ? 'goLook' : 'goTerminal')}</Act>}>
    {questions.map(q => <div key={q.id} className="pp-ask">
      <p className="pp-question">{q.question}</p>
      <div className="pp-acts"><Answer q={q} /></div>
    </div>)}
    <LastSaid last={last} title={title} session={session} task={task} />
    {review?.note}
  </Row>;
}

function OldReviews({ tasks }: { tasks: Task[] }) {
  const { p, now, close, closing } = usePage();
  const [open, setOpen] = useState(false);
  const left = tasks.filter(task => closing.includes(task.id)).length;
  return <>
    <div className="pp-row pp-old">
      <Light phase={null} />
      <div className="pp-row-main">
        <p className="pp-row-top">{left ? p('closingAll', { count: left }) : p('oldReviews', { count: tasks.length, days: Math.floor((now - tasks[0].statusSince) / DAY) })}</p>
        {!left && <div className="pp-acts"><Act onClick={() => setOpen(!open)}>{p(open ? 'collapse' : 'viewEach')}</Act><Act onClick={() => close(tasks)}>{p('closeAll')}</Act></div>}
      </div>
    </div>
    {open && tasks.map(task => <OldReview key={task.id} task={task} />)}
  </>;
}
function OldReview({ task }: { task: Task }) {
  const page = usePage(), { menu } = useTaskActions(), open = useOpenRow(undefined, task), review = useReview(task)!, said = reportOf(task);
  return <Row phase={null} title={task.title} tooltip={task.id} at={task.statusSince} onTitle={open} menu={menu(task)}
    facts={[...people(page, undefined, task), goneWorker(page, task)]} actions={review.actions}>
    <LastSaid last={said ? { said } : undefined} title={task.title} task={task} />
    {review.note}
  </Row>;
}

export function WaitingBlock() {
  const { p, work: { waiting, oldReviews } } = usePage();
  if (!waiting.length && !oldReviews.length) return null;
  return <Block title={p('waiting')} count={waiting.length || undefined} urgent>
    <div className="pp-card">
    {waiting.map(row => <Waiting key={row.task?.id ?? keyOf(row.session!)} {...row} />)}
    {oldReviews.length > 0 && <OldReviews tasks={oldReviews} />}
    </div>
  </Block>;
}

const PHASE: Partial<Record<State, AgentPhase>> = { asking: 'question', working: 'working', waiting: 'idle', reviewing: 'idle', taken: 'idle', blocked: 'idle', queued: 'idle', stopped: 'idle', idle: 'idle' };

function stateText({ p, nameOf }: PageValue, { state, task, waitingFor }: WorkRow): string {
  switch (state) {
    case 'waiting': return p('stateWaiting', { name: nameOf(waitingFor!) });
    case 'gone': return p('stateGone', { name: task!.assignee ? nameOf(task!.assignee) : task!.assigneeTitle ?? p('goneSession') });
    case 'offline': return p('stateOffline', { machine: shortMachineId(task!.assignee!.machineId) });
    case 'reviewing': return p('stateReviewing', { name: nameOf(task!.reviewer as SessionRef) });
    case 'nobody': return p('stateNobody');
    case 'taken': return p('stateTaken');
    case 'split': return p('stateSplit', task!.progress);
    case 'asking': return p('stateAsking');
    case 'working': return p('stateWorking');
    case 'blocked': return p('stateBlocked');
    case 'queued': return p('stateQueued');
    case 'stopped': return p('stateStopped');
    case 'idle': return p('stateIdle');
  }
}

/** Whether a message has arrived; one that has not must not read as said. */
export const arrival = (status: string) => PENDING_STATUSES.has(status) ? 'pending' : status === 'unknown' ? 'unknown' : FAILED_STATUSES.has(status) ? 'failed' : 'said';
const SAID = { said: 'someoneSaid', pending: 'someoneWillSay', failed: 'someoneCouldNotSay', unknown: 'someoneMaySay' } as const;

/** The last message or report on one line; it opens the messages of the row. */
function LastSaid({ last, title, session, task }: { last?: Last; title: string; session?: SessionRef; task?: Task }) {
  const { p, nameOf, now, show } = usePage();
  if (!last) return null;
  const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 300);
  const said = 'said' in last ? p('saidLast', { text: oneLine(last.said) }) : p(SAID[arrival(last.message.status)], {
    from: last.message.from ? nameOf(last.message.from) : p('you'), to: nameOf(last.message.to),
    time: formatRelativeTime(last.message.createdAt, { now }), text: oneLine(last.message.text),
  });
  return <button type="button" className="pp-said" onClick={() => show({ kind: 'exchange', title, session: session ?? task?.assignee ?? undefined, task })}>{said}</button>;
}

/** What to change in a task, or the task itself, has not arrived at its session. */
function undelivered({ p }: PageValue, task?: Task): string | false {
  if (task?.status !== 'in_progress') return false;
  if (task.dispatch && !task.dispatch.delivered) return p('changesPending');
  return task.lastEvent.kind === 'dispatch_failed' && p('changesFailed');
}

export function Work({ row }: { row: WorkRow }) {
  const page = usePage(), { p, nameOf, close, liveOf } = page, { session, task, state, last } = row;
  const { menu, give } = useTaskActions(), open = useOpenRow(session, task);
  const title = task?.title ?? nameOf(session!);
  return <Row phase={session || liveOf(task?.assignee) ? PHASE[state] ?? null : null} title={title} tooltip={task?.id} at={row.at} onTitle={open} menu={task && menu(task, session)}
    state={state} facts={[stateText(page, row), ...people(page, session, task), undelivered(page, task), row.quietDays > 0 && p('quietDays', { count: row.quietDays })]}
    actions={state === 'gone' ? <><Act main onClick={() => give(task!)}>{p('giveOther')}</Act><Act onClick={() => close([task!])}>{p('close')}</Act></>
      : state === 'nobody' && <Act main onClick={() => give(task!)}>{p('give')}</Act>}>
    <LastSaid last={last} title={title} session={session} task={task} />
  </Row>;
}

export function WorkRows({ rows }: { rows: WorkRow[] }) {
  const { p } = usePage(), [all, setAll] = useState(false);
  const shown = all ? rows : rows.slice(0, SHOWN);
  return <>
    {shown.map(row => <Work key={row.key} row={row} />)}
    {rows.length > SHOWN && <button type="button" className="pp-all" onClick={() => setAll(!all)}>
      {all ? p('showLess') : p('showMore', { count: rows.length - SHOWN })}</button>}
  </>;
}

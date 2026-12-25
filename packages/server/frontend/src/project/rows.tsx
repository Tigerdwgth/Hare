import { useState, type ReactNode } from 'react';
import { answerErrorText } from '../QuestionCards';
import { formatRelativeTime } from '../i18n';
import { useT } from '../i18n/react';
import { effectiveSessionPhase } from '../pixel-office/sessionPhase';
import type { AgentPhase } from '../pixel-office/types';
import { shortMachineId } from '../machine-name';
import { Act, Block, Light, MenuButton, type MenuItem } from './parts';
import { usePage, type PageValue, type Question } from './page-context';
import type { State, WorkRow } from './project-work';
import { useTaskActions } from './task-actions';
import { DAY, keyOf, type Session, type SessionRef, type Task, type WaitingRow } from './waiting';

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

/** Who has it, and who handed it over. */
function people({ p, whoOf, nameOf, source, liveOf }: PageValue, session?: SessionRef, task?: Task): string[] {
  const worker = session ?? (task?.assignee && liveOf(task.assignee) ? task.assignee : null);
  const who = worker && (task ? whoOf(worker) : shortMachineId(worker.machineId));
  const by = task?.handedBy;
  const from = by?.ref ? p('bySession', { name: nameOf(by.ref) }) : by && by.user === source.username ? p('byYou') : null;
  return [who, from].filter((text): text is string => !!text);
}

function useOpenRow(session?: SessionRef, task?: Task) {
  const { source, folderId, show, liveOf } = usePage();
  const live = session ?? liveOf(task?.assignee);
  return () => live ? source.openSession(live, folderId) : show({ kind: 'detail', taskId: task!.id });
}

/** A task with unfinished parts cannot be approved yet: the row says which ones to look at first. */
function useReview(task: Task | undefined) {
  const { p, source: { tasks }, show } = usePage();
  if (task?.status !== 'in_review') return null;
  const blocked = task.progress.done < task.progress.total;
  const parts = tasks.list.filter(part => part.parentId === task.id && part.status !== 'done').map(part => part.title);
  return {
    note: blocked && <p className="pp-note">{p('finishFirst', { titles: parts.join(' / ') })}</p>,
    actions: <>
      {!blocked && <Act main onClick={() => tasks.review(task, 'approve')}>{p('approve')}</Act>}
      <Act onClick={() => show({ kind: 'send-back', task })}>{p('sendBack')}</Act>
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

function Waiting({ session, task }: WaitingRow) {
  const page = usePage(), { p, source: { messaging, openSession }, folderId, nameOf } = page;
  const { menu } = useTaskActions(), open = useOpenRow(session, task), review = useReview(task);
  const phase = session ? effectiveSessionPhase(session) : 'done';
  const questions = session && phase === 'question' ? messaging.questions.filter(q => keyOf(q.from) === keyOf(session)) : [];
  const reason = phase === 'permission' ? p('wantsPermission') : phase === 'question' ? p(questions.length ? 'askedYou' : 'askedInTerminal') : p(review ? 'doneReview' : task ? 'stoppedUnseen' : 'doneUnseen');
  const at = questions.length ? questions[0].createdAt : review ? task!.statusSince : session!.statusAt!;
  return <Row phase={phase} title={task?.title ?? nameOf(session!)} tooltip={task?.id} at={at} onTitle={open} menu={task && menu(task, session)}
    state="waiting-you" facts={[reason, ...people(page, session, task)]}
    actions={review ? review.actions : questions.length ? questions.map(q => <Answer key={q.id} q={q} />)
      : <Act main onClick={() => openSession(session!, folderId)}>{p(phase === 'done' ? 'goLook' : 'goTerminal')}</Act>}>
    {questions.map(q => <p key={q.id} className="pp-question">{q.question}</p>)}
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
  const page = usePage(), { menu } = useTaskActions(), open = useOpenRow(undefined, task), review = useReview(task)!;
  return <Row phase={null} title={task.title} tooltip={task.id} at={task.statusSince} onTitle={open} menu={menu(task)}
    facts={[...people(page, undefined, task), page.isGone(task.assignee!) && page.p('stateGone', { name: page.nameOf(task.assignee!) })]} actions={review.actions}>{review.note}</Row>;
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

const PHASE: Partial<Record<State, AgentPhase>> = { asking: 'question', working: 'working', waiting: 'idle', reviewing: 'idle', queued: 'idle', stopped: 'idle', idle: 'idle' };

function stateText({ p, nameOf }: PageValue, { state, task, waitingFor }: WorkRow): string {
  switch (state) {
    case 'waiting': return p('stateWaiting', { name: nameOf(waitingFor!) });
    case 'gone': return p('stateGone', { name: task!.assignee ? nameOf(task!.assignee) : task!.assigneeTitle ?? p('goneSession') });
    case 'offline': return p('stateOffline', { machine: shortMachineId(task!.assignee!.machineId) });
    case 'reviewing': return p('stateReviewing', { name: nameOf(task!.reviewer as SessionRef) });
    case 'split': return p('stateSplit', task!.progress);
    case 'asking': return p('stateAsking');
    case 'working': return p('stateWorking');
    case 'blocked': return p('stateBlocked');
    case 'queued': return p('stateQueued');
    case 'stopped': return p('stateStopped');
    case 'idle': return p('stateIdle');
  }
}

function lastText({ p, nameOf }: PageValue, last: NonNullable<WorkRow['last']>): string {
  const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 300);
  if ('said' in last) return p('saidLast', { text: oneLine(last.said) });
  const { from, to, text } = last.message;
  return p('someoneSaid', { from: from ? nameOf(from) : p('you'), to: nameOf(to), text: oneLine(text) });
}

export function Work({ row }: { row: WorkRow }) {
  const page = usePage(), { p, nameOf, show, close } = page, { session, task, state, last } = row;
  const { menu, give } = useTaskActions(), open = useOpenRow(session, task);
  const title = task?.title ?? nameOf(session!);
  const worker = session ?? page.liveOf(task?.assignee) ?? task?.assignee ?? undefined;
  return <Row phase={session || state === 'queued' ? PHASE[state] ?? null : null} title={title} tooltip={task?.id} at={row.at} onTitle={open} menu={task && menu(task, session)}
    state={state} facts={[stateText(page, row), ...people(page, session, task), row.quietDays > 0 && p('quietDays', { count: row.quietDays })]}
    actions={state === 'gone' && <><Act main onClick={() => give(task!)}>{p('giveOther')}</Act><Act onClick={() => close([task!])}>{p('close')}</Act></>}>
    {last && <button type="button" className="pp-said" onClick={() => show({ kind: 'exchange', title, session: worker, task })}>{lastText(page, last)}</button>}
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

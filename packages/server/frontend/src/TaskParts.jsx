import { useState } from 'react';
import { useTheme } from './theme';
import { shortMachineId } from './machine-name';
import { sessionKey } from './session-key';
import { sessionLightStyle, sessionLightTitle } from './session-light';
import {
  EVENT_KIND_LABEL, actorLabel, formatEventTime, isTerminalStatus, canMoveTask, orderCandidates, assignableSessions,
} from './tasks';
import { priorityColor } from './task-ui';

// 任务看板桌面版（TaskBoard / TaskDrawer）与手机版（MobileTasks）共用的小部件：
// 优先级色、认领者（带状态灯）、事件时间线、指派 / 交接 / 自动派、通过 / 打回 / 取消 / 重开按钮。
// large = 手机：按钮至少 44px 高、字号放大、输入框 16px（iOS 不放大页面）。

export function PriorityTag({ priority }) {
  const T = useTheme();
  const color = priorityColor(T, priority);
  return (
    <span className="task-priority" style={{
      color, border: `1px solid ${color}`, borderRadius: '3px', padding: '0 3px',
      fontSize: '0.6rem', fontWeight: 600, flexShrink: 0, lineHeight: 1.4,
    }}>{priority || 'P2'}</span>
  );
}

/**
 * 认领者：「机器/会话」+ 状态灯，点了打开那个会话的终端。会话已不在列表里时灰点、不可点。
 * @param {{target:{machineId:string, sessionId:string}, tasks:object, onOpenSession?:(ref:object)=>void}} props
 */
export function SessionChip({ target: sessionRef, tasks, onOpenSession }) {
  const T = useTheme();
  const session = tasks.findSession(sessionRef);
  const label = tasks.sessionLabel(sessionRef);
  const light = session
    ? { ...sessionLightStyle(T, session.isRunning, 3, session.askOpen) }
    : { background: T.textMuted };
  const clickable = !!session && !!onOpenSession;
  return (
    <span
      className="task-session"
      role={clickable ? 'button' : undefined}
      title={session ? `${sessionLightTitle(session.isRunning, session.askOpen)} · 点击打开终端` : '这个会话已经不在了'}
      onClick={clickable ? (e) => { e.stopPropagation(); onOpenSession(sessionRef); } : undefined}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: '4px', minWidth: 0,
        cursor: clickable ? 'pointer' : 'default', color: session ? T.textSecondary : T.textMuted,
      }}
    >
      <span style={{ width: '6px', height: '6px', borderRadius: '50%', flexShrink: 0, ...light }} />
      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: T.fontMono }}>{label}</span>
    </span>
  );
}

const REPORT_PREVIEW_CHARS = 160;

function EventRow({ ev, now }) {
  const T = useTheme();
  const [open, setOpen] = useState(false);
  const text = String(ev.text || '');
  // agent 的汇报常常很长：默认只露一段，点「展开」看全文
  const long = ev.kind === 'report' && (text.length > REPORT_PREVIEW_CHARS || text.includes('\n'));
  const shown = long && !open ? `${text.slice(0, REPORT_PREVIEW_CHARS).split('\n')[0]}…` : text;
  return (
    <li data-event-kind={ev.kind} style={{ listStyle: 'none', padding: '6px 0', borderBottom: `1px solid ${T.border}` }}>
      <div style={{ display: 'flex', alignItems: 'baseline', gap: '6px', fontSize: '0.7rem' }}>
        <span style={{ color: T.textMuted, fontFamily: T.fontMono, flexShrink: 0 }}>{formatEventTime(ev.at, now)}</span>
        <span style={{ color: T.textSecondary, fontWeight: 600, flexShrink: 0 }}>{EVENT_KIND_LABEL[ev.kind] || ev.kind}</span>
        <span style={{ color: T.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>{actorLabel(ev.actor)}</span>
      </div>
      {text && (
        <div className="task-event-text" style={{ marginTop: '3px', fontSize: '0.74rem', color: T.textPrimary, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
          {shown}
          {long && (
            <button
              type="button" onClick={() => setOpen(v => !v)}
              style={{ marginLeft: '6px', background: 'none', border: 'none', color: T.accent, cursor: 'pointer', fontSize: '0.7rem', padding: 0 }}
            >{open ? '收起' : '展开'}</button>
          )}
        </div>
      )}
    </li>
  );
}

/** 事件时间线（新的在下，与聊天记录同向）。没有完整事件时退回 lastEvent。 */
export function TaskTimeline({ task, now }) {
  const T = useTheme();
  const events = task.events || (task.lastEvent ? [task.lastEvent] : []);
  if (!events.length) return <div style={{ color: T.textMuted, fontSize: '0.74rem' }}>还没有事件</div>;
  return (
    <ul aria-label="事件时间线" style={{ margin: 0, padding: 0 }}>
      {events.map((ev, i) => <EventRow key={`${ev.at}-${i}`} ev={ev} now={now} />)}
    </ul>
  );
}

const actionBtn = (T, tone) => ({
  minHeight: '30px', padding: '4px 12px', borderRadius: T.radiusSm, cursor: 'pointer',
  fontSize: '0.76rem', fontWeight: 600, fontFamily: T.fontSans,
  background: tone === 'accent' ? T.accent : 'transparent',
  color: tone === 'accent' ? '#fff' : tone === 'danger' ? T.danger : T.textSecondary,
  border: `1px solid ${tone === 'accent' ? T.accent : tone === 'danger' ? T.danger : T.border}`,
});

/**
 * 通过 / 打回（待审时）、取消（未结束时）、重开（showReopen 且已结束时）。
 * 打回先展开一个可选的说明框，再点「确认打回」。
 * @param {{task:object, tasks:object, showReopen?:boolean, large?:boolean}} props
 */
export function TaskStatusActions({ task, tasks, showReopen = false, large = false }) {
  const T = useTheme();
  const [rejecting, setRejecting] = useState(false);
  const [note, setNote] = useState('');
  const size = large ? { minHeight: '44px', flex: 1, fontSize: '0.86rem' } : {};
  const inReview = task.status === 'in_review';
  const cancel = () => {
    if (!window.confirm(`取消任务 ${task.id}「${task.title}」？`)) return;
    tasks.update(task, { status: 'canceled' }, { kind: '取消任务' });
  };
  return (
    <div>
      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
        {inReview && (
          <button type="button" style={{ ...actionBtn(T, 'accent'), ...size }} onClick={() => tasks.review(task, 'approve')}>通过</button>
        )}
        {inReview && (
          <button type="button" aria-expanded={rejecting} style={{ ...actionBtn(T), ...size }} onClick={() => setRejecting(v => !v)}>打回</button>
        )}
        {canMoveTask(task, 'canceled') && (
          <button type="button" style={{ ...actionBtn(T, 'danger'), ...size }} onClick={cancel}>取消任务</button>
        )}
        {showReopen && isTerminalStatus(task.status) && (
          <button type="button" style={{ ...actionBtn(T), ...size }} onClick={() => tasks.update(task, { status: 'todo' }, { kind: '重开' })}>重开</button>
        )}
      </div>
      {inReview && rejecting && (
        <div style={{ marginTop: '8px' }}>
          <textarea
            aria-label="打回说明" value={note} onChange={e => setNote(e.target.value)} rows={3}
            placeholder="要改什么（可不填，会随打回消息发给认领者）"
            style={{
              width: '100%', resize: 'vertical', padding: '6px 8px', borderRadius: T.radiusSm,
              border: `1px solid ${T.border}`, background: T.bgInput, color: T.textPrimary,
              fontSize: large ? '16px' : '0.76rem', fontFamily: T.fontSans,
            }}
          />
          <button
            type="button" style={{ ...actionBtn(T, 'danger'), ...size, marginTop: '6px' }}
            onClick={() => { tasks.review(task, 'changes', note.trim() || undefined); setRejecting(false); setNote(''); }}
          >确认打回</button>
        </div>
      )}
    </div>
  );
}

const smallBtn = (T, tone) => ({
  minHeight: '28px', padding: '3px 10px', borderRadius: T.radiusSm, cursor: 'pointer',
  fontSize: '0.74rem', fontWeight: 600, fontFamily: T.fontSans,
  background: tone === 'accent' ? T.accentDim : 'transparent',
  color: tone === 'accent' ? T.accent : T.textSecondary,
  border: `1px solid ${tone === 'accent' ? T.borderAccent : T.border}`,
});

/** 一个推荐候选（会话或机器）：分数、理由；blockers 非空时灰显、不能点。 */
function CandidateRow({ candidate, label, onPick, large }) {
  const T = useTheme();
  const blocked = candidate.blockers?.length > 0;
  return (
    <button
      type="button"
      className="task-candidate"
      data-candidate={candidate.sessionId ? `${candidate.machineId}/${candidate.sessionId}` : candidate.machineId}
      disabled={blocked || !onPick}
      onClick={onPick}
      title={blocked ? `不能派：${candidate.blockers.join('；')}` : undefined}
      style={{
        display: 'flex', flexDirection: 'column', alignItems: 'stretch', gap: '2px', width: '100%', textAlign: 'left',
        padding: large ? '8px 10px' : '5px 8px', background: 'none', border: 'none', borderTop: `1px solid ${T.border}`,
        cursor: blocked || !onPick ? 'default' : 'pointer', opacity: blocked ? 0.45 : 1, fontFamily: T.fontSans,
        ...(large ? { minHeight: '44px', justifyContent: 'center' } : {}),
      }}
    >
      <span style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: large ? '0.84rem' : '0.74rem', color: T.textPrimary }}>
        <span style={{ flex: 1, minWidth: 0, fontFamily: T.fontMono, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</span>
        <span style={{ color: T.textMuted, fontSize: large ? '0.72rem' : '0.66rem' }}>{Math.round(candidate.score ?? 0)} 分</span>
      </span>
      {candidate.reasons?.length > 0 && <span className="task-candidate-reasons" style={{ fontSize: large ? '0.74rem' : '0.66rem', color: T.textSecondary }}>{candidate.reasons.join(' · ')}</span>}
      {blocked && <span className="task-candidate-blockers" style={{ fontSize: large ? '0.74rem' : '0.66rem', color: T.textMuted }}>{candidate.blockers.join(' · ')}</span>}
    </button>
  );
}

/** 指派下拉：第一项「推荐」（展开是 suggest_task 的排序与理由），下面是能接活的会话。 */
function AssignMenu({ task, tasks, activeSessions, onDone, large }) {
  const T = useTheme();
  const [showSuggest, setShowSuggest] = useState(false);
  const suggestion = tasks.suggestions[task.id];
  const pick = (target) => { tasks.assign(task, target); onDone(); };
  const sessions = assignableSessions(activeSessions);
  const hint = { padding: '4px 8px', fontSize: large ? '0.78rem' : '0.7rem', color: T.textMuted };
  const rowSize = large ? { minHeight: '44px', padding: '8px 10px', fontSize: '0.84rem' } : {};
  return (
    <div role="listbox" aria-label="指派给" style={{ marginTop: '6px', border: `1px solid ${T.border}`, borderRadius: T.radiusSm, background: T.bgCard, maxHeight: large ? undefined : '320px', overflowY: 'auto' }}>
      <button
        type="button" aria-expanded={showSuggest}
        onClick={() => { if (!showSuggest) tasks.suggest(task.id); setShowSuggest(v => !v); }}
        style={{ display: 'flex', width: '100%', padding: '6px 8px', background: 'none', border: 'none', cursor: 'pointer', color: T.accent, fontSize: '0.76rem', fontWeight: 600, ...rowSize, ...(large ? { alignItems: 'center' } : {}) }}
      >{showSuggest ? '▾' : '▸'} ★ 推荐</button>
      {showSuggest && (
        <div aria-label="推荐结果" style={{ paddingLeft: '8px' }}>
          {(!suggestion || suggestion.loading) && <div style={hint}>正在计算…</div>}
          {suggestion && !suggestion.loading && suggestion.sessions.length === 0 && (
            <div style={hint}>没有合适的会话</div>
          )}
          {suggestion && !suggestion.loading && orderCandidates(suggestion.sessions).map(c => (
            <CandidateRow
              key={sessionKey(c.machineId, c.sessionId)} candidate={c} label={tasks.sessionLabel(c)} large={large}
              onPick={() => pick({ machineId: c.machineId, sessionId: c.sessionId })}
            />
          ))}
          {suggestion && !suggestion.loading && suggestion.machines.length > 0 && (
            <div style={{ padding: '4px 8px 0', fontSize: large ? '0.72rem' : '0.64rem', color: T.textMuted }}>适合新开会话的机器（先在那里开一个会话再派）</div>
          )}
          {suggestion && !suggestion.loading && orderCandidates(suggestion.machines).map(c => (
            <CandidateRow key={`m:${c.machineId}`} candidate={c} label={shortMachineId(c.machineId)} large={large} />
          ))}
        </div>
      )}
      {sessions.map(s => (
        <button
          key={sessionKey(s.machineId, s.sessionId)} type="button" data-session={`${s.machineId}/${s.sessionId}`}
          onClick={() => pick({ machineId: s.machineId, sessionId: s.sessionId })}
          style={{
            display: 'block', width: '100%', textAlign: 'left', padding: '5px 8px', background: 'none', border: 'none',
            borderTop: `1px solid ${T.border}`, cursor: 'pointer', color: T.textSecondary, fontSize: '0.74rem', fontFamily: T.fontMono,
            ...rowSize,
          }}
        >{tasks.sessionLabel(s)}</button>
      ))}
    </div>
  );
}

/**
 * 「指派… / 交接给…」+「自动派」，点前者展开指派下拉。任务已结束时什么都不画。
 * 返回片段：放进调用方的纵向 flex 里，按钮行与下拉各占一行。
 * @param {{task:object, tasks:object, activeSessions:object[], large?:boolean}} props
 */
export function TaskAssignActions({ task, tasks, activeSessions, large = false }) {
  const T = useTheme();
  const [assigning, setAssigning] = useState(false);
  if (isTerminalStatus(task.status)) return null;
  const size = large ? { minHeight: '44px', flex: 1, fontSize: '0.86rem' } : {};
  return (
    <>
      <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
        <button type="button" aria-expanded={assigning} style={{ ...smallBtn(T, 'accent'), ...size }} onClick={() => setAssigning(v => !v)}>
          {task.assignee ? '交接给…' : '指派…'}
        </button>
        <button type="button" style={{ ...smallBtn(T), ...size }} onClick={() => tasks.assign(task, 'auto')}>自动派</button>
      </div>
      {assigning && (
        <AssignMenu task={task} tasks={tasks} activeSessions={activeSessions} large={large} onDone={() => setAssigning(false)} />
      )}
    </>
  );
}

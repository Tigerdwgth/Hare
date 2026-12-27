import { useMemo, useState } from 'react';
import { useTheme } from '../theme';
import {
  groupTasksByColumn, formatSince, formatEventTime, isWaitingForWorker, isTerminalStatus, eventSummary, moveTargets,
  requirementsText, TASK_STATUS_LABEL,
} from '../tasks';
import { PriorityTag, SessionChip, TaskTimeline, TaskStatusActions, TaskAssignActions } from '../TaskParts';
import { priorityColor, reviewerText, useTaskHistory } from '../task-ui';
import TaskCreateForm from '../TaskCreateForm';
import OrchestrationTree from '../OrchestrationTree';
import FanoutForm from '../FanoutForm';
import { RelationEditor } from '../TaskRelations';
import MobileTaskEdit from './MobileTaskEdit';
import { MobileSheetShell } from './MobileSheet';
import { useBackLayer } from '../back-stack';
import { useT } from '../i18n/react';
import { Icon } from '../icons';

// 手机版任务看板（docs/agent-tasks.md 6.2）。懒加载；外层的 position: fixed 壳在 MobileShell 里。
//
// 按状态分组的列表（「待审」排最前：在路上审 agent 的活是手机上最常做的事）→ 点一条进详情。
// 桌面看板上人能对任务做的事手机上都能做，部件与桌面共用（TaskParts / TaskCreateForm 的 large 形态）：
//  · 列表顶上「＋ 新建」：同桌面的新建表单（标题、正文、优先级、需要我审、指派 / 自动派 / 先不派、cwd 与 agent 要求）；
//  · 详情：编辑（标题 / 正文 / 优先级 / 审核人 / 备注，见 MobileTaskEdit）、指派 / 交接（含「推荐」）、自动派、
//    通过 / 退回、取消、重开；认领者点了打开那个会话的终端；
//  · 桌面的拖列换成「移到 …」按钮：同样只列人能做的迁移（tasks.js 的 moveTargets），同样乐观、冲突时弹回。
//    通过 / 退回、重开已经各有按钮，那几个迁移不再重复列；
//  · 会话 ⋯ 里的「派任务给它…」进来时（assignTarget），先列待办任务挑一个派过去，或新建一个直接派给它。
// 不做的：看板顶部的按机器 / agent /「我的」过滤（手机列表按状态分组，任务量上来再加）。

const SECTIONS = ['in_review', 'in_progress', 'todo', 'done', 'canceled'];
const ROW_MIN_HEIGHT = 56;

// 「新建任务」这类按钮：加号图标 + 文字，居中
const PLUS_ROW = { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px' };

const sheetBtn = (T, tone) => ({
  minHeight: '44px', padding: '6px 14px', borderRadius: T.radiusSm, cursor: 'pointer',
  fontSize: '0.86rem', fontWeight: 600, fontFamily: T.fontSans,
  background: tone === 'accent' ? T.accentFill : 'transparent',
  color: tone === 'accent' ? T.onAccent : T.textSecondary,
  border: `1px solid ${tone === 'accent' ? T.accentFill : T.border}`,
});

// TaskStatusActions 已经有按钮的迁移：待审 → 完成 / 进行中 是通过 / 退回，已结束 → 待办 是重开
function coveredByStatusActions(task, to) {
  if (task.status === 'in_review') return to === 'done' || to === 'in_progress';
  return isTerminalStatus(task.status) && to === 'todo';
}

/** 桌面拖列的替代：人能把它挪去的列各一个按钮（乐观更新，relay 拒绝时弹回，见 useTasks.move）。 */
function TaskMoveActions({ task, tasks }) {
  const T = useTheme();
  const t = useT();
  const targets = moveTargets(task).filter(c => !coveredByStatusActions(task, c.status));
  if (!targets.length) return null;
  return (
    <div aria-label={t('mobile.moveToAria')} style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
      {targets.map(c => (
        <button key={c.status} type="button" data-move={c.status} style={{ ...sheetBtn(T), flex: 1 }} onClick={() => tasks.move(task, c.status)}>
          {t('mobile.moveToStatus', { status: TASK_STATUS_LABEL[c.status] })}
        </button>
      ))}
    </div>
  );
}

function TaskRow({ task, tasks, now, onOpen }) {
  const T = useTheme();
  const t = useT();
  return (
    <button
      type="button"
      data-task-id={task.id}
      data-pending={task.pending ? 'true' : undefined}
      onClick={() => onOpen(task.id)}
      style={{
        display: 'flex', flexDirection: 'column', gap: '3px', minHeight: `${ROW_MIN_HEIGHT}px`,
        width: '100%', textAlign: 'left', padding: '8px 12px',
        background: 'transparent', color: T.textPrimary, fontFamily: T.fontSans, border: 0,
        borderTop: `1px solid ${T.border}`, borderLeft: `3px solid ${priorityColor(T, task.priority)}`,
        opacity: task.pending ? 0.6 : 1,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
        <span style={{ color: T.textMuted, fontFamily: T.fontMono, fontSize: T.fontCaption, flexShrink: 0 }}>{task.id}</span>
        <PriorityTag priority={task.priority} />
        <span style={{ flex: 1, minWidth: 0, fontSize: '0.86rem', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{task.title}</span>
        <span aria-hidden="true" style={{ color: T.textMuted }}>›</span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', fontSize: T.fontCaption, minWidth: 0 }}>
        {task.assignee ? <SessionChip target={task.assignee} session={tasks.findSession(task.assignee)} label={tasks.sessionLabel(task.assignee)} />
          : isWaitingForWorker(task) ? <span style={{ color: T.warning }}>{t('mobile.waitingForWorker')}</span>
            : <span style={{ color: T.textMuted }}>{t('mobile.unassigned')}</span>}
        <span style={{ flex: 1 }} />
        <span style={{ color: T.textMuted, flexShrink: 0 }}>{formatSince(task.statusSince, now)}</span>
      </div>
      {task.lastEvent && (
        <div style={{ color: T.textMuted, fontSize: T.fontCaption, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{eventSummary(task.lastEvent)}</div>
      )}
    </button>
  );
}

function TaskDetail({ task, tasks, username, activeSessions, now, onBack, onEdit, onOpenSession, onClose }) {
  const T = useTheme();
  const t = useT();
  useTaskHistory(task, tasks.getTask);
  const reviewer = reviewerText(task, tasks);
  const req = requirementsText(task.requirements);
  return (
    <div role="dialog" aria-label={t('mobile.taskAria', { id: task.id })} style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '8px', borderBottom: `1px solid ${T.border}` }}>
        <button type="button" aria-label={t('mobile.backToTaskList')} onClick={onBack} style={{ minWidth: '44px', minHeight: '44px', background: 'none', border: 'none', color: T.textSecondary, fontSize: '1.2rem' }}>‹</button>
        <span style={{ fontFamily: T.fontMono, color: T.textMuted, fontSize: '0.8rem' }}>{task.id}</span>
        <PriorityTag priority={task.priority} />
        <span className="task-status" style={{ fontSize: T.fontCaption, color: T.accent }}>{TASK_STATUS_LABEL[task.status]}</span>
        <span style={{ flex: 1 }} />
        <button type="button" onClick={onEdit} style={{ ...sheetBtn(T), minWidth: '64px' }}>{t('common.edit')}</button>
        <CloseButton onClose={onClose} />
      </div>
      <div style={{ overflowY: 'auto', WebkitOverflowScrolling: 'touch', padding: '10px 14px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
        <div style={{ fontSize: '0.95rem', fontWeight: 700, wordBreak: 'break-word' }}>{task.title}</div>
        <div style={{ fontSize: T.fontCaption, color: T.textSecondary, display: 'flex', flexDirection: 'column', gap: '4px' }}>
          <span>{t.rich('mobile.assigneeLine', {
            assignee: task.assignee ? <SessionChip target={task.assignee} session={tasks.findSession(task.assignee)} label={tasks.sessionLabel(task.assignee)} onOpenSession={onOpenSession} />
              : task.auto ? <span style={{ color: T.warning }}>{t('mobile.autoWaitingForWorker')}</span> : t('mobile.unassigned'),
          })}</span>
          <span>{t('mobile.reviewLine', { reviewer: reviewer || t('mobile.reviewNotNeeded') })}</span>
          {req && <span>{t('mobile.requirementsLine', { requirements: req })}</span>}
          <span>{t('mobile.createdLine', { who: task.createdBy?.user || task.owner, when: formatEventTime(task.createdAt, now) })}</span>
        </div>
        {task.body && <div className="task-body" style={{ fontSize: '0.84rem', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{task.body}</div>}
        {task.result && <div className="task-result" style={{ fontSize: '0.84rem', whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: T.textSecondary }}>{t('mobile.resultLine', { result: task.result })}</div>}
        <div aria-label={t('mobile.taskActionsAria')} style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
          <RelationEditor task={task} tasks={tasks} large />
          <TaskAssignActions task={task} tasks={tasks} username={username} activeSessions={activeSessions} large />
          <TaskMoveActions task={task} tasks={tasks} />
          <TaskStatusActions task={task} tasks={tasks} showReopen large />
        </div>
        <TaskTimeline task={task} now={now} />
      </div>
    </div>
  );
}

/** 详情页自己那一行标题里的关闭：关掉整个看板（退回列表是左边的 ‹）。 */
function CloseButton({ onClose }) {
  const T = useTheme();
  const t = useT();
  return (
    <button type="button" aria-label={t('common.close')} onClick={onClose} style={{ minWidth: '44px', minHeight: '44px', padding: 0, display: 'grid', placeItems: 'center', background: 'none', border: 'none', color: T.textSecondary }}>
      <Icon name="close" size={18} />
    </button>
  );
}

/** 会话 ⋯「派任务给它…」：挑一个待办任务派过去，或新建一个直接派给它（桌面 AssignToSessionDialog 的手机版）。 */
function AssignToSession({ target, tasks, onCreate, onClose }) {
  const T = useTheme();
  const t = useT();
  const todo = useMemo(() => groupTasksByColumn(tasks.list).todo, [tasks.list]);
  return (
    <div role="dialog" aria-label={t('mobile.assignToSessionAria')} style={{ display: 'flex', flexDirection: 'column', minHeight: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '8px', borderBottom: `1px solid ${T.border}` }}>
        <button type="button" aria-label={t('mobile.backToTaskList')} onClick={onClose} style={{ minWidth: '44px', minHeight: '44px', background: 'none', border: 'none', color: T.textSecondary, fontSize: '1.2rem' }}>‹</button>
        <span style={{ flex: 1, minWidth: 0, fontSize: '0.9rem', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{t('mobile.assignToTitle', { session: tasks.sessionLabel(target) })}</span>
      </div>
      <div style={{ overflowY: 'auto', WebkitOverflowScrolling: 'touch' }}>
        {todo.length === 0 && <div style={{ padding: '16px', color: T.textMuted, fontSize: '0.84rem', textAlign: 'center' }}>{t('mobile.noTodoTasks')}</div>}
        {todo.map(item => (
          <button
            key={item.id} type="button" data-task-id={item.id}
            onClick={() => { tasks.assign(item, target); onClose(); }}
            style={{
              display: 'flex', alignItems: 'center', gap: '6px', width: '100%', minHeight: `${ROW_MIN_HEIGHT}px`, padding: '8px 12px',
              background: 'none', border: 'none', borderTop: `1px solid ${T.border}`, color: T.textPrimary, fontSize: '0.86rem', textAlign: 'left',
            }}
          >
            <span style={{ color: T.textMuted, fontFamily: T.fontMono, fontSize: T.fontCaption }}>{item.id}</span>
            <PriorityTag priority={item.priority} />
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.title}</span>
            {item.assignee && <span style={{ color: T.textMuted, fontSize: T.fontCaption, flexShrink: 0 }}>{t('mobile.handOver')}</span>}
          </button>
        ))}
      </div>
      <div style={{ padding: '8px 14px 0' }}>
        <button type="button" onClick={onCreate} style={{ ...sheetBtn(T, 'accent'), ...PLUS_ROW, width: '100%' }}><Icon name="plus" size={16} />{t('mobile.newTaskForSession')}</button>
      </div>
    </div>
  );
}

/**
 * @param {{tasks:object, activeSessions:object[], onClose:()=>void,
 *          onOpenSession?:(ref:{machineId:string, sessionId:string})=>void, taskId?:string,
 *          assignTarget?:{machineId:string, sessionId:string}|null, onAssignTargetDone?:()=>void}} props
 */
export default function MobileTasksSheet({ tasks, username, activeSessions, onClose, onOpenSession, taskId = null, assignTarget = null, onAssignTargetDone, rebalance }) {
  const T = useTheme();
  const t = useT();
  const [openId, setOpenId] = useState(taskId);   // 项目页直接打开一条的详情：退回时整个收起
  const closeTask = taskId ? onClose : () => setOpenId(null);
  const [view, setView] = useState(null);
  const tree = view === 'tree' || (view === null && tasks.list.some(task => task.parentId));
  const [editing, setEditing] = useState(false);
  const [creating, setCreating] = useState(null);          // null | { target?: {machineId, sessionId} }
  const [now] = useState(() => Date.now());   // 打开时的时刻；「待了多久」在这一屏里不必实时走
  const groups = useMemo(() => groupTasksByColumn(tasks.list), [tasks.list]);
  // 任务被 relay 清理掉了就回到列表，不留一个空页
  const task = openId ? tasks.list.find(item => item.id === openId) || null : null;
  const openTask = (id) => { setEditing(false); setOpenId(id); };
  // 正在显示的二级页（判断顺序同下面的 content）怎么退回上一级；列表页没有
  const leavePage = creating ? () => setCreating(null)
    : assignTarget ? onAssignTargetDone
      : task && editing ? () => setEditing(false)
        : task ? closeTask : null;
  useBackLayer(leavePage !== null, leavePage);

  let content;
  if (creating?.fanout) {
    content = <FanoutForm large tasks={tasks} activeSessions={activeSessions} onClose={() => setCreating(null)} />;
  } else if (creating) {
    content = (
      <TaskCreateForm
        large tasks={tasks} activeSessions={activeSessions} presetTarget={creating.target || null}
        onClose={() => setCreating(null)}
      />
    );
  } else if (assignTarget) {
    content = (
      <AssignToSession
        target={assignTarget} tasks={tasks} onClose={onAssignTargetDone}
        onCreate={() => { setCreating({ target: assignTarget }); onAssignTargetDone(); }}
      />
    );
  } else if (task && editing) {
    content = <MobileTaskEdit key={task.id} task={task} tasks={tasks} onClose={() => setEditing(false)} />;
  } else if (task) {
    content = (
      <TaskDetail
        key={task.id} task={task} tasks={tasks} username={username} activeSessions={activeSessions} now={now}
        onBack={closeTask} onEdit={() => setEditing(true)} onOpenSession={onOpenSession} onClose={onClose}
      />
    );
  } else if (tree) {
    content = <OrchestrationTree large tasks={tasks} visible={tasks.list} now={now} onOpen={openTask} onOpenSession={onOpenSession} />;
  } else {
    content = (
      <div role="region" aria-label={t('mobile.taskListAria')} style={{ overflowY: 'auto', WebkitOverflowScrolling: 'touch' }}>
        {tasks.list.length === 0 && <div style={{ padding: '24px 16px', color: T.textMuted, fontSize: '0.84rem', textAlign: 'center' }}>{t('mobile.noTasks')}</div>}
        {SECTIONS.filter(st => groups[st].length > 0).map(st => (
          <section key={st} data-status={st} aria-label={TASK_STATUS_LABEL[st]}>
            <div style={{ padding: '8px 12px 4px', fontSize: T.fontCaption, fontWeight: 700, color: T.textMuted, background: T.bgCard }}>
              {TASK_STATUS_LABEL[st]} {groups[st].length}
            </div>
            {groups[st].map(item => <TaskRow key={item.id} task={item} tasks={tasks} now={now} onOpen={openTask} />)}
          </section>
        ))}
      </div>
    );
  }

  // 二级页各有自己的一行标题和退出按钮，面板那一行就不再画
  const onList = !creating && !assignTarget && !task;
  return (
    <MobileSheetShell title={onList ? t('mobile.taskBoard') : null} subtitle={onList ? t('mobile.taskCount', { count: tasks.list.length }) : null} closeButton={onList} onClose={onClose}>
      {onList && (
        <div style={{ padding: '0 14px 8px', flexShrink: 0, display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          <button type="button" onClick={() => setCreating({})} style={{ ...sheetBtn(T, 'accent'), ...PLUS_ROW }}><Icon name="plus" size={16} />{t('mobile.newTask')}</button>
          <button type="button" style={sheetBtn(T)} onClick={() => setCreating({ fanout: true })}>{t('tasks.fanout')}</button>
          <button type="button" style={sheetBtn(T)} onClick={() => setView(tree ? 'columns' : 'tree')}>{t(tree ? 'tasks.columns' : 'tasks.tree')}</button>
        </div>
      )}
      {onList && rebalance}
      {content}
    </MobileSheetShell>
  );
}

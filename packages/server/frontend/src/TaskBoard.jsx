import { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { useTheme } from './theme';
import { shortMachineId } from './machine-name';
import {
  TASK_COLUMNS, TASK_STATUS_LABEL, groupTasksByColumn, filterTasks, filterOptions, canMoveTask, moveTargets, isWaitingForWorker,
  formatSince, eventSummary,
} from './tasks';
import { PriorityTag, SessionChip } from './TaskParts';
import { priorityColor, reviewerText } from './task-ui';
import TaskDrawer from './TaskDrawer';
import TaskCreateForm from './TaskCreateForm';
import OrchestrationTree from './OrchestrationTree';
import FanoutForm from './FanoutForm';
import { closeOnEscape } from './useDialogFocus';
import { useReturnFocus } from './useReturnFocus';
import { useT } from './i18n/react';
import { Icon } from './icons';

// 桌面版任务看板（docs/agent-tasks.md 6.1）。懒加载，外壳（绝对定位铺满内容区）在 Dashboard 里。
//
// 四列 Todo / In progress / In review / Done，已取消的折叠在 Done 下面。卡片可拖到别的列：只有人能做的迁移
// （tasks.js 的 canMoveTask）才放得下，发 update_task 带 ifVersion；relay 回 conflict 时卡片弹回（useTasks）。
// 拖拽用原生 HTML5 拖放：看板没有滚动手势要让，用不着 dnd-kit 的传感器那一套。

const SELECT_STYLE = (T) => ({
  padding: '3px 6px', background: T.bgBase, border: `1px solid ${T.border}`, borderRadius: T.radiusSm,
  color: T.textPrimary, fontSize: T.fontCaption, fontFamily: T.fontSans,
});

const TaskCard = memo(function TaskCard({ task, assignee, assigneeLabel, reviewer, now, dragging, onOpen, onOpenSession, onDragStart, onDragEnd }) {
  const T = useTheme();
  const t = useT();
  const draggable = moveTargets(task).length > 0;
  return (
    <div
      role="button"
      tabIndex={0}
      className="task-card"
      data-task-id={task.id}
      data-pending={task.pending ? 'true' : undefined}
      draggable={draggable}
      onDragStart={(e) => {
        e.dataTransfer?.setData('text/plain', task.id);
        if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
        onDragStart(task.id);
      }}
      onDragEnd={onDragEnd}
      onClick={() => onOpen(task.id)}
      onKeyDown={(e) => {
        if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onOpen(task.id); }
      }}
      style={{
        background: T.bgCard, border: `1px solid ${T.border}`, borderLeft: `3px solid ${priorityColor(T, task.priority)}`,
        borderRadius: T.radiusSm, padding: '7px 8px', marginBottom: '6px', cursor: 'pointer',
        display: 'flex', flexDirection: 'column', gap: '4px', fontSize: T.fontCaption,
        opacity: dragging ? 0.4 : task.pending ? 0.7 : 1,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
        <span style={{ color: T.textMuted, fontFamily: T.fontMono, flexShrink: 0 }}>{task.id}</span>
        <PriorityTag priority={task.priority} />
        <span className="task-title" style={{ flex: 1, minWidth: 0, color: T.textPrimary, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{task.title}</span>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0 }}>
        {task.assignee
          ? <SessionChip target={task.assignee} session={assignee} label={assigneeLabel} onOpenSession={onOpenSession} />
          : isWaitingForWorker(task)
            ? <span className="task-waiting" style={{ color: T.warning }}>{t('tasks.waitingForWorker')}</span>
            : <span style={{ color: T.textMuted }}>{t('tasks.unassigned')}</span>}
        <span style={{ flex: 1 }} />
        {task.statusSince && <span className="task-since" title={t('tasks.timeInColumn')} style={{ color: T.textMuted, flexShrink: 0 }}>{formatSince(task.statusSince, now)}</span>}
      </div>
      {reviewer && <div className="task-reviewer" style={{ color: T.textMuted }}>{t('tasks.cardReviewer', { reviewer })}</div>}
      {task.lastEvent && (
        <div className="task-last-event" style={{ color: T.textMuted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {eventSummary(task.lastEvent)}
        </div>
      )}
    </div>
  );
});

function Column({ column, list, canceled, draggedTask, onDropTask, children }) {
  const T = useTheme();
  const t = useT();
  const [over, setOver] = useState(false);
  const [showCanceled, setShowCanceled] = useState(false);
  const legal = !!draggedTask && canMoveTask(draggedTask, column.status);
  return (
    <section
      aria-label={TASK_STATUS_LABEL[column.status]}
      data-column={column.status}
      onDragOver={(e) => { if (legal) { e.preventDefault(); setOver(true); } }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { e.preventDefault(); setOver(false); if (legal) onDropTask(draggedTask, column.status); }}
      style={{
        flex: '1 1 0', minWidth: '210px', display: 'flex', flexDirection: 'column', minHeight: 0,
        background: over ? T.accentDim : T.bgPanel, borderRadius: T.radiusMd,
        border: legal ? `1px dashed ${T.borderAccent}` : '1px solid transparent',
        opacity: draggedTask && !legal && draggedTask.status !== column.status ? 0.5 : 1,
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '8px 10px', borderBottom: `1px solid ${T.border}` }}>
        <span style={{ fontSize: T.fontCaption, fontWeight: 700, color: T.textPrimary }}>{TASK_STATUS_LABEL[column.status]}</span>
        <span className="column-count" style={{ fontSize: T.fontCaption, color: T.textMuted }}>{list.length}</span>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '8px' }}>
        {children(list)}
        {canceled && canceled.length > 0 && (
          <div style={{ marginTop: '6px' }}>
            <button
              type="button" aria-expanded={showCanceled} onClick={() => setShowCanceled(v => !v)}
              style={{ background: 'none', border: 'none', color: T.textMuted, cursor: 'pointer', fontSize: T.fontCaption, padding: '2px 0', display: 'inline-flex', alignItems: 'center', gap: '3px' }}
            ><Icon name={showCanceled ? 'chevron-down' : 'chevron-right'} size={12} />{t('tasks.canceledToggle', { count: canceled.length })}</button>
            {showCanceled && <div className="task-canceled-list">{children(canceled)}</div>}
          </div>
        )}
      </div>
    </section>
  );
}

/** 右键「派任务给它…」：挑一个待办任务派过去，或新建一个直接派给它。 */
function AssignToSessionDialog({ target, tasks, onCreate, onClose }) {
  const T = useTheme();
  const t = useT();
  const todo = useMemo(() => groupTasksByColumn(tasks.list).todo, [tasks.list]);
  const ref = useReturnFocus();
  useEffect(() => { ref.current.focus({ preventScroll: true }); }, [ref]);
  return (
    <div ref={ref} tabIndex={-1} onKeyDown={closeOnEscape(onClose)} role="dialog" aria-label={t('tasks.assignDialogLabel')} style={{
      outline: 'none',
      position: 'absolute', top: '48px', left: '50%', transform: 'translateX(-50%)', zIndex: 40,
      width: 'min(420px, calc(100% - 24px))', maxHeight: '70%', display: 'flex', flexDirection: 'column',
      background: T.material, backdropFilter: 'blur(16px)', border: `1px solid ${T.border}`, borderRadius: T.radiusMd, boxShadow: T.shadow,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', padding: '10px 12px', borderBottom: `1px solid ${T.border}` }}>
        <span style={{ flex: 1, fontSize: '0.82rem', fontWeight: 600 }}>{t('tasks.assignDialogTitle', { session: tasks.sessionLabel(target) })}</span>
        <button type="button" aria-label={t('common.close')} title={t('common.close')} onClick={onClose} style={{ background: 'none', border: 'none', color: T.textMuted, cursor: 'pointer', display: 'inline-flex', padding: '2px' }}><Icon name="close" size={14} /></button>
      </div>
      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '6px 8px' }}>
        {todo.length === 0 && <div style={{ color: T.textMuted, fontSize: T.fontCaption, padding: '8px 4px' }}>{t('tasks.noTodoTasks')}</div>}
        {todo.map(task => (
          <button
            key={task.id} type="button" data-task-id={task.id}
            onClick={() => { tasks.assign(task, target); onClose(); }}
            style={{
              display: 'flex', alignItems: 'center', gap: '6px', width: '100%', padding: '6px', marginBottom: '4px',
              background: 'none', border: `1px solid ${T.border}`, borderRadius: T.radiusSm, cursor: 'pointer',
              color: T.textPrimary, fontSize: T.fontCaption, textAlign: 'left',
            }}
          >
            <span style={{ color: T.textMuted, fontFamily: T.fontMono }}>{task.id}</span>
            <PriorityTag priority={task.priority} />
            <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{task.title}</span>
            {task.assignee && <span style={{ color: T.textMuted, fontSize: T.fontCaption }}>{t('tasks.handoverTag')}</span>}
          </button>
        ))}
      </div>
      <div style={{ padding: '8px 12px', borderTop: `1px solid ${T.border}` }}>
        <button type="button" onClick={onCreate} style={{
          background: T.accentDim, border: `1px solid ${T.borderAccent}`, color: T.accent, borderRadius: T.radiusPill,
          cursor: 'pointer', padding: '4px 12px', fontSize: T.fontCaption, fontWeight: 600,
          display: 'inline-flex', alignItems: 'center', gap: '4px',
        }}><Icon name="plus" size={13} />{t('tasks.newTaskForSession')}</button>
      </div>
    </div>
  );
}

/**
 * @param {{
 *   tasks: object, username: string, activeSessions: object[],
 *   onOpenSession: (ref: object) => void,
 *   openTaskId: string|null, onOpenTask: (id: string|null) => void,
 *   assignTarget: {machineId:string, sessionId:string}|null, onAssignTargetDone: () => void,
 * }} props
 */
export default function TaskBoard({ tasks, username, activeSessions, onOpenSession, openTaskId, onOpenTask, assignTarget, onAssignTargetDone, rebalance }) {
  const T = useTheme();
  const t = useT();
  const [filter, setFilter] = useState({ machineId: '', agent: '', mine: false });
  const [creating, setCreating] = useState(null);           // null | { target?: {machineId, sessionId} }
  const [draggedId, setDraggedId] = useState(null);
  const [view, setView] = useState(null);
  const tree = view === 'tree' || (view === null && tasks.list.some(task => task.parentId));
  const endDrag = useCallback(() => setDraggedId(null), []);
  const [now, setNow] = useState(() => Date.now());

  // 「在当前列待了多久」按分钟走：每分钟重画一次就够
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const options = useMemo(() => filterOptions(tasks.list), [tasks.list]);
  const shown = useMemo(() => filterTasks(tasks.list, { ...filter, username }), [tasks.list, filter, username]);
  const groups = useMemo(() => groupTasksByColumn(shown), [shown]);
  const draggedTask = draggedId ? tasks.list.find(x => x.id === draggedId) || null : null;
  const openTask = openTaskId ? tasks.list.find(x => x.id === openTaskId) || null : null;

  const renderCards = (list) => list.map(task => (
    <TaskCard
      key={task.id} task={task} now={now} dragging={draggedId === task.id}
      assignee={task.assignee && tasks.findSession(task.assignee)}
      assigneeLabel={task.assignee && tasks.sessionLabel(task.assignee)} reviewer={reviewerText(task, tasks)}
      onOpen={onOpenTask} onOpenSession={onOpenSession}
      onDragStart={setDraggedId} onDragEnd={endDrag}
    />
  ));

  return (
    <div role="region" aria-label={t('tasks.boardTitle')} style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column', position: 'relative', background: T.bgBase }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', padding: '8px 12px', borderBottom: `1px solid ${T.border}`, background: T.bgPanel }}>
        <span style={{ fontSize: '0.82rem', fontWeight: 700 }}>{t('tasks.boardTitle')}</span>
        <button
          type="button" onClick={() => setCreating({})}
          style={{
            background: T.accentFill, border: 'none', color: T.onAccent, borderRadius: T.radiusPill, cursor: 'pointer',
            padding: '4px 12px', fontSize: T.fontCaption, fontWeight: 600, fontFamily: T.fontSans,
            display: 'inline-flex', alignItems: 'center', gap: '4px',
          }}
        ><Icon name="plus" size={13} />{t('tasks.newTaskButton')}</button>
        <button type="button" style={SELECT_STYLE(T)} onClick={() => setCreating({ fanout: true })}>{t('tasks.fanout')}</button>
        <button type="button" style={SELECT_STYLE(T)} onClick={() => setView(tree ? 'columns' : 'tree')}>{t(tree ? 'tasks.columns' : 'tasks.tree')}</button>
        <span style={{ flex: 1 }} />
        <select aria-label={t('tasks.filterByMachine')} value={filter.machineId} onChange={e => setFilter(f => ({ ...f, machineId: e.target.value }))} style={SELECT_STYLE(T)}>
          <option value="">{t('tasks.allMachines')}</option>
          {options.machines.map(m => <option key={m} value={m}>{shortMachineId(m)}</option>)}
        </select>
        <select aria-label={t('tasks.filterByAgent')} value={filter.agent} onChange={e => setFilter(f => ({ ...f, agent: e.target.value }))} style={SELECT_STYLE(T)}>
          <option value="">{t('tasks.allAgents')}</option>
          {options.agents.map(a => <option key={a} value={a}>{a}</option>)}
        </select>
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', fontSize: T.fontCaption, color: T.textSecondary, cursor: 'pointer' }}>
          <input type="checkbox" aria-label={t('tasks.onlyMineLabel')} checked={filter.mine} onChange={e => setFilter(f => ({ ...f, mine: e.target.checked }))} />
          {t('tasks.onlyMine')}
        </label>
      </div>

      {rebalance}
      {tree ? <OrchestrationTree tasks={tasks} visible={shown} now={now} onOpen={onOpenTask} onOpenSession={onOpenSession} /> :
      <div style={{ flex: 1, minHeight: 0, display: 'flex', gap: '10px', padding: '10px 12px', overflowX: 'auto' }}>
        {TASK_COLUMNS.map(col => (
          <Column
            key={col.status} column={col} list={groups[col.status]}
            canceled={col.status === 'done' ? groups.canceled : null}
            draggedTask={draggedTask}
            onDropTask={(task, status) => { setDraggedId(null); tasks.move(task, status); }}
          >{renderCards}</Column>
        ))}
      </div>}

      {openTask && (
        <div style={{
          position: 'absolute', top: 0, right: 0, bottom: 0, zIndex: 30, width: 'min(460px, 100%)',
          display: 'flex', flexDirection: 'column', background: T.bgPanel, borderLeft: `1px solid ${T.border}`,
          boxShadow: T.shadow,
        }}>
          <TaskDrawer
            key={openTask.id}
            task={openTask} tasks={tasks} username={username} activeSessions={activeSessions} now={now}
            onOpenSession={onOpenSession} onClose={() => onOpenTask(null)}
          />
        </div>
      )}

      {assignTarget && !creating && (
        <AssignToSessionDialog
          target={assignTarget} tasks={tasks} onClose={onAssignTargetDone}
          onCreate={() => { setCreating({ target: assignTarget }); onAssignTargetDone(); }}
        />
      )}

      {creating?.fanout && <FanoutForm tasks={tasks} activeSessions={activeSessions} onClose={() => setCreating(null)} />}
      {creating && !creating.fanout && (
        <TaskCreateForm
          tasks={tasks} activeSessions={activeSessions} presetTarget={creating.target || null}
          onClose={() => setCreating(null)}
        />
      )}
    </div>
  );
}

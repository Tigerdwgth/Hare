import { useEffect } from 'react';
import { useTheme } from './theme';
import { TASK_STATUS_LABEL, formatEventTime, requirementsText } from './tasks';
import { PriorityTag, SessionChip, TaskTimeline, TaskStatusActions, TaskAssignActions } from './TaskParts';
import { reviewerText } from './task-ui';

// 看板右侧的任务抽屉（docs/agent-tasks.md 6.1）：正文、事件时间线、操作。
// 打开时发 get_task 拿全部事件（看板列表里的是不带 events 的摘要）。

function MetaRow({ label, children }) {
  const T = useTheme();
  return (
    <div style={{ display: 'flex', gap: '8px', fontSize: '0.72rem', minWidth: 0 }}>
      <span style={{ color: T.textMuted, width: '52px', flexShrink: 0 }}>{label}</span>
      <span style={{ color: T.textSecondary, minWidth: 0, flex: 1, overflow: 'hidden' }}>{children}</span>
    </div>
  );
}

/**
 * @param {{task:object, tasks:object, activeSessions:object[], now:number,
 *          onOpenSession:(ref:object)=>void, onClose:()=>void}} props
 */
// 换一个任务时由调用方按 task.id 重挂（key），展开中的指派下拉随之收起。
export default function TaskDrawer({ task, tasks, activeSessions, now, onOpenSession, onClose }) {
  const T = useTheme();
  const { getTask } = tasks;

  useEffect(() => { getTask(task.id); }, [task.id, getTask]);
  useEffect(() => {
    const onKey = (e) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const reviewer = reviewerText(task, tasks);
  const req = requirementsText(task.requirements);

  return (
    <div role="dialog" aria-label={`任务 ${task.id}`} className="hare-fade" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '10px 12px', borderBottom: `1px solid ${T.border}` }}>
        <span style={{ fontFamily: T.fontMono, color: T.textMuted, fontSize: '0.76rem' }}>{task.id}</span>
        <PriorityTag priority={task.priority} />
        <span className="task-status" style={{ fontSize: '0.7rem', color: T.accent }}>{TASK_STATUS_LABEL[task.status]}</span>
        <span style={{ flex: 1 }} />
        <button type="button" onClick={onClose} title="关闭（Esc）" aria-label="关闭任务抽屉" style={{ background: 'none', border: 'none', color: T.textMuted, cursor: 'pointer', fontSize: '0.85rem' }}>✕</button>
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
        <div style={{ fontSize: '0.9rem', fontWeight: 700, color: T.textPrimary, wordBreak: 'break-word' }}>{task.title}</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
          <MetaRow label="认领者">
            {task.assignee ? <SessionChip target={task.assignee} tasks={tasks} onOpenSession={onOpenSession} />
              : task.auto ? <span style={{ color: T.warning }}>自动派 · 等空闲 worker</span> : '未指派'}
          </MetaRow>
          <MetaRow label="审核">{reviewer || '不需要'}</MetaRow>
          {req && <MetaRow label="要求">{req}</MetaRow>}
          <MetaRow label="创建">{task.createdBy?.user || task.owner} · {formatEventTime(task.createdAt, now)}</MetaRow>
        </div>

        {task.body && (
          <div className="task-body" style={{ fontSize: '0.78rem', color: T.textPrimary, whiteSpace: 'pre-wrap', wordBreak: 'break-word', background: T.bgCard, border: `1px solid ${T.border}`, borderRadius: T.radiusSm, padding: '8px' }}>{task.body}</div>
        )}
        {task.result && (
          <div>
            <div style={{ fontSize: '0.7rem', color: T.textMuted, marginBottom: '3px' }}>结论</div>
            <div className="task-result" style={{ fontSize: '0.78rem', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{task.result}</div>
          </div>
        )}

        <div aria-label="任务操作" style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <TaskAssignActions task={task} tasks={tasks} activeSessions={activeSessions} />
          <TaskStatusActions task={task} tasks={tasks} showReopen />
        </div>

        <div>
          <div style={{ fontSize: '0.7rem', color: T.textMuted, marginBottom: '3px' }}>时间线</div>
          <TaskTimeline task={task} now={now} />
        </div>
      </div>
    </div>
  );
}

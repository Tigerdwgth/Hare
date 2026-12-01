import { useEffect } from 'react';
import { useTheme } from './theme';
import { taskStatusLabel, formatEventTime, requirementsText } from './tasks';
import { PriorityTag, SessionChip, TaskTimeline, TaskStatusActions, TaskAssignActions } from './TaskParts';
import { reviewerText } from './task-ui';
import { useT } from './i18n/react';
import { Icon } from './icons';
import { RelationEditor } from './TaskRelations';

// 看板右侧的任务抽屉（docs/agent-tasks.md 6.1）：正文、事件时间线、操作。
// 打开时发 get_task 拿全部事件（看板列表里的是不带 events 的摘要）。

function MetaRow({ label, children }) {
  const T = useTheme();
  return (
    <div style={{ display: 'flex', gap: '8px', fontSize: '0.72rem', minWidth: 0 }}>
      <span style={{ color: T.textMuted, minWidth: '52px', flexShrink: 0, whiteSpace: 'nowrap' }}>{label}</span>
      <span style={{ color: T.textSecondary, minWidth: 0, flex: 1, overflow: 'hidden' }}>{children}</span>
    </div>
  );
}

/**
 * @param {{task:object, tasks:object, username:string, activeSessions:object[], now:number,
 *          onOpenSession:(ref:object)=>void, onClose:()=>void}} props
 */
// 换一个任务时由调用方按 task.id 重挂（key），展开中的指派下拉随之收起。
export default function TaskDrawer({ task, tasks, username, activeSessions, now, onOpenSession, onClose }) {
  const T = useTheme();
  const t = useT();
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
    <div role="dialog" aria-label={t('tasks.drawerLabel', { id: task.id })} className="hare-fade" style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: '6px', padding: '10px 12px', borderBottom: `1px solid ${T.border}` }}>
        <span style={{ fontFamily: T.fontMono, color: T.textMuted, fontSize: '0.76rem' }}>{task.id}</span>
        <PriorityTag priority={task.priority} />
        <span className="task-status" style={{ fontSize: '0.7rem', color: T.accent }}>{taskStatusLabel(task.status)}</span>
        <span style={{ flex: 1 }} />
        <button type="button" onClick={onClose} title={t('tasks.closeEsc')} aria-label={t('tasks.closeDrawer')} style={{ background: 'none', border: 'none', color: T.textMuted, cursor: 'pointer', display: 'inline-flex', padding: '2px' }}><Icon name="close" size={15} /></button>
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '10px' }}>
        <div style={{ fontSize: '0.9rem', fontWeight: 700, color: T.textPrimary, wordBreak: 'break-word' }}>{task.title}</div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
          <MetaRow label={t('tasks.metaAssignee')}>
            {task.assignee ? <SessionChip target={task.assignee} session={tasks.findSession(task.assignee)} label={tasks.sessionLabel(task.assignee)} onOpenSession={onOpenSession} />
              : task.auto ? <span style={{ color: T.warning }}>{t('tasks.autoWaiting')}</span> : t('tasks.unassigned')}
          </MetaRow>
          <MetaRow label={t('tasks.metaReviewer')}>{reviewer || t('tasks.reviewNotNeeded')}</MetaRow>
          {req && <MetaRow label={t('tasks.metaRequirements')}>{req}</MetaRow>}
          <MetaRow label={t('tasks.metaCreated')}>{task.createdBy?.user || task.owner} · {formatEventTime(task.createdAt, now)}</MetaRow>
        </div>

        {task.body && (
          <div className="task-body" style={{ fontSize: '0.78rem', color: T.textPrimary, whiteSpace: 'pre-wrap', wordBreak: 'break-word', background: T.bgCard, border: `1px solid ${T.border}`, borderRadius: T.radiusSm, padding: '8px' }}>{task.body}</div>
        )}
        {task.result && (
          <div>
            <div style={{ fontSize: '0.7rem', color: T.textMuted, marginBottom: '3px' }}>{t('tasks.result')}</div>
            <div className="task-result" style={{ fontSize: '0.78rem', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{task.result}</div>
          </div>
        )}

        <div aria-label={t('tasks.actionsLabel')} style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
          <RelationEditor task={task} tasks={tasks} />
          <TaskAssignActions task={task} tasks={tasks} username={username} activeSessions={activeSessions} />
          <TaskStatusActions task={task} tasks={tasks} showReopen />
        </div>

        <div>
          <div style={{ fontSize: '0.7rem', color: T.textMuted, marginBottom: '3px' }}>{t('tasks.timeline')}</div>
          <TaskTimeline task={task} now={now} />
        </div>
      </div>
    </div>
  );
}

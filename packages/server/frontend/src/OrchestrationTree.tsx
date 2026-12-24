import { useMemo, useState } from 'react';
import { Icon } from './icons';
import { useT } from './i18n/react';
import { SessionChip, PriorityTag } from './TaskParts';
import { compareTasks, taskStatusLabel } from './tasks';
import { formatDuration, formatRelativeTime } from './i18n';
import { useTheme } from './theme';

export interface SessionRef { machineId: string; sessionId: string }
export interface BoardTask {
  id: string; title: string; status: string; owner: string; priority: string;
  parentId: string | null; blockedBy: string[]; createdBy: { user: string; ref?: SessionRef };
  progress: { done: number; total: number }; latestReport: string | null; result: string | null;
  assignee: SessionRef | null; createdAt: number; doneAt: number | null;
}
interface Props {
  tasks: { list: BoardTask[]; sessionLabel(ref: SessionRef): string; findSession(ref: SessionRef): object | null };
  visible: BoardTask[]; now: number; onOpen: (id: string) => void;
  onOpenSession: (ref: SessionRef) => void; large?: boolean;
}

export default function OrchestrationTree({ tasks, visible, now, onOpen, onOpenSession, large = false }: Props) {
  const T = useTheme();
  const t = useT();
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const [focus, setFocus] = useState<string | null>(null);
  const { byId, children } = useMemo(() => {
    const byId = new Map(tasks.list.map(task => [task.id, task]));
    const children = new Map<string, BoardTask[]>();
    for (const task of [...tasks.list].sort(compareTasks)) {
      const parent = task.parentId && byId.has(task.parentId) ? task.parentId : '';
      const siblings = children.get(parent);
      if (siblings) siblings.push(task);
      else children.set(parent, [task]);
    }
    return { byId, children };
  }, [tasks.list]);
  // Keep the ancestors of filter matches so the relationship is still visible.
  const shown = new Set<string>();
  for (let task of visible) {
    while (task && !shown.has(task.id)) {
      shown.add(task.id);
      if (!task.parentId || !byId.has(task.parentId)) break;
      task = byId.get(task.parentId)!;
    }
  }
  const root = focus ? byId.get(focus) : undefined;
  const coordinator = root && (root.assignee ?? root.createdBy.ref);
  const button = { background: 'none', border: 0, cursor: 'pointer', fontFamily: T.fontSans, color: T.accent,
    fontSize: T.fontCaption, minHeight: T.controlSize, padding: '4px 8px' };
  const toggle = (id: string) => setCollapsed(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  function branch(task: BoardTask, depth: number): React.ReactNode {
    if (!root && !shown.has(task.id)) return null;
    const nested = children.get(task.id);
    const blockers = task.blockedBy?.filter(id => byId.get(id)?.status !== 'done');
    const report = task.latestReport || task.result;
    const expanded = !collapsed.has(task.id);
    return <li key={task.id} data-tree-task={task.id} style={{ listStyle: 'none', marginLeft: depth ? (large ? 9 : 20) : 0,
      paddingLeft: depth ? 8 : 0, borderLeft: depth ? `1px solid ${T.borderAccent}` : undefined }}>
      <div style={{ padding: large ? '5px 2px' : '7px 8px', borderBottom: `1px solid ${T.border}`, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 3 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          {nested && <button type="button" style={button} aria-expanded={expanded} aria-label={t('tasks.toggleChildren', { id: task.id })}
            onClick={() => toggle(task.id)}><Icon name={expanded ? 'chevron-down' : 'chevron-right'} size={14} /></button>}
          <button type="button" data-open-task onClick={() => onOpen(task.id)} style={{ ...button, textAlign: 'start',
            color: T.textPrimary, fontWeight: 600, overflowWrap: 'anywhere' }}>
            <span style={{ color: T.textMuted, fontFamily: T.fontMono, fontWeight: 400 }}>{task.id} </span>{task.title}
          </button>
          <PriorityTag priority={task.priority} />
          <span style={{ color: task.status === 'done' ? T.success : T.accent }}>{taskStatusLabel(task.status)}</span>
          {nested && <span>{t('tasks.childrenDone', task.progress)}</span>}
          {nested && !root && <button type="button" style={button} onClick={() => setFocus(task.id)}>{t('tasks.openOrchestration')}</button>}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '3px 12px', color: T.textMuted }}>
          {task.assignee ? <SessionChip target={task.assignee} session={tasks.findSession(task.assignee)}
            label={tasks.sessionLabel(task.assignee)} onOpenSession={onOpenSession} /> : t('tasks.unassigned')}
          <span>{task.status === 'todo' ? t('tasks.createdAgo', { when: formatRelativeTime(task.createdAt, { now }) }) : t('tasks.elapsed', { time: formatDuration((task.doneAt ?? now) - task.createdAt, { withSeconds: true }) })}</span>
          {!!blockers?.length && <span style={{ color: T.warning }}>{t('tasks.blockedBy', { ids: blockers.join(t('common.listSeparator')) })}</span>}
        </div>
        {report && <div style={{ color: T.textSecondary, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{t('tasks.latestReport', { report })}</div>}
      </div>
      {nested && expanded && <ul style={{ padding: 0, margin: 0 }}>{nested.map(child => branch(child, depth + 1))}</ul>}
    </li>;
  }

  return <section aria-label={t(root ? 'tasks.orchestrationDetail' : 'tasks.tree')} style={{ flex: 1, minHeight: 0, overflowY: 'auto',
    padding: large ? '2px 12px 12px' : '10px 18px', fontSize: large ? '0.78rem' : T.fontCaption, color: T.textSecondary }}>
    {root && <header style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8, paddingBottom: 8 }}>
      <button type="button" style={button} onClick={() => setFocus(null)}>{t('common.back')}</button>
      <strong style={{ color: T.textPrimary }}>{t('tasks.orchestrationDetail')}</strong>
      <span>{t('tasks.coordinator')}</span>
      {coordinator ? <SessionChip target={coordinator} session={tasks.findSession(coordinator)}
        label={tasks.sessionLabel(coordinator)} onOpenSession={onOpenSession} /> : root.createdBy.user}
    </header>}
    <ul style={{ padding: 0, margin: 0 }}>{root ? branch(root, 0) : children.get('')?.map(task => branch(task, 0))}</ul>
  </section>;
}

import { useEffect, useRef, useState } from 'react';
import { useConfirm } from '../useConfirm';
import type { MenuItem } from './parts';
import { usePage, type PageValue, type TasksApi } from './page-context';
import { keyOf, type Session, type Task } from './waiting';

type Names = Pick<PageValue, 'p' | 'isGone' | 'liveOf' | 'nameOf'>;

/** What else closing this one task does, or does not do. */
function closeNotes(task: Task, tasks: TasksApi, { p, isGone, liveOf, nameOf }: Names): string[] {
  const { assignee, createdBy: { ref } } = task, parent = tasks.list.find(other => other.id === task.parentId);
  const informed = ref && !isGone(ref);
  return [
    ...(informed ? [p('closeNotice')] : []),
    ...(task.status === 'in_progress' && assignee && liveOf(assignee) && !(informed && keyOf(ref) === keyOf(assignee)) ? [p('closeWorker', { name: nameOf(assignee) })] : []),
    ...(parent && parent.status !== 'done' && parent.status !== 'canceled' ? [p('closePart', { title: parent.title })] : []),
  ];
}

/** Ask once, say what closing does, then close. The list shrinks as the relay confirms each one. */
export function useCloseTasks(tasks: TasksApi, names: Names) {
  const { p, isGone } = names;
  const confirm = useConfirm();
  const [closing, setClosing] = useState<string[]>([]);
  const sent = useRef<string | null>(null);
  // One at a time, each with the version of the latest render: closing a part raises the version of its parent.
  const next = tasks.list.find(task => task.id === closing[0]);
  useEffect(() => {
    if (!closing.length || sent.current === closing[0]) return;
    const id = closing[0], drop = () => { sent.current = null; setClosing(ids => ids.filter(other => other !== id)); };
    sent.current = id;
    if (!next) drop();
    else if (!tasks.update(next, { status: 'canceled' }, { kind: p('closeConfirm'), onDone: drop, onFail: drop })) {
      sent.current = null;
      setClosing([]);   // not connected; useTasks has said so
    }
  }, [closing, next, tasks, p]);
  function close(list: Task[]) {
    const noticed = list.filter(task => task.createdBy.ref && !isGone(task.createdBy.ref)).length;
    const notes = list.length === 1 ? closeNotes(list[0], tasks, names) : noticed ? [p('closeNoticeMany', { count: noticed })] : [];
    confirm({
      title: list.length > 1 ? p('closeTitleMany', { count: list.length }) : p('closeTitle', { title: list[0].title }),
      message: [p('closeMessage'), ...notes].join('\n'), confirmLabel: p('closeConfirm'),
      onConfirm: () => setClosing(ids => [...new Set([...ids, ...list.map(task => task.id)])]),
    });
  }
  return { closing, close };
}

/** What a row can do with its task; the rows and their menus share these. */
export function useTaskActions() {
  const { p, source: { tasks }, show, close, liveOf } = usePage();
  const give = (task: Task) => show({
    kind: 'pick-session', title: p('giveTitle', { title: task.title }), onPick: ref => { tasks.assign(task, ref); },
  });
  const menu = (task: Task, session?: Session): MenuItem[] => {
    const worker = session ?? liveOf(task.assignee) ?? task.assignee ?? undefined;
    const open = task.status !== 'done' && task.status !== 'canceled';
    return [
      { label: p('detail'), icon: 'file-text', onClick: () => show({ kind: 'detail', taskId: task.id }) },
      { label: p('exchange'), icon: 'mail', onClick: () => show({ kind: 'exchange', title: task.title, session: worker, task }) },
      ...(open && task.status !== 'in_review' ? [{ label: p('giveTo'), icon: 'arrow-right', onClick: () => give(task) } as const] : []),
      { label: p('moveTo'), icon: 'folder-open', onClick: () => show({
        kind: 'pick-folder', title: p('moveTo'), onPick: folderId => { tasks.update(task, { folderId }); },
      }) },
      ...(open ? [{ label: p('close'), icon: 'x-circle', danger: true, onClick: () => close([task]) } as const] : []),
    ];
  };
  return { give, menu, tasks };
}

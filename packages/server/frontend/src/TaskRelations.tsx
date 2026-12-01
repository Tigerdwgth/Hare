import { useState } from 'react';
import type { BoardTask } from './OrchestrationTree';
import { useT } from './i18n/react';
import { useTheme } from './theme';
import { taskFormStyles } from './task-ui';

interface Links { parentId: string | null; blockedBy: string[] }
interface Props { list: BoardTask[]; links: Links; set(patch: Partial<Links>): void; large?: boolean }

export function RelationFields({ list, links, set, large = false }: Props) {
  const t = useT();
  const { input, label } = taskFormStyles(useTheme(), large);
  const options = list.map(task => <option key={task.id} value={task.id}>{task.id} · {task.title}</option>);
  return <>
    <label style={label}>{t('tasks.parentTask')}
      <select style={input} value={links.parentId ?? ''} onChange={e => set({ parentId: e.target.value || null })}>
        <option value="">{t('common.none')}</option>{options}
      </select>
    </label>
    <label style={label}>{t('tasks.dependencies')}
      <select style={input} multiple size={Math.min(3, list.length) || 1} value={links.blockedBy}
        onChange={e => set({ blockedBy: Array.from(e.target.selectedOptions, o => o.value) })}>{options}</select>
    </label>
  </>;
}

export function RelationEditor({ task, tasks, large = false }: {
  task: BoardTask & { version: number }; tasks: { list: BoardTask[]; update(task: { id: string; version: number }, patch: object, callbacks: object): string | null }; large?: boolean;
}) {
  const T = useTheme();
  const t = useT();
  const [draft, setDraft] = useState<Links | null>(null);
  const [version, setVersion] = useState(task.version);
  const [busy, setBusy] = useState(false);
  const links = { parentId: task.parentId ?? null, blockedBy: task.blockedBy ?? [] };
  const button = { border: `1px solid ${T.border}`, borderRadius: T.radiusSm, color: T.textSecondary, background: T.bgCard,
    padding: '4px 8px', cursor: 'pointer', minHeight: large ? 44 : 28 };
  if (!draft) return <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
    {links.parentId && <span>{t('tasks.parentTask')} {links.parentId}</span>}
    {links.blockedBy.length > 0 && <span>{t('tasks.dependencies')} {links.blockedBy.join(t('common.listSeparator'))}</span>}
    <button type="button" style={button} onClick={() => { setVersion(task.version); setDraft(links); }}>{t('tasks.editRelations')}</button>
  </div>;
  return <div style={{ display: 'grid', gap: 5 }}>
    <RelationFields large={large} list={tasks.list.filter(item => item.id !== task.id)} links={draft} set={patch => setDraft({ ...draft, ...patch })} />
    <div style={{ display: 'flex', gap: 5 }}>
      <button type="button" style={button} onClick={() => setDraft(null)}>{t('common.cancel')}</button>
      <button type="button" style={button} disabled={busy} onClick={() => {
        if (tasks.update({ id: task.id, version }, draft, {
          onDone: () => { setBusy(false); setDraft(null); },
          onFail: (error: { code: string }, current?: { version: number }) => {
            setBusy(false);
            if (error.code === 'conflict' && current) setVersion(current.version);
          },
        })) setBusy(true);
      }}>{t('common.save')}</button>
    </div>
  </div>;
}


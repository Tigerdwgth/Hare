import type { FolderPanelData } from './FolderProjectPanel';
import { useT } from './i18n/react';

export function TodoBadge({ panel }: { panel?: FolderPanelData }) {
  const t = useT();
  if (!panel) return null;
  const count = panel.todos.filter(row => row.completedAt === null).length;
  return count ? <span data-todo-badge aria-label={t('project.pending', { count })} title={t('project.pending', { count })} style={{ flexShrink: 0, borderRadius: 8, padding: '1px 5px', color: '#539a75', background: '#539a7522', fontSize: 11 }}>{count}</span> : null;
}

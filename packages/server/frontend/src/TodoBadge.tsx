import type { FolderPanelData } from './FolderProjectPanel';
import { useT } from './i18n/react';
import { useTheme } from './theme';

export function TodoBadge({ panel }: { panel?: FolderPanelData }) {
  const t = useT(), T = useTheme();
  if (!panel) return null;
  const count = panel.todos.filter(row => row.completedAt === null).length;
  return count ? <span data-todo-badge aria-label={t('project.pending', { count })} title={t('project.pending', { count })} style={{ flexShrink: 0, borderRadius: T.radiusPill, padding: '1px 6px', color: T.success, background: T.successDim, fontSize: T.fontCaption }}>{count}</span> : null;
}

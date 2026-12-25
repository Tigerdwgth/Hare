import type { ComponentProps } from 'react';
import type { FolderPanelData } from './FolderProjectPanel';
import { FolderStatus } from './FolderStatus';
import { TodoBadge } from './TodoBadge';
import { useT } from './i18n/react';
import { Icon } from './icons';
import { useTheme } from './theme';

/** How many things wait for the user in a project. */
export function WaitingCount({ count }: { count: number }) {
  const T = useTheme(), t = useT();
  if (!count) return null;
  const label = t('project.waiting', { count });
  return <span data-waiting={count} role="img" aria-label={label} title={label} style={{
    flexShrink: 0, minWidth: 18, borderRadius: T.radiusPill, padding: '1px 6px', textAlign: 'center',
    background: T.accentFill, color: T.onAccent, fontSize: T.fontCaption, fontWeight: 600,
  }}>{count}</span>;
}

interface FolderNode { id: string; children: FolderNode[] }
/** The number of a folder row. A folded one speaks for the sub-folders it hides. */
export function waitingIn({ id, children }: FolderNode, waiting: Map<string | null, number> | undefined, folded: boolean): number | undefined {
  if (!waiting) return undefined;
  return (folded ? children : []).reduce((sum, child) => sum + waitingIn(child, waiting, true)!, waiting.get(id) ?? 0);
}

/** The end of a folder row: one light and the number of things that wait. A relay without project pages gets the old numbers. */
export function FolderNumbers({ panel, counts, total, waiting }: ComponentProps<typeof FolderStatus> & { panel?: FolderPanelData; total: number; waiting?: number }) {
  const T = useTheme(), t = useT();
  if (waiting !== undefined) return <><FolderStatus plain counts={counts} /><WaitingCount count={waiting} /></>;
  return <>
    <TodoBadge panel={panel} />
    <FolderStatus counts={counts} />
    <span className="folder-count" title={t('sessions.groupSessions', { count: total })} style={{ color: T.textMuted, fontSize: T.fontCaption, flexShrink: 0, display: 'inline-flex', alignItems: 'center', gap: 3 }}><Icon name="terminal" size={12} />{total}</span>
  </>;
}

/** 未归类 with its light; where project pages exist it opens the page of everything without a project. */
export function UnfiledHeading({ counts, waiting, onOpen }: ComponentProps<typeof FolderStatus> & { waiting?: number; onOpen: () => void }) {
  const t = useT();
  return waiting === undefined ? <>{t('sessions.unfiled')}<FolderStatus counts={counts} /></>
    : <><button type="button" data-unfiled onClick={onOpen} style={{ flex: 1, minHeight: 'var(--hare-control-size)', margin: '-6px 0', padding: 0, border: 0, background: 'none', color: 'inherit', font: 'inherit', textAlign: 'left', cursor: 'pointer' }}>{t('sessions.unfiled')}</button>
      <FolderStatus plain counts={counts} /><WaitingCount count={waiting} /></>;
}

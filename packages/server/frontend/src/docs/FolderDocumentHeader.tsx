import { useState, type ReactNode } from 'react';
import { Icon } from '../icons';
import { useT } from '../i18n/react';
import { useTheme } from '../theme';
import './folder-document.css';

/** `name` is what the file or page is called, `title` what the document calls itself. */
export function FolderDocumentHeader({ name, title, url, externalLabel, onBack, actions, children, historyControls }: {
  name: string; title?: string | null; url: string; externalLabel: string; onBack: () => void; actions?: ReactNode; children?: ReactNode; historyControls?: ReactNode;
}) {
  const t = useT(), theme = useTheme();
  return <header className="folder-document-header page-header" style={{ background: theme.bgPanel, borderColor: theme.border }}>
    <button onClick={onBack} aria-label={t('project.backList')} title={t('project.backList')}><Icon name={historyControls ? 'folder' : 'arrow-left'} /></button>
    {historyControls}
    <strong title={title ? `${title}\n${name}` : name}>{title || name}{title && title !== name && <small> {name}</small>}</strong>
    {children}
    <a href={url} target="_blank" rel="noopener noreferrer" aria-label={externalLabel} title={externalLabel}><Icon name="external" /></a>
    {actions}
  </header>;
}

/** `first` stays in sight, the others go into a menu where there is little room. */
export function FolderDocumentTools({ first, children }: { first?: ReactNode; children: ReactNode }) {
  const t = useT(), theme = useTheme();
  const [open, setOpen] = useState(false);
  return <div className="folder-document-tools">{first}<div onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={event => {
    if (event.key !== 'Escape' || !open) return;
    event.preventDefault();   // only the menu closes, not the document
    event.currentTarget.querySelector('button')!.focus();
    setOpen(false);
  }}>
    <button className="folder-document-more" aria-label={t('common.more')} title={t('common.more')} aria-expanded={open}
      onClick={() => setOpen(!open)}><Icon name="more" /></button>
    <div className="folder-document-options" data-open={open} style={{ background: theme.bgPanel }} onClick={() => setOpen(false)}>{children}</div>
  </div></div>;
}

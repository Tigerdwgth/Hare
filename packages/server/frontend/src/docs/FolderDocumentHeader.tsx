import { useState, type ReactNode } from 'react';
import { Icon } from '../icons';
import { useT } from '../i18n/react';
import { useTheme } from '../theme';
import './folder-document.css';

export function FolderDocumentHeader({ name, url, externalLabel, onBack, actions, children, historyControls }: {
  name: string; url: string; externalLabel: string; onBack: () => void; actions?: ReactNode; children?: ReactNode; historyControls?: ReactNode;
}) {
  const t = useT(), theme = useTheme();
  return <header className="folder-document-header page-header" style={{ background: theme.bgPanel, borderColor: theme.border }}>
    <button onClick={onBack} aria-label={t('project.backList')} title={t('project.backList')}><Icon name={historyControls ? 'folder' : 'arrow-left'} /></button>
    {historyControls}
    <strong title={name}>{name}</strong>
    {children}
    <a href={url} target="_blank" rel="noopener noreferrer" aria-label={externalLabel} title={externalLabel}><Icon name="external" /></a>
    {actions}
  </header>;
}

export function FolderDocumentTools({ children }: { children: ReactNode }) {
  const t = useT(), theme = useTheme();
  const [open, setOpen] = useState(false);
  return <div className="folder-document-tools" onBlur={event => {
    if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
  }} onKeyDown={event => {
    if (event.key === 'Escape') { event.currentTarget.querySelector('button')!.focus(); setOpen(false); }
  }}>
    <button className="folder-document-more" aria-label={t('common.more')} title={t('common.more')} aria-expanded={open}
      onClick={() => setOpen(!open)}><Icon name="more" /></button>
    <div className="folder-document-options" data-open={open} style={{ background: theme.bgPanel }} onClick={() => setOpen(false)}>{children}</div>
  </div>;
}

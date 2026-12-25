import { useState, type ReactNode } from 'react';
import ContextMenu from '../ContextMenu';
import { useBackLayer } from '../back-stack';
import { Icon, type IconName } from '../icons';
import { MobileActionSheet } from '../mobile/MobileSheet';
import { sessionLightStyle } from '../session-light';
import { useTheme } from '../theme';
import { useEscape } from '../useDialogFocus';
import type { AgentPhase } from '../pixel-office/types';
import { usePage } from './page-context';

// The few shapes every block of the page is made of (project-page.css).

/** One block. The caller leaves it out when there is nothing to show. */
export function Block({ title, count, urgent, children }: { title: string; count?: number; urgent?: boolean; children: ReactNode }) {
  return <section className="pp-block" aria-label={title}>
    <h3>{title}{count !== undefined && <span className="pp-count" data-urgent={urgent}>{count}</span>}</h3>
    {children}
  </section>;
}

/** A block of one line until it is opened. */
export function Fold({ label, open: initial = false, children }: { label: string; open?: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(initial);
  return <section className="pp-block pp-fold" aria-label={label}>
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      <Icon name={open ? 'chevron-down' : 'chevron-right'} size={14} />{label}
    </button>
    {open && children}
  </section>;
}

/** The light in front of a row. Hollow: nobody is there. */
export function Light({ phase }: { phase: AgentPhase | null }) {
  const T = useTheme();
  return <i className="pp-light" aria-hidden="true" style={phase ? sessionLightStyle(T, phase, 3) : { border: `1.5px solid ${T.textMuted}` }} />;
}

export function Act({ children, onClick, main, disabled }: { children: ReactNode; onClick: () => void; main?: boolean; disabled?: boolean }) {
  return <button type="button" className="pp-act" data-main={main} disabled={disabled} onClick={onClick}>{children}</button>;
}

export interface MenuItem { label: string; icon: IconName; onClick: () => void; danger?: boolean }
export function MenuButton({ label, items }: { label: string; items: MenuItem[] }) {
  const { mobile } = usePage();
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const close = () => setAt(null);
  return <>
    <button type="button" className="pp-more" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={!!at} onClick={event => {
      const box = event.currentTarget.getBoundingClientRect();
      setAt({ x: box.left, y: box.bottom + 2 });
    }}><Icon name="more" size={16} /></button>
    {at && (mobile
      ? <MobileActionSheet title={label} onClose={close} items={items.map(item => ({ ...item, key: item.label, onSelect: () => { close(); item.onClick(); } }))} />
      : <ContextMenu {...at} items={items} onClose={close} />)}
  </>;
}

/** Covers the page. Escape, the back key and the arrow lead back to it. */
export function PageLayer({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const { p, visible } = usePage();
  useBackLayer(visible, onClose);
  useEscape(visible ? onClose : undefined);
  return <div className="pp-layer" role="dialog" aria-label={title}>
    <header>
      <button type="button" className="pp-more" aria-label={p('back')} title={p('back')} onClick={onClose}><Icon name="arrow-left" size={16} /></button>
      <strong>{title}</strong>
    </header>
    {children}
  </div>;
}

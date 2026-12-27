import { useLayoutEffect, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import ContextMenu from '../ContextMenu';
import { useBackLayer } from '../back-stack';
import { Icon, type IconName } from '../icons';
import { MobileActionSheet } from '../mobile/MobileSheet';
import { sessionLightStyle } from '../session-light';
import { useTheme } from '../theme';
import { useEscape } from '../useDialogFocus';
import type { AgentPhase } from '../pixel-office/types';
import { usePage, type TaskCallbacks } from './page-context';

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

/** A long list shows its first rows, the rest at a press. */
export function FirstOf<T>({ items, first, children }: { items: T[]; first: number; children: (item: T) => ReactNode }) {
  const { p } = usePage(), [all, setAll] = useState(false);
  return <>
    {(all ? items : items.slice(0, first)).map(children)}
    {items.length > first && <button type="button" className="pp-all" onClick={() => setAll(!all)}>
      {all ? p('showLess') : p('showMore', { count: items.length - first })}</button>}
  </>;
}

/** The light in front of a row. Hollow: nobody is there. */
export function Light({ phase }: { phase: AgentPhase | null }) {
  const T = useTheme();
  return <i className="pp-light" aria-hidden="true" style={phase ? sessionLightStyle(T, phase, 3) : { border: `1.5px solid ${T.textMuted}` }} />;
}

/** The second press of a double click: by then the row may be gone and the next one, with the same button, in its place. */
const DOUBLE_PRESS_MS = 500;
let lastSent = -DOUBLE_PRESS_MS;

/** `sends`: pressing it tells the relay something at once, so the second press of a double click does nothing. */
export function Act({ children, onClick, main, disabled, sends }: { children: ReactNode; onClick: () => void; main?: boolean; disabled?: boolean; sends?: boolean }) {
  function press() {
    const now = performance.now();
    if (now - lastSent < DOUBLE_PRESS_MS) return;
    lastSent = now;
    onClick();
  }
  return <button type="button" className="pp-act" data-main={main} disabled={disabled} onClick={sends ? press : onClick}>{children}</button>;
}

/** A button that asks the relay for something. It rests until the answer is there, so pressing it twice asks once. */
export function RequestAct({ children, main, request }: { children: ReactNode; main?: boolean; request: (callbacks: TaskCallbacks) => unknown }) {
  const [sent, setSent] = useState(false), settled = () => setSent(false);
  return <Act sends main={main} disabled={sent} onClick={() => { if (request({ onDone: settled, onFail: settled })) setSent(true); }}>{children}</Act>;
}

export interface MenuItem { label: string; icon: IconName; onClick: () => void; danger?: boolean }
export function MenuButton({ label, items }: { label: string; items: MenuItem[] }) {
  const { mobile } = usePage(), button = useRef<HTMLButtonElement>(null);
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const close = () => setAt(null);
  // What an entry opens gives the focus back to this button when it closes; the entry itself is gone by then
  const entries = items.map(item => ({ ...item, onClick: () => { button.current!.focus({ preventScroll: true }); item.onClick(); } }));
  return <>
    <button ref={button} type="button" className="pp-more" aria-label={label} title={label} aria-haspopup="menu" aria-expanded={!!at} onClick={event => {
      const box = event.currentTarget.getBoundingClientRect();
      setAt({ x: box.left, y: box.bottom + 2 });
    }}><Icon name="more" size={16} /></button>
    {at && (mobile
      ? <MobileActionSheet title={label} onClose={close} items={entries.map(item => ({ ...item, key: item.label, onSelect: () => { close(); item.onClick(); } }))} />
      : <ContextMenu {...at} items={entries} onClose={close} />)}
  </>;
}

/** Covers the page. Escape, the back key and the arrow lead back to it. */
export function PageLayer({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const { p, visible } = usePage();
  useBackLayer(visible, onClose);
  useEscape(visible ? onClose : undefined);
  return <LayerBox role="dialog" aria-label={title}>
    <header className="page-header">
      <div className="pp-title-side page-title">
        <button type="button" className="pp-more" aria-label={p('back')} title={p('back')} onClick={onClose}><Icon name="arrow-left" size={16} /></button>
        <strong>{title}</strong>
      </div>
    </header>
    {children}
  </LayerBox>;
}
/** Takes the keyboard when it opens, unless a field in it already has; what it covers is inert meanwhile (ProjectPage.tsx). */
export function LayerBox({ children, ...props }: ComponentProps<'div'>) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (!box.current!.contains(document.activeElement)) box.current!.focus({ preventScroll: true }); }, []);
  return <div ref={box} className="pp-layer" tabIndex={-1} {...props}>{children}</div>;
}

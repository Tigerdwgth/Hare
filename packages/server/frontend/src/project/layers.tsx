import { useState, type ReactNode } from 'react';
import { Icon } from '../icons';
import { effectiveSessionPhase } from '../pixel-office/sessionPhase';
import { AllDocuments, DirectoryPicker } from './directories';
import { PickMain, Tell } from './ProjectOverview';
import { basename } from '../path-utils';
import { Light, PageLayer } from './parts';
import { usePage, type Layer } from './page-context';
import { UNFILED, keyOf, type Session } from './waiting';

// What opens over the page: telling a session something, choosing a directory or a document.

/** Agents of the user; what others share is not the user's to give work to. */
const able = (session: Session & { agent?: string; tool?: string }, username: string) =>
  !session.sharedBy && (!session.owner || session.owner === username) && session.agent !== 'shell' && !['bash', 'zsh'].includes(session.tool!);
/** Sessions that can take work, the ones of this project first. */
export function SessionPicker({ onPick, disabled, children }: { onPick: (session: Session) => void; disabled?: boolean; children?: ReactNode }) {
  const { p, sessions, source: { username }, folderId, nameOf, whoOf } = usePage(), [query, setQuery] = useState('');
  const here = (s: Session) => folderId !== UNFILED && s.folderId === folderId;
  const mine = sessions.filter(s => able(s, username));
  const wanted = query.trim().toLowerCase();
  const shown = mine.filter(s => whoOf(s).toLowerCase().includes(wanted)).sort((a, b) => Number(here(b)) - Number(here(a)) || (b.statusAt ?? 0) - (a.statusAt ?? 0));
  return <div className="pp-scroll">
    {children}
    {mine.length > SEARCH_FROM && <input className="pp-input" type="search" aria-label={p('findSession')} placeholder={p('findSession')} value={query} onChange={e => setQuery(e.target.value)} />}
    {!mine.length && <p className="pp-note">{p('noSession')}</p>}
    {shown.map(s => <button key={keyOf(s)} type="button" className="pp-child" title={`${s.machineId}/${s.sessionId}`} disabled={disabled} onClick={() => onPick(s)}>
      <Light phase={effectiveSessionPhase(s)} /><span>{nameOf(s)}</span>
      <small>{whoOf(s).split(' / ')[0]}{here(s) && ` · ${p('inThisProject')}`}</small>
    </button>)}
  </div>;
}
const SEARCH_FROM = 8;

export function PageLayers({ layer, onClose }: { layer: Layer | null; onClose: () => void }) {
  const { p } = usePage();
  if (!layer) return null;
  switch (layer.kind) {
    case 'pick-directory': return <PageLayer title={p('pickDirectory')} onClose={onClose}><DirectoryPicker onDone={onClose} /></PageLayer>;
    case 'documents': return <PageLayer title={basename(layer.root.path)} onClose={onClose}><AllDocuments root={layer.root} onPick={layer.onPick} /></PageLayer>;
    case 'pick-main': return <PageLayer title={p('pickMainTitle')} onClose={onClose}><PickMain onDone={onClose} /></PageLayer>;
    case 'tell': return <PageLayer title={layer.title} onClose={onClose}><Tell text={layer.text} onSent={layer.onSent} onClose={onClose} /></PageLayer>;
  }
}

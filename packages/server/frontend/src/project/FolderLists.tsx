import { useState, type CSSProperties, type DragEvent, type ReactNode } from 'react';
import { AddLocalDocument } from '../docs/FolderDocuments';
import { FeishuError, FeishuStatus } from '../FeishuSync';
import type { FeishuDocument, FolderPanelData } from '../FolderProjectPanel';
import { failureOf, type useFeishu } from '../feishu-client';
import { feishuDocumentUrl } from '../feishu-link';
import { useT } from '../i18n/react';
import { Icon } from '../icons';
import { useTheme } from '../theme';
import { EditText, type PanelItems } from './panel-items';

// The todo and document lists of a folder as a relay without project-page/1 knows them. Newer relays get ProjectPage.tsx.

const button: CSSProperties = { border: 'none', borderRadius: 'var(--hare-radius-sm)', padding: '4px 8px', background: 'var(--hare-hover)', color: 'inherit', cursor: 'pointer', font: 'inherit', flexShrink: 0 };
const input: CSSProperties = { minWidth: 0, width: '100%', boxSizing: 'border-box', padding: '8px 12px', border: '1px solid var(--hare-border)', borderRadius: 'var(--hare-radius-sm)', background: 'var(--hare-input)', color: 'inherit', font: 'inherit' };
function DocumentRow({ row, busy, save, controls, onOpen }: { onOpen: () => void; row: FeishuDocument; busy: boolean; save: (name: string) => Promise<boolean>; controls: ReactNode }) {
  const t = useT(), T = useTheme();
  const [editing, setEditing] = useState(false), [draft, setDraft] = useState(row.name);
  async function finish() {
    if (busy) return;
    if (draft === row.name || await save(draft)) setEditing(false);
  }
  return <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
    <div style={{ flex: 1, minWidth: 0 }}>
      {editing ? <input autoFocus aria-label={t('project.name')} style={input} value={draft} readOnly={busy}
        onFocus={e => e.currentTarget.select()} onChange={e => setDraft(e.target.value)} onBlur={() => void finish()}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
          if (e.key === 'Escape') { e.preventDefault(); setEditing(false); }
        }} /> : <a style={{ display: 'block', color: T.accent, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={row.name || row.url} href={row.url} onClick={e => { if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) { e.preventDefault(); onOpen(); } }}>{row.name || row.url}</a>}
    </div>
    <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
      <button style={button} disabled={editing} aria-disabled={busy} aria-label={t('project.renameDocument')} title={t('project.renameDocument')} onClick={() => { if (busy) return; setDraft(row.name); setEditing(true); }}><Icon name="pencil" size={14} /></button>
      {controls}
    </div>
  </div>;
}
export default function FolderLists({ folderId, panel, items, feishu, mobile, openRow }: {
  folderId: string; panel: FolderPanelData; items: PanelItems; feishu: ReturnType<typeof useFeishu>; mobile: boolean; openRow: (documentId: string) => void;
}) {
  const T = useTheme(), t = useT(), { busy, error, setError, send } = items;
  const [text, setText] = useState(''), [url, setUrl] = useState(''), [name, setName] = useState('');
  const [hide, setHide] = useState(() => localStorage.getItem('hare-project-hide-completed') === '1');
  const [drag, setDrag] = useState<{ collection: string; id: string } | null>(null);
  const move = (collection: string, id: string, position: number) => void send({ collection, action: 'move', id, position });
  function controls(collection: string, id: string, index: number, length: number, up = index - 1, down = index + 1) {
    return <div style={{ display: 'flex', gap: 4 }}>
      <button style={button} disabled={index === 0} aria-disabled={busy} aria-label={t('project.up')} title={t('project.up')} onClick={() => move(collection, id, up)}><Icon name="arrow-up" size={14} /></button>
      <button style={button} disabled={index === length - 1} aria-disabled={busy} aria-label={t('project.down')} title={t('project.down')} onClick={() => move(collection, id, down)}><Icon name="arrow-down" size={14} /></button>
      <button style={button} aria-disabled={busy} aria-label={t('project.delete')} title={t('project.delete')} onClick={() => void send({ collection, action: 'delete', id })}><Icon name="close" size={14} /></button>
    </div>;
  }
  function dragging(collection: string, id: string, index: number) {
    return { draggable: !mobile && !busy, onDragStart: (e: DragEvent) => { e.dataTransfer.setData('text/plain', id); setDrag({ collection, id }); }, onDragEnd: () => setDrag(null), onDragOver: (e: DragEvent) => { if (drag && drag.collection === collection) e.preventDefault(); }, onDrop: (e: DragEvent) => { e.preventDefault(); if (drag && drag.collection === collection && drag.id !== id) move(collection, drag.id, index); setDrag(null); } };
  }
  const connected = feishu.state !== null && feishu.state.connection === 'connected';
  const shownTodos = panel.todos.filter(row => !hide || row.completedAt === null);
  return <div style={{ padding: '16px 16px calc(16px + var(--safe-bottom, 0px))', overflow: 'auto', flex: 1, backgroundColor: 'inherit' }}>
      {error && <FeishuError error={error} />}
      <section aria-label={t('project.todos')}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}><h3>{t('project.todos')}</h3><button style={button} onClick={() => { const next = !hide; setHide(next); try { localStorage.setItem('hare-project-hide-completed', next ? '1' : '0'); } catch (error) { setError(failureOf(error)); } }}>{t(hide ? 'project.showCompleted' : 'project.hideCompleted')}</button></div>
        <form onSubmit={e => { e.preventDefault(); if (text.trim()) void send({ collection: 'todos', action: 'add', text }).then(ok => { if (ok) setText(''); }); }} style={{ display: 'flex', gap: 8 }}>
          <input aria-label={t('project.newTodo')} placeholder={t('project.newTodo')} value={text} style={input} readOnly={busy} onChange={e => setText(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && e.nativeEvent.isComposing) e.preventDefault(); }} /><button style={button} disabled={busy || !text.trim()}>{t('project.add')}</button>
        </form>
        {panel.todos.length === 0 && <p style={{ color: T.textMuted }}>{t('project.emptyTodos')}</p>}
        {shownTodos.map((row, index) => <article key={row.id} {...dragging('todos', row.id, panel.todos.indexOf(row))} style={{ padding: '12px 0', borderBottom: `1px solid ${T.border}` }}>
          <div style={{ display: 'flex', alignItems: 'center' }}><label className="project-todo-check"><input type="checkbox" aria-label={row.text} checked={row.completedAt !== null} aria-disabled={busy} onChange={e => void send({ collection: 'todos', action: 'edit', id: row.id, completed: e.target.checked })} /></label><EditText label={t('project.editTodo')} value={row.text} busy={busy} save={(text, expectedText) => send({ collection: 'todos', action: 'edit', id: row.id, text, expectedText })} /></div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 6 }}><small style={{ flex: 1, color: T.textMuted }}>{t('project.created')} {new Date(row.createdAt).toLocaleString()}{row.completedAt !== null && <><br />{t('project.completed')} {new Date(row.completedAt).toLocaleString()}</>}</small>{controls('todos', row.id, index, shownTodos.length, index > 0 ? panel.todos.indexOf(shownTodos[index - 1]) : 0, index + 1 < shownTodos.length ? panel.todos.indexOf(shownTodos[index + 1]) : 0)}</div>
        </article>)}
      </section>
      <section aria-label={t('project.documents')} style={{ marginTop: 24 }}>
        <h3>{t('project.documents')}</h3>
        <AddLocalDocument folderId={folderId} />
        {feishu.error && <FeishuError error={feishu.error} />}
        {!connected && <p style={{ color: T.textMuted }}>{t('project.notConnected')}</p>}
        <form onSubmit={e => { e.preventDefault(); void send({ collection: 'documents', action: 'add', url, name }).then(ok => { if (ok) { setUrl(''); setName(''); } }); }} style={{ display: 'grid', gap: 8 }}>
          <input aria-label={t('project.link')} placeholder={t('project.link')} type="url" required style={input} value={url} readOnly={busy} onChange={e => setUrl(e.target.value)} />
          {(!connected || (url && !feishuDocumentUrl(url))) && <input aria-label={t('project.name')} placeholder={t('project.name')} style={input} value={name} readOnly={busy} onChange={e => setName(e.target.value)} />}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}><button style={button} disabled={busy}>{t('project.add')}</button>{connected && <button type="button" style={button} aria-disabled={busy} onClick={() => void send({}, true)}>{t('project.createDocument')}</button>}</div>
        </form>
        {panel.documents.map((row, index) => {
          if (row.kind === 'local') return <article key={row.id} {...dragging('documents', row.id, index)} style={{display:'flex', alignItems:'center', gap:8, padding:'12px 0', borderBottom:`1px solid ${T.border}`}}><button style={{...button, flex:1, textAlign:'left', overflowWrap:'anywhere', color:T.accent}} title={row.path} onClick={() => openRow(row.id)}>{row.name || row.path}</button>{controls('documents',row.id,index,panel.documents.length)}</article>;
          const binding = feishu.state && feishu.state.bindings.find(b => row.documentId === null ? b.url === row.url : b.documentId === row.documentId);
          return <article key={row.id} {...dragging('documents', row.id, index)} style={{ padding: '14px 0', borderBottom: `1px solid ${T.border}` }}>
            <DocumentRow onOpen={() => openRow(row.id)} row={row} busy={busy} save={name => send({ collection: 'documents', action: 'edit', id: row.id, name })} controls={controls('documents', row.id, index, panel.documents.length)} />
            {binding && <FeishuStatus binding={binding} />}
          </article>;
        })}
      </section>
  </div>;
}

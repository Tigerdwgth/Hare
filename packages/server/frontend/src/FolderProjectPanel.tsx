import { AddLocalDocument, FolderDocumentViewer } from './docs/FolderDocuments';
import { memo, useCallback, useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { Icon } from './icons';
import { useTheme } from './theme';
import { useT } from './i18n/react';
import { useBackLayer } from './back-stack';
import type { DocumentVisit, DocumentNavigation, Failure } from './feishu';
import { useFeishu, failureOf } from './feishu-client';
import FeishuEmbed from './FeishuEmbed';
import { feishuDocumentUrl } from './feishu-embed';
import ExternalPage from './docs/ExternalPage';
import { FolderDocumentHeader } from './docs/FolderDocumentHeader';
import { FeishuError, FeishuStatus } from './FeishuSync';
export interface Todo { id: string; text: string; createdAt: number; completedAt: number | null }
interface LocalDocument { kind: 'local'; id: string; machineId: string; path: string; name: string }
export type FolderDocument = FeishuDocument | LocalDocument;
interface FeishuDocument { kind?: 'feishu' | 'web'; id: string; url: string; name: string; documentId?: string | null }
export interface FolderPanelData { todos: Todo[]; documents: (FeishuDocument | LocalDocument)[] }
interface Props { panelHistories?: Map<string, DocumentNavigation>; initialUrl?: string; initialDocumentId?: string; folder: { id: string; name: string; panel: FolderPanelData }; token: string; mobile?: boolean; visible?: boolean; onClose?: () => void; onLaunch: (folderId: string) => void }
const button: CSSProperties = { border: 'none', borderRadius: 'var(--hare-radius-sm)', padding: '4px 8px', background: 'var(--hare-hover)', color: 'inherit', cursor: 'pointer', font: 'inherit', flexShrink: 0 };
const input: CSSProperties = { minWidth: 0, width: '100%', boxSizing: 'border-box', padding: '8px 12px', border: '1px solid var(--hare-border)', borderRadius: 'var(--hare-radius-sm)', background: 'var(--hare-input)', color: 'inherit', font: 'inherit' };
function EditText({ value, label, save, busy }: { value: string; label: string; save: (value: string, expectedText: string) => Promise<boolean>; busy: boolean }) {
  const [draft, setDraft] = useState<{ text: string; base: string } | null>(null);
  // 长待办折行显示全文；存的仍是一行：回车是保存，粘贴进来的换行变成空格
  return <textarea rows={1} aria-label={label} className="project-todo-edit" readOnly={busy} value={draft ? draft.text : value}
    onFocus={() => setDraft(d => d && { ...d, base: value })}
    onChange={e => setDraft({ text: e.target.value.replace(/\s*\n\s*/g, ' '), base: draft ? draft.base : value })}
    onBlur={async () => {
      if (draft && (draft.text === draft.base || await save(draft.text, draft.base))) setDraft(null);
    }}
    onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); e.currentTarget.blur(); } }} />;
}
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
function FolderProjectPanel({ panelHistories, initialUrl, initialDocumentId, folder, token, mobile = false, visible = true, onClose, onLaunch }: Props) {
  const T = useTheme(), t = useT(), feishu = useFeishu(token, visible);
  const [text, setText] = useState(''), [url, setUrl] = useState(''), [name, setName] = useState('');
  const [busy, setBusy] = useState(false), [error, setError] = useState<Failure | null>(null);
  const [hide, setHide] = useState(() => localStorage.getItem('hare-project-hide-completed') === '1');
  const [navigation, setNavigation] = useState<DocumentNavigation>(() => {
    const previous = panelHistories?.get(folder.id);
    if (previous) return previous;
    const saved = history.state?.folderDocument;
    const visit = initialDocumentId ? { documentId: initialDocumentId, url: initialUrl }
      : saved?.folderId === folder.id ? saved.visit : undefined;
    return { visits: visit ? [visit] : [], index: 0 };
  });
  const visit = navigation.visits[navigation.index];
  const row = visit && folder.panel.documents.find(item => item.id === visit.documentId);
  const selected = visit?.url && row ? { id: row.id, url: visit.url, name: '', kind: 'feishu' as const } : row;
  useEffect(() => { panelHistories?.set(folder.id, navigation); }, [panelHistories, folder.id, navigation]);
  // 刷新页面回到正在看的文档：只记看得见的那个面板，切走时清掉
  useEffect(() => {
    if (!visible || !selected) return;
    const remember = (folderDocument: object | null) => history.replaceState({ ...history.state, folderDocument }, '');
    remember({ folderId: folder.id, visit });
    return () => remember(null);
  }, [visible, visit, folder.id, selected?.id]);
  function openRow(documentId: string) {
    setNavigation({ visits: [{ documentId }], index: 0 });
  }
  const follow = useCallback((target: Omit<DocumentVisit, 'documentId'>) => {
    setNavigation(({ visits, index }) => ({
      visits: [...visits.slice(0, index + 1), { documentId: visits[index].documentId, ...target }], index: index + 1,
    }));
  }, []);
  const followFeishu = useCallback((url: string) => follow({ url }), [follow]);
  const historyControls = <>
    <button disabled={navigation.index === 0} aria-label={t('common.back')} title={t('common.back')} onClick={() => setNavigation(n => ({ ...n, index: n.index - 1 }))}><Icon name="arrow-left" /></button>
    <button disabled={navigation.index + 1 >= navigation.visits.length} aria-label={t('project.forward')} title={t('project.forward')} onClick={() => setNavigation(n => ({ ...n, index: n.index + 1 }))}><Icon name="arrow-right" /></button>
  </>;
  const backToList = () => setNavigation({ visits: [], index: 0 });
  useBackLayer(mobile && visible && !!selected, () => navigation.index > 0 ? setNavigation(n => ({ ...n, index: n.index - 1 })) : backToList());
  const [drag, setDrag] = useState<{ collection: string; id: string } | null>(null);
  // 发请求期间控件不用 disabled：那会把焦点踢走，连着输入几条待办就得每条点一次。输入框只读，其余的在这里挡住
  async function send(body: object, create = false): Promise<boolean> {
    if (busy) return false;
    setBusy(true); setError(null);
    try {
      const response = await fetch(`/api/project-folders/${encodeURIComponent(folder.id)}/${create ? 'documents' : 'items'}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!response.ok) throw await response.json();
      return true;
    } catch (error) { setError(failureOf(error)); return false; }
    finally { setBusy(false); }
  }
  const move = (collection: string, id: string, position: number) => void send({ collection, action: 'move', id, position });
  function controls(collection: string, id: string, index: number, length: number, up = index - 1, down = index + 1) {
    return <div style={{ display: 'flex', gap: 4 }}>
      <button style={button} disabled={index === 0} aria-disabled={busy} aria-label={t('project.up')} title={t('project.up')} onClick={() => move(collection, id, up)}><Icon name="arrow-up" size={14} /></button>
      <button style={button} disabled={index === length - 1} aria-disabled={busy} aria-label={t('project.down')} title={t('project.down')} onClick={() => move(collection, id, down)}><Icon name="arrow-down" size={14} /></button>
      <button style={button} aria-disabled={busy} aria-label={t('project.delete')} title={t('project.delete')} onClick={() => void send({ collection, action: 'delete', id })}><Icon name="close" size={14} /></button>
    </div>;
  }
  function dragging(collection: string, id: string, index: number) {
    return { draggable: !mobile && !busy, onDragStart: (e: React.DragEvent) => { e.dataTransfer.setData('text/plain', id); setDrag({ collection, id }); }, onDragEnd: () => setDrag(null), onDragOver: (e: React.DragEvent) => { if (drag && drag.collection === collection) e.preventDefault(); }, onDrop: (e: React.DragEvent) => { e.preventDefault(); if (drag && drag.collection === collection && drag.id !== id) move(collection, drag.id, index); setDrag(null); } };
  }
  const connected = feishu.state !== null && feishu.state.connection === 'connected';
  const panel = folder.panel;
  const shownTodos = panel.todos.filter(row => !hide || row.completedAt === null);
  const panelActions = onClose && <button onClick={onClose} aria-label={t('project.close')} title={t('project.close')}><Icon name="close" /></button>;
  return <section data-folder-project-panel style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0, background: T.bgBase, color: T.textPrimary, fontFamily: T.fontSans, fontSize: 13 }}>
    {!selected && <header style={{ display: 'flex', alignItems: 'center', gap: 8, padding: 12, background: T.bgPanel, borderBottom: `1px solid ${T.border}` }}>
      <strong style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{folder.name}</strong>
      <button type="button" style={{ ...button, minHeight: mobile ? 44 : 32, color: T.accent }} onClick={() => onLaunch(folder.id)}>{t('sessions.newSession')}</button>
      {onClose && <button style={button} onClick={onClose} aria-label={t('project.close')}><Icon name="close" size={14} /></button>}
    </header>}
    {selected?.kind === 'local' ? (
      <FolderDocumentViewer key={JSON.stringify(visit)} visible={visible} visit={visit} machineId={selected.machineId} initialPath={visit.path ?? selected.path} initialHash={visit.hash} seq={visit.hash ? navigation.index : 0} initialSearch={visit.search} onLocalLink={(path, hash, search) => follow({path, hash, search})} folderId={folder.id} mobile={mobile} actions={panelActions} historyControls={historyControls} onDocumentLink={followFeishu} onBack={backToList} />
    ) : selected ? (
      selected.kind === 'web' && !/(^|\.)(feishu\.cn|larksuite\.com)$/.test(new URL(selected.url).hostname)
        ? <><FolderDocumentHeader name={selected.name || selected.url} url={selected.url} externalLabel={t('docs.newTab')} onBack={backToList} actions={panelActions}/><ExternalPage key={selected.url} url={selected.url} title={selected.name} token={token}/></>
        : <FeishuEmbed key={selected.url} project={{ folderId: folder.id, documentId: selected.id, url: visit.url }} connection={feishu.state?.connection} url={selected.url} name={selected.name} token={token} actions={panelActions} historyControls={historyControls} onDocumentLink={followFeishu} onBack={backToList} />
    ) : <div style={{ padding: 16, overflow: 'auto', flex: 1, backgroundColor: 'inherit' }}>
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
        <AddLocalDocument folderId={folder.id} />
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
    </div>}
  </section>;
}

export default memo(FolderProjectPanel);

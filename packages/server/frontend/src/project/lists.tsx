import { useState, type DragEvent } from 'react';
import { documentToAdd } from '../docs/FolderDocuments';
import { FeishuError, FeishuStatus } from '../FeishuSync';
import type { FeishuDocument, FolderDocument, Todo } from '../FolderProjectPanel';
import type { useFeishu } from '../feishu-client';
import { Icon } from '../icons';
import { isAutoSessionId } from '../session-list-utils';
import { MountedRoot, SuggestedRoot } from './directories';
import { savedDocument, shownDocument, useWorkFrom } from './document-work';
import { Act, Block, FirstOf, Fold, MenuButton, type MenuItem } from './parts';
import { usePage } from './page-context';
import { EditText, type PanelItems } from './panel-items';
import { WorkRows } from './rows';
import { sessionDocumentId } from './session-documents';
import { useMain } from './ProjectOverview';
import { UNFILED, type DocumentPlace } from './waiting';

/** Rows of one list move by drag on the desktop and by the ⋯ menu everywhere. */
function useOrder(collection: 'todos' | 'documents', order: { id: string }[], items: PanelItems) {
  const { p, mobile } = usePage(), [dragged, setDragged] = useState<string | null>(null);
  const at = (id: string) => order.findIndex(row => row.id === id);
  const move = (id: string, position: number) => void items.send({ collection, action: 'move', id, position });
  return {
    menu: (id: string, before: string | undefined, after: string | undefined): MenuItem[] => [
      ...(before === undefined ? [] : [{ label: p('moveUp'), icon: 'arrow-up', onClick: () => move(id, at(before)) } as const]),
      ...(after === undefined ? [] : [{ label: p('moveDown'), icon: 'arrow-down', onClick: () => move(id, at(after)) } as const]),
      { label: p('remove'), icon: 'trash', danger: true, onClick: () => void items.send({ collection, action: 'delete', id }) },
    ],
    drag: (id: string) => ({
      draggable: !mobile,
      onDragStart: (e: DragEvent) => { e.dataTransfer.setData('text/plain', id); setDragged(id); },
      onDragEnd: () => setDragged(null),
      onDragOver: (e: DragEvent) => { if (dragged) e.preventDefault(); },
      onDrop: (e: DragEvent) => { e.preventDefault(); if (dragged && dragged !== id) move(dragged, at(id)); setDragged(null); },
    }),
  };
}

function TodoList({ items, all }: { items: PanelItems; all: Todo[] }) {
  const { p, show, nameOf, work: { todos } } = usePage(), order = useOrder('todos', all, items);
  // It stays until the user ticks it off; until then the row says who has it
  const [sent, setSent] = useState<Record<string, string>>({});
  const give = ({ id, text }: Todo) => show({ kind: 'tell', title: p('giveTitle', { title: text }), text, onSent: to => setSent(prev => ({ ...prev, [id]: nameOf(to) })) });
  return <>{todos.map((todo, i) => <article key={todo.id} className="pp-item" {...order.drag(todo.id)}>
    <Check todo={todo} items={items} />
    <div className="pp-row-main">
      <TodoText todo={todo} items={items} />
      {sent[todo.id] && <p className="pp-note" role="status">{p('given', { name: sent[todo.id] })}</p>}
    </div>
    <Act onClick={() => give(todo)}>{p('give')}</Act>
    <MenuButton label={p('rowMenu', { title: todo.text })} items={order.menu(todo.id, todos[i - 1]?.id, todos[i + 1]?.id)} />
  </article>)}</>;
}
function Check({ todo, items }: { todo: Todo; items: PanelItems }) {
  const { p } = usePage();
  return <label className="project-todo-check"><input type="checkbox" aria-label={`${p('todoDone')}: ${todo.text}`} checked={todo.completedAt !== null}
    onChange={event => void items.send({ collection: 'todos', action: 'edit', id: todo.id, completed: event.target.checked })} /></label>;
}
function TodoText({ todo, items }: { todo: Todo; items: PanelItems }) {
  const { p } = usePage();
  return <EditText label={p('editTodo')} value={todo.text} busy={items.busy}
    save={(text, expectedText) => items.send({ collection: 'todos', action: 'edit', id: todo.id, text, expectedText })} />;
}
export function TodoBlock({ items, all }: { items: PanelItems; all: Todo[] }) {
  const { p, mobile, work: { todos } } = usePage();
  if (!todos.length) return null;
  const list = <TodoList all={all} items={items} />;
  return mobile ? <Fold label={`${p('todos')} ${todos.length}`}>{list}</Fold> : <Block title={p('todos')} count={todos.length}>{list}</Block>;
}

/** So many directories are open at first; each open one is read again every ten seconds. */
const OPEN_ROOTS = 3;

export function DocumentBlock({ items, feishu }: { items: PanelItems; feishu: ReturnType<typeof useFeishu> }) {
  const { p, mobile, folderId, nameOf, isGone, openDocument, pageDocuments, work: { documents, sessionDocuments, roots, suggested } } = usePage(), workFrom = useWorkFrom(), order = useOrder('documents', documents, items), { canBe, choose } = useMain();
  const mainEntry = (document: DocumentPlace): MenuItem[] => canBe(document) ? [{ label: p('makeMain'), icon: 'pin', onClick: () => void choose(document) }] : [];
  const [renaming, setRenaming] = useState<string | null>(null);
  const count = documents.length + roots.length + sessionDocuments.length;
  if (!count && !suggested.length) return null;
  const binding = (row: FolderDocument) => row.kind === 'local' ? undefined
    : feishu.state?.bindings.find(b => row.documentId === null ? b.url === row.url : b.documentId === row.documentId);
  const list = <>
    {feishu.error && <FeishuError error={feishu.error} />}
    {documents.map((row, i) => {
      const synced = binding(row);
      return <article key={row.id} className="pp-item" {...order.drag(row.id)}>
        <Icon name={row.kind === 'local' ? 'file-text' : row.kind === 'web' ? 'monitor' : 'book'} size={16} />
        <div className="pp-row-main">
          {renaming === row.id ? <Rename row={row as FeishuDocument} items={items} onDone={() => setRenaming(null)} />
            : <DocumentLink name={row.name || (row.kind === 'local' ? row.path : row.url)} target={row.kind === 'local' ? row.path : row.url} open={() => openDocument(row.id)} />}
          {synced && <FeishuStatus binding={synced} />}
        </div>
        <MenuButton label={p('rowMenu', { title: row.name })} items={[
          workFrom(savedDocument(row)), ...mainEntry(savedDocument(row)),
          ...(row.kind === 'local' ? [] : [{ label: p('renameDocument'), icon: 'pencil', onClick: () => setRenaming(row.id) } as const]),
          ...order.menu(row.id, documents[i - 1]?.id, documents[i + 1]?.id),
        ]} />
      </article>;
    })}
    {roots.map(root => <MountedRoot key={root.id} root={root} open={roots.length <= OPEN_ROOTS} />)}
    {suggested.map(root => <SuggestedRoot key={`${root.machineId}\n${root.path}`} root={root} />)}
    <FirstOf items={sessionDocuments} first={5}>{document => <article key={sessionDocumentId(document)} className="pp-item">
      <Icon name={document.item.kind === 'web' ? 'monitor' : document.item.kind === 'feishu' ? 'book' : 'file-text'} size={16} />
      <div className="pp-row-main">
        <DocumentLink name={document.item.title} target={document.item.target} open={() => openDocument(sessionDocumentId(document))} />
        <p className="pp-who"><span>{isGone(document.from) && isAutoSessionId(document.from.sessionId) ? p('fromEnded') : p('fromSession', { name: nameOf(document.from) })}</span></p>
      </div>
      {folderId !== UNFILED && <MenuButton label={p('rowMenu', { title: document.item.title })} items={[
        workFrom(shownDocument(document)), ...mainEntry(shownDocument(document)),
        { label: p('keepDocument'), icon: 'folder-plus', onClick: () => void items.send(documentToAdd(document.from.machineId, document.item.target, document.item)) },
        ...(pageDocuments.supported ? [{ label: p('takeOff'), icon: 'close', onClick: () => void pageDocuments.edit({ action: 'hide', machineId: document.from.machineId, kind: document.item.kind, target: document.item.target }) } as const] : []),
      ]} />}
    </article>}</FirstOf>
  </>;
  return mobile ? <Fold open label={count ? `${p('documents')} ${count}` : p('documents')}>{list}</Fold> : <Block title={p('documents')} count={count || undefined}>{list}</Block>;
}
/** A page has an address, so it can be opened in a new tab or copied like any link; a file opens here. */
function DocumentLink({ name, target, open }: { name: string; target: string; open: () => void }) {
  if (target.startsWith('/')) return <button type="button" className="pp-title pp-doc" title={target} onClick={open}>{name}</button>;
  return <a className="pp-title pp-doc" title={target} href={target} onClick={event => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    open();
  }}>{name}</a>;
}
function Rename({ row, items, onDone }: { row: FeishuDocument; items: PanelItems; onDone: () => void }) {
  const { p } = usePage(), [name, setName] = useState(row.name);
  const save = async () => { if (name === row.name || await items.send({ collection: 'documents', action: 'edit', id: row.id, name })) onDone(); };
  return <input autoFocus className="pp-input" aria-label={p('renameDocument')} value={name} onFocus={e => e.currentTarget.select()}
    onChange={e => setName(e.target.value)} onBlur={() => void save()} onKeyDown={e => {
      if (e.nativeEvent.isComposing) return;
      if (e.key === 'Enter') { e.preventDefault(); e.currentTarget.blur(); }
      if (e.key === 'Escape') { e.preventDefault(); onDone(); }
    }} />;
}

export function ChildBlock() {
  const { p, source, work: { children } } = usePage();
  if (!children.length) return null;
  return <Block title={p('children')}>
    {children.map(child => <button key={child.id} type="button" className="pp-child" onClick={() => source.openFolder(child.id)}>
      <Icon name="folder" size={16} /><span>{child.name}</span>
      {child.waiting > 0 && <strong>{p('childWaiting', { count: child.waiting })}</strong>}
      <small>{p('childSessions', { count: child.sessions })}</small>
      <Icon name="chevron-right" size={14} />
    </button>)}
  </Block>;
}

/** What nobody works on any more: one line each until opened. */
export function FoldedBlocks({ items }: { items: PanelItems }) {
  const { p, work: { quiet, done } } = usePage();
  return <>
    {quiet.length > 0 && <Fold label={p('quiet', { count: quiet.length })}><WorkRows rows={quiet} /></Fold>}
    {done.length > 0 && <Fold label={p('done', { count: done.length })}>
      {done.map(todo => <article key={todo.id} className="pp-item">
        <Check todo={todo} items={items} />
        <div className="pp-row-main"><TodoText todo={todo} items={items} /></div>
        <MenuButton label={p('rowMenu', { title: todo.text })} items={[{ label: p('remove'), icon: 'trash', danger: true, onClick: () => void items.send({ collection: 'todos', action: 'delete', id: todo.id }) }]} />
      </article>)}
    </Fold>}
  </>;
}

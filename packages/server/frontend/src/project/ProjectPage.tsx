import { useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react';
import { FeishuError } from '../FeishuSync';
import type { FolderPanelData } from '../FolderProjectPanel';
import type { useFeishu } from '../feishu-client';
import { Icon } from '../icons';
import AddField from './AddField';
import { PageLayers } from './layers';
import { ProjectOverview } from './ProjectOverview';
import { ChildBlock, DocumentBlock, FoldedBlocks, TodoBlock } from './lists';
import { Page, usePageValue, type Layer, type PageSource } from './page-context';
import type { PanelItems } from './panel-items';
import { Act, Block, MenuButton } from './parts';
import { WaitingBlock, WorkRows } from './rows';
import { useCloseTasks } from './task-actions';
import { UNFILED, type TaskDocument } from './waiting';
import './project-page.css';

interface Props {
  folder: { id: string; name: string; panel: FolderPanelData }; source: PageSource; items: PanelItems; feishu: ReturnType<typeof useFeishu>;
  token: string; mobile: boolean; visible: boolean; onClose?: () => void; onLaunch: (folderId: string) => void; openDocument: (id: string) => void;
  /** The document being read is to be worked from: the page asks who does it, `onHanded` ends that. */
  handing: TaskDocument | null; onHanded: (sent: boolean) => void;
  /** For the menu of the document being read. */
  actions: Ref<PageActions>;
}
export interface PageActions { makeMain: (document: TaskDocument) => Promise<boolean> }

/** The layer over the page. When it closes, the keyboard goes back to what opened it, or to the page if that is gone. */
function useLayer() {
  const [layer, setLayer] = useState<Layer | null>(null), root = useRef<HTMLDivElement>(null), opener = useRef<Element | null>(null);
  const show = useCallback((next: Layer | null) => {
    if (next) opener.current = document.activeElement;
    setLayer(next);
  }, []);
  useLayoutEffect(() => {
    // Somewhere else by now, for example in the terminal: leave it there
    if (layer || !opener.current || document.activeElement !== document.body) return;
    const back = opener.current instanceof HTMLElement && opener.current.isConnected && opener.current !== document.body ? opener.current : root.current!;
    opener.current = null;
    back.focus({ preventScroll: true });
  }, [layer]);
  return { layer, show, root };
}

/** One project on one page: what waits for the user, who does what, todos and documents (docs/project-page.md). */
export default function ProjectPage({ folder, source, items, feishu, token, mobile, visible, onClose, onLaunch, openDocument, handing, onHanded, actions }: Props) {
  const value = usePageValue(folder.id, source, token, mobile, visible), { p, work, folders } = value;
  const { layer: own, show, root } = useLayer(), [adding, setAdding] = useState(false);
  const { closing, close } = useCloseTasks(source.tasks, value);
  const page = useMemo(() => ({ ...value, openDocument, show, close, closing }), [value, openDocument, show, close, closing]);
  const layer: Layer | null = handing ? { kind: 'work-from', document: handing, onDone: () => onHanded(true) } : own;
  const unfiled = folder.id === UNFILED, { edit } = value.pageDocuments;
  useImperativeHandle(actions, () => ({ makeMain: document => edit({ action: 'main', document }) }), [edit]);
  const parent = folders.find(f => f.id === folders.find(other => other.id === folder.id)?.parentId);
  const empty = ![work.waiting, work.oldReviews, work.work, work.todos, work.quiet, work.documents, work.sessionDocuments, work.roots, work.suggested, work.children, work.done.tasks, work.done.todos].some(list => list.length);
  const connected = feishu.state?.connection === 'connected';
  return <Page.Provider value={page}>
    <div className="project-page" ref={root} tabIndex={-1} data-mobile={mobile} data-hidden={!visible}>
      <header className="pp-head page-header" inert={!!layer}>
        <div className="pp-title-side page-title">
          {mobile && <button type="button" className="pp-more" aria-label={p('back')} title={p('back')} onClick={onClose}><Icon name="arrow-left" size={18} /></button>}
          <h2>
            {parent && <button type="button" onClick={() => source.openFolder(parent.id)}>{parent.name} ›</button>}
            <span>{unfiled ? p('unfiled') : folder.name}</span>
          </h2>
        </div>
        {!unfiled && <button type="button" className="pp-act" onClick={() => onLaunch(folder.id)}><Icon name="plus" size={14} />{p('newSession')}</button>}
        {!unfiled && connected && <MenuButton label={p('more')} items={[{ label: p('createFeishu'), icon: 'book', onClick: () => void items.send({}, true) }]} />}
      </header>
      <div className="pp-scroll" inert={!!layer}>
        {!unfiled && !mobile && <AddField items={items} />}
        {items.error && <FeishuError error={items.error} />}
        {value.pageDocuments.error && <p className="pp-error" role="alert">{value.pageDocuments.error}</p>}
        {empty && <p className="pp-note pp-empty">{p(unfiled ? 'emptyUnfiled' : mobile ? 'emptyPhone' : 'empty')}</p>}
        <WaitingBlock />
        <ProjectOverview />
        {work.work.length > 0 && <Block title={p('work')}><WorkRows rows={work.work} /></Block>}
        <TodoBlock items={items} all={folder.panel.todos} />
        <DocumentBlock items={items} feishu={feishu} />
        <ChildBlock />
        <FoldedBlocks items={items} />
      </div>
      {!unfiled && mobile && <footer className="pp-foot" inert={!!layer}>
        {adding ? <AddField items={items} autoFocus onDone={() => setAdding(false)} /> : <Act onClick={() => setAdding(true)}><Icon name="plus" size={18} />{p('add')}</Act>}
      </footer>}
      <PageLayers layer={layer} onClose={() => handing ? onHanded(false) : show(null)} />
    </div>
  </Page.Provider>;
}

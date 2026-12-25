import { useMemo, useState } from 'react';
import { FeishuError } from '../FeishuSync';
import type { FolderPanelData } from '../FolderProjectPanel';
import type { useFeishu } from '../feishu-client';
import { Icon } from '../icons';
import AddField from './AddField';
import { PageLayers } from './layers';
import { ChildBlock, DocumentBlock, FoldedBlocks, TodoBlock } from './lists';
import { Page, usePageValue, type Layer, type PageSource } from './page-context';
import type { PanelItems } from './panel-items';
import { Act, Block, MenuButton } from './parts';
import { WaitingBlock, WorkRows } from './rows';
import { useCloseTasks } from './task-actions';
import { UNFILED } from './waiting';
import './project-page.css';

interface Props {
  folder: { id: string; name: string; panel: FolderPanelData }; source: PageSource; items: PanelItems; feishu: ReturnType<typeof useFeishu>;
  token: string; mobile: boolean; visible: boolean; onClose?: () => void; onLaunch: (folderId: string) => void; openDocument: (id: string) => void;
}

/** One project on one page: what waits for the user, who does what, todos and documents (docs/project-page.md). */
export default function ProjectPage({ folder, source, items, feishu, mobile, visible, onClose, onLaunch, openDocument }: Props) {
  const value = usePageValue(folder.id, source, mobile, visible), { p, work, folders } = value;
  const [layer, setLayer] = useState<Layer | null>(null), [adding, setAdding] = useState(false);
  const { closing, close } = useCloseTasks(source.tasks, value);
  const page = useMemo(() => ({ ...value, show: setLayer, close, closing }), [value, close, closing]);
  const unfiled = folder.id === UNFILED;
  const parent = folders.find(f => f.id === folders.find(other => other.id === folder.id)?.parentId);
  const empty = ![work.waiting, work.oldReviews, work.work, work.todos, work.quiet, work.documents, work.sessionDocuments, work.children, work.done.tasks, work.done.todos].some(list => list.length);
  const connected = feishu.state?.connection === 'connected';
  return <Page.Provider value={page}>
    <div className="project-page" data-mobile={mobile}>
      <header className="pp-head">
        {mobile && <button type="button" className="pp-more" aria-label={p('back')} title={p('back')} onClick={onClose}><Icon name="arrow-left" size={18} /></button>}
        <h2>
          {parent && <button type="button" onClick={() => source.openFolder(parent.id)}>{parent.name} ›</button>}
          <span>{unfiled ? p('unfiled') : folder.name}</span>
        </h2>
        {!unfiled && <button type="button" className="pp-act" onClick={() => onLaunch(folder.id)}><Icon name="plus" size={14} />{p('newSession')}</button>}
        {!unfiled && connected && <MenuButton label={p('more')} items={[{ label: p('createFeishu'), icon: 'book', onClick: () => void items.send({}, true) }]} />}
      </header>
      <div className="pp-scroll">
        {!unfiled && !mobile && <AddField items={items} />}
        {items.error && <FeishuError error={items.error} />}
        {empty && <p className="pp-note pp-empty">{p(unfiled ? 'emptyUnfiled' : mobile ? 'emptyPhone' : 'empty')}</p>}
        <WaitingBlock />
        {work.work.length > 0 && <Block title={p('work')}><WorkRows rows={work.work} /></Block>}
        <TodoBlock items={items} all={folder.panel.todos} />
        <DocumentBlock items={items} feishu={feishu} openDocument={openDocument} />
        <ChildBlock />
        <FoldedBlocks items={items} />
      </div>
      {!unfiled && mobile && <footer className="pp-foot">
        {adding ? <AddField items={items} autoFocus onDone={() => setAdding(false)} /> : <Act onClick={() => setAdding(true)}><Icon name="plus" size={18} />{p('add')}</Act>}
      </footer>}
      <PageLayers layer={layer} onClose={() => setLayer(null)} />
    </div>
  </Page.Provider>;
}

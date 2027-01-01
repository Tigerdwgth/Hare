import { FolderDocumentViewer } from './docs/FolderDocuments';
import { memo, useCallback, useContext, useEffect, useRef, useState, type CSSProperties } from 'react';
import { Icon } from './icons';
import { useTheme } from './theme';
import { useT } from './i18n/react';
import { useBackLayer } from './back-stack';
import { PROJECT_FRONT, savedDocument, saveDocument, type DocumentVisit, type DocumentNavigation } from './feishu';
import { HalfPlace } from './split/half-place';
import { useFeishu } from './feishu-client';
import FeishuEmbed from './FeishuEmbed';
import ExternalPage from './docs/ExternalPage';
import { FolderDocumentHeader } from './docs/FolderDocumentHeader';
import FolderLists from './project/FolderLists';
import ProjectPage, { type PageActions } from './project/ProjectPage';
import { PROJECT_MAIN } from './project/main-document';
import { usePanelItems } from './project/panel-items';
import { sessionDocumentRow } from './project/session-documents';
import type { PageSource } from './project/page-context';
import { fileToWorkFrom } from './project/document-work';
import { UNFILED, type DocumentPlace } from './project/waiting';
import { usePageText } from './project/text';
export interface Todo { id: string; text: string; createdAt: number; completedAt: number | null }
interface LocalDocument { kind: 'local'; id: string; machineId: string; path: string; name: string }
export type FolderDocument = FeishuDocument | LocalDocument;
export interface FeishuDocument { kind?: 'feishu' | 'web'; id: string; url: string; name: string; documentId?: string | null }
export interface FolderPanelData { todos: Todo[]; documents: (FeishuDocument | LocalDocument)[] }
interface Props {
  /** Which document is open. The desktop keeps it in the tab of the page (docs/doc-tabs.ts) */
  navigation?: DocumentNavigation; onNavigate?: (next: (navigation: DocumentNavigation) => DocumentNavigation) => void;
  /** The phone has no tabs: there it is kept here, for a page closed and opened again, and in the history entry for a reload */
  panelHistories?: Map<string, DocumentNavigation>; initialVisit?: DocumentVisit;
  folder: { id: string; name: string; panel: FolderPanelData }; token: string; mobile?: boolean; visible?: boolean;
  onClose?: () => void; onLaunch: (folderId: string) => void;
  /** What the project page needs besides the folder; missing when the relay has no project-page/1. */
  page?: PageSource;
}
const button: CSSProperties = { border: 'none', borderRadius: 'var(--hare-radius-sm)', padding: '4px 8px', background: 'var(--hare-hover)', color: 'inherit', cursor: 'pointer', font: 'inherit', flexShrink: 0 };
function FolderProjectPanel({ navigation: inTab, onNavigate, panelHistories, initialVisit, folder, token, mobile = false, visible = true, onClose, onLaunch, page }: Props) {
  const T = useTheme(), t = useT(), feishu = useFeishu(token, visible), half = useContext(HalfPlace)?.id;
  const items = usePanelItems(folder.id, token);
  const [own, setOwn] = useState<DocumentNavigation>(() => panelHistories?.get(folder.id) ?? (initialVisit ? { visits: [initialVisit], index: 0 } : PROJECT_FRONT));
  const navigation = onNavigate ? inTab ?? PROJECT_FRONT : own, setNavigation = onNavigate ?? setOwn;
  const visit = navigation.visits[navigation.index];
  const opened = visit && sessionDocumentRow(visit.documentId);
  const row = visit && (opened?.row ?? folder.panel.documents.find(item => item.id === visit.documentId));
  const selected = visit?.url && row ? { id: row.id, url: visit.url, name: '', kind: 'feishu' as const } : row;
  useEffect(() => { panelHistories?.set(folder.id, navigation); }, [panelHistories, folder.id, navigation]);
  // 手机上刷新页面回到正在看的文档：只记看得见的那个面板，切走时清掉
  useEffect(() => {
    if (onNavigate || !visible || !selected) return;
    saveDocument({ folderId: folder.id, visit, half });
    return () => { if (savedDocument()?.half === half) saveDocument(null); };
  }, [onNavigate, visible, visit, folder.id, selected?.id, half]);
  const [handing, setHanding] = useState<DocumentPlace | null>(null), p = usePageText(), pageActions = useRef<PageActions>(null);
  function openRow(documentId: string) {
    setNavigation(() => ({ visits: [{ documentId }], index: 0 }));
  }
  const follow = useCallback((target: Omit<DocumentVisit, 'documentId'>) => {
    setNavigation(({ visits, index }) => ({
      visits: [...visits.slice(0, index + 1), { documentId: visits[index].documentId, ...target }], index: index + 1,
    }));
  }, [setNavigation]);
  const followFeishu = useCallback((url: string) => follow({ url }), [follow]);
  const historyControls = <>
    <button data-history disabled={navigation.index === 0} aria-label={t('common.back')} title={t('common.back')} onClick={() => setNavigation(n => ({ ...n, index: n.index - 1 }))}><Icon name="arrow-left" /></button>
    <button data-history disabled={navigation.index + 1 >= navigation.visits.length} aria-label={t('project.forward')} title={t('project.forward')} onClick={() => setNavigation(n => ({ ...n, index: n.index + 1 }))}><Icon name="arrow-right" /></button>
  </>;
  const backToList = () => setNavigation(() => PROJECT_FRONT);
  useBackLayer(mobile && visible && !!selected, () => navigation.index > 0 ? setNavigation(n => ({ ...n, index: n.index - 1 })) : backToList());
  const panelActions = onClose && <button onClick={onClose} aria-label={t('project.close')} title={t('project.close')}><Icon name="close" /></button>;
  return <section data-folder-project-panel style={{ position: 'relative', display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0, background: T.bgBase, color: T.textPrimary, fontFamily: T.fontSans, fontSize: 13 }}>
    {!selected && !page && <header className="page-header" style={{ display: 'flex', alignItems: 'center', gap: 8, ...(!mobile && { padding: 12 }), background: T.bgPanel, borderBottom: `1px solid ${T.border}` }}>
      <strong className="page-title" style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{folder.name}</strong>
      <button type="button" style={{ ...button, minHeight: mobile ? 44 : 32, color: T.accent }} onClick={() => onLaunch(folder.id)}>{t('sessions.newSession')}</button>
      {onClose && <button style={button} onClick={onClose} aria-label={t('project.close')}><Icon name="close" size={14} /></button>}
    </header>}
    {selected?.kind === 'local' ? (<div style={{ display: handing ? 'none' : 'contents' }}>
      <FolderDocumentViewer key={JSON.stringify(visit)} visible={visible && !handing} entries={page && [
        { label: p('workFrom'), start: path => setHanding(fileToWorkFrom(selected.machineId, path)) },
        ...(folder.id === UNFILED ? [] : [{ feature: PROJECT_MAIN, label: p('makeMain'), start: (path: string) => void pageActions.current!.makeMain(fileToWorkFrom(selected.machineId, path)).then(backToList) }]),
      ]} visit={visit} machineId={selected.machineId} initialPath={visit.path ?? selected.path} initialHash={visit.hash} seq={visit.hash ? navigation.index : 0} initialSearch={visit.search} onLocalLink={(path, hash, search) => follow({path, hash, search})} folderId={opened ? null : folder.id} sessionId={opened?.from?.sessionId} mobile={mobile} actions={panelActions} historyControls={historyControls} onDocumentLink={followFeishu} onBack={backToList} />
    </div>) : selected ? (
      selected.kind === 'web' && !/(^|\.)(feishu\.cn|larksuite\.com)$/.test(new URL(selected.url).hostname)
        ? <><FolderDocumentHeader name={selected.name || selected.url} url={selected.url} externalLabel={t('docs.newTab')} onBack={backToList} actions={panelActions}/><ExternalPage key={selected.url} url={selected.url} title={selected.name} token={token}/></>
        : <FeishuEmbed key={selected.url} {...(opened ? { session: opened.from! } : { project: { folderId: folder.id, documentId: selected.id, url: visit.url } })} account={feishu.state} url={selected.url} name={selected.name} token={token} actions={panelActions} historyControls={historyControls} onDocumentLink={followFeishu} onBack={backToList} />
    ) : !page && <FolderLists folderId={folder.id} panel={folder.panel} items={items} feishu={feishu} mobile={mobile} openRow={openRow} />}
    {/* Stays while a document is read: the way back leads to the same place, with the same blocks open */}
    {page && <ProjectPage folder={folder} source={page} items={items} feishu={feishu} token={token} mobile={mobile} visible={visible && (!selected || !!handing)} handing={handing} onHanded={() => setHanding(null)} actions={pageActions} onClose={onClose} onLaunch={onLaunch} openDocument={openRow} />}
  </section>;
}

// Sessions change all the time; a panel that cannot be seen catches up when it is shown.
export default memo(FolderProjectPanel, (before, after) => (before.visible === false && after.visible === false)
  || (Object.keys({ ...before, ...after }) as (keyof Props)[]).every(key => Object.is(before[key], after[key])));

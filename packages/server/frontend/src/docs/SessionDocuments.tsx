import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import FeishuEmbed from '../FeishuEmbed';
import { Icon, type IconName } from '../icons';
import { useT } from '../i18n/react';
import { sessionKey } from '../session-key';
import { Docs } from './FolderDocsProvider';
import { AddToFolder } from './FolderDocuments';
import DocViewer from './DocViewer';
import MobileDocs from '../mobile/MobileDocs';
import ProjectDocsPanel from './ProjectDocsPanel';
import ExternalPage from './ExternalPage';
import { useShow, type ShowItem, type ShowSession } from './useSessionShow';
import './session-show.css';

const icons = { html: 'board', md: 'file-text', feishu: 'book', web: 'monitor' } as const;
type PanelProps = Omit<ComponentProps<typeof ProjectDocsPanel>, 'sessionId'> & ShowSession & {
  mobile?: boolean; recent?: boolean;
};
function Tool({label, icon, click}: {label: string; icon: IconName; click: () => void}) {
  return <button type="button" title={label} aria-label={label} onClick={click}><Icon name={icon} size={16}/></button>;
}
export default function SessionDocuments(props: PanelProps) {
  const show = useShow(), t = useT();
  const { mobile, machineId, sessionId, onClose, recent } = props;
  const ctx = useContext(Docs)!;
  const key = sessionKey(machineId, sessionId);
  const stack = show?.visits[key];
  const visit = stack?.at(-1), item = visit?.item;
  const entries = show?.states[key]?.entries;
  const [draft, setDraft] = useState(''), [error, setError] = useState('');
  const [historyOpen, setHistoryOpen] = useState(!!recent), [reload, setReload] = useState(0);
  const [libraryMounted, setLibraryMounted] = useState(!visit && !recent);
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const [siteUrl, setSiteUrl] = useState<{target: string; url: string} | null>(null);
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  useLayoutEffect(() => () => { request.current++; }, [machineId, sessionId]);
  const { open, navigate, acknowledge, foreground } = show!;
  const remember = useCallback((target: string, hash?: string, search?: string, title?: string) => {
    const generation = ++request.current;
    setBusy(true); setError('');
    void open({machineId,sessionId}, target, title, hash, search).then(next => {
      if (request.current !== generation) return;
      setDraft(''); setHistoryOpen(false);
      navigate({machineId,sessionId}, next);
    }).catch((err: Error) => { if (request.current === generation) setError(err.message); })
      .finally(() => { if (request.current === generation) setBusy(false); });
  }, [open, navigate, machineId, sessionId]);
  const saveSiteUrl = useCallback((url: string) => {
    if (item) setSiteUrl({target:item.target, url});
  }, [item]);
  useEffect(() => {
    if (props.visible && foreground && visit?.presentationId) {
      setHistoryOpen(false);
      acknowledge({machineId,sessionId}, visit.presentationId, true);
    }
  }, [props.visible, foreground, visit?.presentationId, machineId, sessionId, acknowledge]);
  useEffect(() => { if (!item && !historyOpen) setLibraryMounted(true); }, [item, historyOpen]);
  const back = () => {
    if (historyOpen) { if (mobile && recent && !item) onClose(); else setHistoryOpen(false); }
    else if (mobile && stack?.length === 1) onClose();
    else show!.back({machineId,sessionId});
  };
  useEffect(() => {
    if (!mobile || (!item && !historyOpen)) return;
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [mobile, item, historyOpen, onClose]);
  const local = item && (item.kind === 'html' || item.kind === 'md');
  const documentUrl = item && (local ? '/?' + new URLSearchParams({machine:machineId,session:sessionId,document:item.target}) : item.target);
  const external = item?.kind === 'html' && siteUrl?.target === item.target ? siteUrl.url : documentUrl;
  const libraryProps = { ...props, visible: props.visible && !item && !historyOpen,
    onShowDoc: show?.enabled ? remember : undefined };
  const list = mobile ? <MobileDocs {...libraryProps} /> : <ProjectDocsPanel {...libraryProps} />;
  if (!show?.enabled) return list;
  const change = (row: ShowItem, pinned?: boolean) => {
    setError('');
    void show.change({machineId,sessionId},row.target,pinned).catch((err: Error) => setError(err.message));
  };
  return <section className="session-show" data-session-show>
    <form className="show-open" onSubmit={e => { e.preventDefault(); if (draft.trim()) remember(draft.trim()); }}>
      <Icon name="folder-open" size={15}/>
      <input aria-label={t('docs.showPath')} placeholder={t('docs.showPath')} value={draft} onChange={e => setDraft(e.target.value)} />
      {draft && <button disabled={busy} title={t('docs.showOpen')} aria-label={t('docs.showOpen')}><Icon name="corner-down-left" size={15}/></button>}
      <button type="button" aria-expanded={historyOpen} onClick={() => setHistoryOpen(v => !v)}><Icon name="restore" size={14}/>{t('docs.showRecent')}</button>
    </form>
    {error && <div role="alert" className="show-message">{error}</div>}
    {(historyOpen || item) && <header className="show-header">
      <Tool label={t('common.back')} icon="arrow-left" click={back}/>
      <strong title={historyOpen ? undefined : item!.target}>{historyOpen ? t('docs.showRecent') : item!.title}</strong>
      {!historyOpen && <>
        <div ref={setToolbar} />
        <Tool label={t('common.refresh')} icon="refresh" click={() => setReload(n => n + 1)}/>
        <a href={external!} target="_blank" rel="noopener noreferrer" title={t('docs.newTab')} aria-label={t('docs.newTab')}><Icon name="external" size={16}/></a>
        <AddToFolder key={item!.target} machineId={machineId} sessionId={sessionId} path={item!.target} showItem={item}/>
      </>}
      {!mobile && <button type="button" onClick={props.onToggleExpand}>{t(props.expanded ? 'docs.sideBySide' : 'docs.expand')}</button>}
      <Tool label={t('docs.closePanel')} icon="close" click={onClose}/>
    </header>}
    {historyOpen && <div className="show-history">
      {!entries ? <p>{t('common.loading')}</p> : !entries.length ? <p>{t('docs.showEmpty')}</p> :
        entries.toSorted((left, right) => Number(right.pinned) - Number(left.pinned)).map(row => <div className="show-history-row" key={row.target}>
          <Icon name={icons[row.kind]} size={18}/>
          <button className="show-history-title" title={row.target} onClick={() => remember(row.target, undefined, undefined, row.title)}>
            <strong>{row.title}</strong><small>{row.target}</small>
          </button>
          <time dateTime={new Date(row.at).toISOString()}>{new Intl.DateTimeFormat(t.locale, {month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'}).format(row.at)}</time>
          <Tool label={t(row.pinned ? 'docs.showUnpin' : 'docs.showPin')} icon={row.pinned ? 'pin-off' : 'pin'} click={() => change(row,!row.pinned)}/>
          <Tool label={t('docs.showRemove')} icon="trash" click={() => change(row)}/>
        </div>)}
    </div>}
    {libraryMounted && <div className="show-library" hidden={!!item || historyOpen}>{list}</div>}
    {item && !historyOpen && <div className="show-body" key={JSON.stringify([item.target,reload])} data-show-content={item.kind}>
      {local && <DocViewer client={props.client} machineId={machineId} path={item.target} sessionId={sessionId}
        hash={visit.hash} search={visit.search} assetCwd={item.target.slice(0,item.target.lastIndexOf('/')) || '/'}
        includeProjectRoot visible={props.visible} touch={mobile} sitePreview={props.sitePreview}
        sessionToolbar={toolbar} onSiteUrl={saveSiteUrl}
        onOpenDoc={remember} onDocumentLink={remember} onInsertPath={props.onInsertPath} />}
      {item.kind === 'web' && <ExternalPage url={item.target} title={item.title} token={ctx.token}/>}
      {item.kind === 'feishu' && <FeishuEmbed session={{machineId,sessionId}} hideHeader url={item.target} name={item.title}
        token={ctx.token} onBack={back} onDocumentLink={remember}/>}
    </div>}
  </section>;
}

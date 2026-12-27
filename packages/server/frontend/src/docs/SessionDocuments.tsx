import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type KeyboardEvent, type ReactNode } from 'react';
import FeishuEmbed from '../FeishuEmbed';
import MarkdownPreview from '../MarkdownPreview';
import { Icon, type IconName } from '../icons';
import { useT } from '../i18n/react';
import ErrorText from '../ErrorText';
import { BackLayer } from '../back-stack';
import { useEscape } from '../useDialogFocus';
import { basename } from '../path-utils';
import { sessionKey } from '../session-key';
import { Docs } from './FolderDocsProvider';
import { AddToFolder } from './FolderDocuments';
import { AnnotationPanel } from './AnnotationPanel';
import DocViewer from './DocViewer';
import MobileDocs from '../mobile/MobileDocs';
import ProjectDocsPanel from './ProjectDocsPanel';
import ExternalPage from './ExternalPage';
import { isHome } from './home';
import { siteSupport } from './site-preview';
import { UNFILED } from '../project/waiting';
import { NO_SESSION, type DocTab, type ShowTab, type TabGroup } from './doc-tabs';
import { useShow, type ShowItem, type ShowSession } from './useSessionShow';
import useOpenDocument, { type Open } from './useOpenDocument';
import './session-show.css';

// 终端右边的面板（docs/project-docs.md 第 1 节）：最上面一排标签，第一个固定是这个会话的「清单」，其余是开着的文档、看板、网页和项目文件夹。
// 开着的标签一直挂着，切走只是看不见：iframe 和飞书文档不会重新加载，滚动位置也还在。
// 看不见用 visibility 而不是 display：后者会丢掉 iframe 里的布局。刷新页面后恢复的标签点到才加载。

const icons = { html: 'board', md: 'file-text', feishu: 'book', web: 'monitor' } as const;
const NO_TABS: TabGroup = { tabs: [], active: null };
type Client = ComponentProps<typeof ProjectDocsPanel>['client'];

interface Props {
  /** null：没有打开会话，只有从侧栏打开的标签，没有清单。 */
  session: ShowSession | null;
  client: Client;
  /** 会话所在项目的目录；空串表示没有。 */
  cwd: string;
  visible: boolean;
  mobile?: boolean;
  /** 打开时先看「最近展示」。 */
  recent?: boolean;
  expanded?: boolean;
  /** 够宽：旧 relay 没有标签功能时，清单放在文档左边。 */
  wide?: boolean;
  onToggleExpand?: () => void;
  onClose: () => void;
  onInsertPath?: (path: string) => boolean;
  renderProject?: (folderId: string, visible: boolean, onClose: () => void) => ReactNode;
}

function Tool({ label, icon, click }: { label: string; icon: IconName; click: () => void }) {
  return <button type="button" title={label} aria-label={label} onClick={click}><Icon name={icon} size={16} /></button>;
}

export default function SessionDocuments(props: Props) {
  const { session, visible, mobile, expanded, onToggleExpand, onClose, renderProject } = props;
  const t = useT(), show = useShow()!, ctx = useContext(Docs)!;
  const { docTabs } = show;
  const scope = session ? sessionKey(session.machineId, session.sessionId) : NO_SESSION;
  const group = docTabs.groups[scope] ?? NO_TABS;
  // 文件夹已经被删掉的标签不再显示；树还没到手时先留着
  const tabs = group.tabs.filter(tab => tab.kind !== 'project' || !ctx.folders || tab.folderId === UNFILED || ctx.folders.some(f => f.id === tab.folderId));
  const active = tabs.some(tab => tab.id === group.active) ? group.active : session ? null : tabs[0]?.id ?? null;
  const [mounted, setMounted] = useState<ReadonlySet<string | null>>(() => new Set([active]));
  if (!mounted.has(active)) setMounted(new Set(mounted).add(active));

  const strip = useRef<HTMLDivElement>(null);
  // 当前标签滚进可见范围。不用 scrollIntoView：它会连外层一起滚
  useLayoutEffect(() => {
    const list = strip.current!, tab = list.querySelector<HTMLElement>('[data-active="true"]');
    if (!tab) return;
    if (tab.offsetLeft < list.scrollLeft) list.scrollLeft = tab.offsetLeft;
    else if (tab.offsetLeft + tab.offsetWidth > list.scrollLeft + list.clientWidth) list.scrollLeft = tab.offsetLeft + tab.offsetWidth - list.clientWidth;
  }, [active, tabs.length]);

  // 键盘点开一篇、切标签时，原来的焦点跟着旧面板藏起来了：交给露出来的那个，方向键接着能滚
  const panels = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const box = panels.current!, left = document.activeElement?.closest<HTMLElement>('.doc-tab-panel');
    if (!left || !box.contains(left) || left.dataset.active === 'true') return;
    const next = box.querySelector<HTMLElement>(':scope > [data-active="true"]');
    (next?.querySelector<HTMLElement>('[data-doc-scroll]') ?? next)?.focus({ preventScroll: true });
  }, [active]);

  const order = [...(session ? [null] : []), ...tabs.map(tab => tab.id)];
  function onKeyDown(event: KeyboardEvent) {
    const at = order.indexOf(active);
    const next = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: order.length - 1 }[event.key];
    if (next !== undefined) {
      event.preventDefault();
      const id = order[(next + order.length) % order.length];
      docTabs.select(scope, id);
      strip.current!.querySelector<HTMLElement>(`[data-tab="${id ?? 'list'}"]`)!.focus();
    } else if (event.key === 'Delete' && active) docTabs.close(scope, active);
  }

  // 手机上从清单点开的文档，先退回清单；agent 展示时直接打开的（清单还没露过面），退回终端
  const toList = !!mobile && active !== null && mounted.has(null);
  const back = toList ? () => docTabs.select(scope, null) : onClose;
  // 手机上硬件键盘的 Esc 和返回键一样；桌面上 Esc 只退出展开
  const leave = mobile ? back : expanded ? onToggleExpand : undefined;
  useEscape(visible ? leave : undefined);

  const panel = (id: string | null, content: ReactNode) => mounted.has(id) && (
    <div key={id ?? 'list'} role="tabpanel" tabIndex={-1} className="doc-tab-panel" data-active={id === active} aria-hidden={id !== active}>{content}</div>
  );
  return <section className="session-show" data-session-show data-mobile={mobile}>
    {visible && toList && <BackLayer onBack={back} />}
    <header className="doc-tabs page-header">
      {mobile && <button type="button" className="doc-tabs-back" onClick={back}><Icon name="arrow-left" size={16} />{t('common.back')}</button>}
      <div role="tablist" aria-label={t('docs.tabs')} className="doc-tabs-list" ref={strip} onKeyDown={onKeyDown}>
        {session && <Tab id={null} active={active === null} icon="sessions" title={t('docs.list')} onSelect={() => docTabs.select(scope, null)} />}
        {tabs.map(tab => <Tab key={tab.id} id={tab.id} active={tab.id === active} {...labelOf(tab, ctx.folders, t('sessions.unfiled'))}
          onSelect={() => docTabs.select(scope, tab.id)} onClose={() => docTabs.close(scope, tab.id)} />)}
      </div>
      {!mobile && <>
        {onToggleExpand && <button type="button" className="doc-tabs-action" title={t(expanded ? 'docs.sideBySideTitle' : 'docs.expandTitle')} onClick={onToggleExpand}>
          {t(expanded ? 'docs.sideBySide' : 'docs.expand')}</button>}
        <Tool label={t('docs.closePanel')} icon="arrow-right-to-line" click={onClose} />
      </>}
    </header>
    <div className="doc-tab-panels" ref={panels}>
      {session && panel(null, <DocumentList {...props} session={session} scope={scope} visible={visible && active === null} />)}
      {tabs.map(tab => panel(tab.id, tab.kind === 'project' ? <ProjectTab render={renderProject!} folderId={tab.folderId} visible={visible && tab.id === active} scope={scope} id={tab.id} close={docTabs.close} />
        : tab.kind === 'file' ? <MarkdownPreview client={props.client} machineId={tab.machineId} path={tab.path} selectionSeq={tab.seq}
          visible={visible && tab.id === active} onInsertPath={session ? props.onInsertPath : undefined}
          sitePreview={siteSupport(ctx.features, ctx.machines.find(m => m.machineId === tab.machineId))} />
        : <ShownDocument {...props} session={session!} scope={scope} tab={tab} visible={visible && tab.id === active} />))}
    </div>
  </section>;
}

/** 每个标签一个引用不变的 onClose：项目面板是 memo 的，别的会话、开发机一有动静不用跟着重画。 */
function ProjectTab({ render, folderId, visible, scope, id, close }: {
  render: NonNullable<Props['renderProject']>; folderId: string; visible: boolean; scope: string; id: string; close: (scope: string, id: string) => void;
}) {
  const onClose = useCallback(() => close(scope, id), [close, scope, id]);
  return render(folderId, visible, onClose);
}

function labelOf(tab: DocTab, folders: { id: string; name: string }[] | null, unfiled: string): { icon: IconName; title: string; hint: string } {
  if (tab.kind === 'project') {
    const name = tab.folderId === UNFILED ? unfiled : folders?.find(f => f.id === tab.folderId)?.name ?? '';
    return { icon: 'folder', title: name, hint: name };
  }
  if (tab.kind === 'file') return { icon: 'file-text', title: basename(tab.path), hint: tab.path };
  const { item } = tab.visits.at(-1)!;
  return { icon: icons[item.kind], title: item.title, hint: `${item.title}\n${item.target}` };
}

function Tab({ id, active, icon, title, hint, onSelect, onClose }: {
  id: string | null; active: boolean; icon: IconName; title: string; hint?: string; onSelect: () => void; onClose?: () => void;
}) {
  const t = useT();
  return <div className="doc-tab" data-active={active}
    // 中键关闭；按下时拦掉浏览器的自动滚动
    onMouseDown={event => { if (event.button === 1) event.preventDefault(); }}
    onAuxClick={event => { if (event.button === 1) onClose?.(); }}>
    <button type="button" role="tab" data-tab={id ?? 'list'} aria-selected={active} tabIndex={active ? 0 : -1} title={hint} onClick={onSelect}>
      <Icon name={icon} size={14} /><span>{title}</span>
    </button>
    {onClose && <button type="button" className="doc-tab-close" tabIndex={-1} title={t('docs.closeTab')} aria-label={t('docs.closeTabNamed', { title })} onClick={onClose}>
      <Icon name="close" size={12} /></button>}
  </div>;
}

/** 第一个标签：打开路径或链接、最近展示、项目文档清单。点开的都进新标签。 */
function DocumentList(props: Props & { session: ShowSession; scope: string }) {
  const { session: { machineId, sessionId }, mobile, recent, wide, visible, client, cwd, onInsertPath } = props;
  const t = useT(), show = useShow()!, ctx = useContext(Docs)!;
  const entries = show.states[props.scope]?.entries;
  const attached = entries?.filter(row => row.pinned), recentRows = entries?.filter(row => !row.pinned);
  const [draft, setDraft] = useState('');
  const [historyOpen, setHistoryOpen] = useState(!!recent);
  const sitePreview = siteSupport(ctx.features, ctx.machines.find(m => m.machineId === machineId));
  const { openDocument: present, pending, error, setError } = useOpenDocument({ machineId, sessionId }, {
    client, cwd, visible, sitePreview, onOpen: visit => { setDraft(''); show.navigate({ machineId, sessionId }, visit); },
  });
  const change = (row: ShowItem, pinned?: boolean) => {
    setError('');
    void show.change({ machineId, sessionId }, row.target, pinned).catch((err: Error) => setError(err.message));
  };
  const library = { client, machineId, sessionId, cwd: isHome(cwd) ? '' : cwd, onInsertPath, visible: visible && !historyOpen,
    sitePreview, onShowDoc: show.enabled ? present : undefined, pendingPath: pending };
  return <>
    {show.enabled && <form className="show-open" onSubmit={e => { e.preventDefault(); if (draft.trim()) present(draft.trim()); }}>
      <Icon name="folder-open" size={15} />
      <input aria-label={t('docs.showPath')} placeholder={t('docs.showPath')} value={draft} onChange={e => setDraft(e.target.value)} />
      {draft && <button disabled={pending !== null} title={t('docs.showOpen')} aria-label={t('docs.showOpen')}><Icon name="corner-down-left" size={15} /></button>}
      <button type="button" aria-pressed={historyOpen} onClick={() => setHistoryOpen(v => !v)}><Icon name="restore" size={14} />{t('docs.showRecent')}</button>
    </form>}
    {error && <ErrorText><span className="show-error">{error}<Tool label={t('common.close')} icon="close" click={() => setError('')} /></span></ErrorText>}
    {/* 挂在会话上的文档（置顶项）常驻清单顶部；最近展示只列没挂上的 */}
    {!!attached?.length && <section className="show-history show-attached" aria-label={t('docs.attached')}>
      <h3>{t('docs.attached')}</h3>
      {attached.map(row => <Row key={row.target} row={row} present={present} change={change} busy={pending === row.target} />)}
    </section>}
    {historyOpen && <div className="show-history">
      {!entries ? <p>{t('common.loading')}</p> : !recentRows!.length ? <p>{t('docs.showEmpty')}</p> :
        recentRows!.map(row => <Row key={row.target} row={row} present={present} change={change} busy={pending === row.target} />)}
    </div>}
    <div className="show-library" hidden={historyOpen}>{mobile ? <MobileDocs {...library} /> : <ProjectDocsPanel {...library} wide={wide} />}</div>
  </>;
}

function Row({ row, present, change, busy }: {
  row: ShowItem; present: Open; busy: boolean; change: (row: ShowItem, pinned?: boolean) => void;
}) {
  const t = useT();
  return <div className="show-history-row doc-opening" aria-busy={busy}>
    <Icon name={icons[row.kind]} size={18} />
    <button className="show-history-title" title={row.target} onClick={() => present(row.target, undefined, undefined, row.title)}>
      <strong>{row.title}</strong><small>{row.target}</small>
    </button>
    <time dateTime={new Date(row.at).toISOString()}>{new Intl.DateTimeFormat(t.locale, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(row.at)}</time>
    <Tool label={t(row.pinned ? 'docs.showUnpin' : 'docs.showPin')} icon={row.pinned ? 'pin-off' : 'pin'} click={() => change(row, !row.pinned)} />
    {!row.pinned && <Tool label={t('docs.showRemove')} icon="trash" click={() => change(row)} />}
  </div>;
}

/** Markdown 可以写批注（和从项目里打开时是同一份）。没有批注时不占地方，选中文字才出现「批注」。 */
function Annotated({ on, machineId, sessionId, path, client, children }: { on: boolean; machineId: string; sessionId: string; path: string; client: Client; children: ReactNode }) {
  const { machines, sessions } = useContext(Docs)!;
  if (!on) return children;
  return <AnnotationPanel quiet ws={client.ws} machineId={machineId} path={path} sessions={sessions}
    online={!!machines.find(m => m.machineId === machineId)?.capabilities?.includes('local-docs/1')}
    folderId={sessions.find(s => s.machineId === machineId && s.sessionId === sessionId)?.folderId ?? null}>{children}</AnnotationPanel>;
}

/** 一份开着的文档、看板或网页。 */
function ShownDocument({ session: { machineId, sessionId }, scope, tab, visible, mobile, client, cwd, onInsertPath }: Props & { session: ShowSession; scope: string; tab: ShowTab }) {
  const t = useT(), ctx = useContext(Docs)!;
  const { docTabs, acknowledge, foreground } = useShow()!;
  const { follow, back } = docTabs, tabId = tab.id;
  const visit = tab.visits.at(-1)!, { item, presentationId } = visit;
  const [reload, setReload] = useState(0);
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const [siteUrl, setSiteUrl] = useState<{ target: string; url: string } | null>(null);
  const sitePreview = siteSupport(ctx.features, ctx.machines.find(m => m.machineId === machineId));
  const { openDocument: onLink, pending, error, setError } = useOpenDocument({ machineId, sessionId }, {
    client, cwd, visible, sitePreview, onOpen: next => follow(scope, tabId, next),
  });
  const goBack = useCallback(() => back(scope, tabId), [back, scope, tabId]);
  const saveSiteUrl = useCallback((url: string) => setSiteUrl({ target: item.target, url }), [item.target]);
  useEffect(() => {
    if (visible && foreground && presentationId) acknowledge({ machineId, sessionId }, presentationId, true);
  }, [visible, foreground, presentationId, machineId, sessionId, acknowledge]);
  const local = item.kind === 'html' || item.kind === 'md';
  const documentUrl = local ? '/?' + new URLSearchParams({ machine: machineId, session: sessionId, document: item.target }) : item.target;
  const external = item.kind === 'html' && siteUrl?.target === item.target ? siteUrl.url : documentUrl;
  return <>
    <header className="show-header">
      {tab.visits.length > 1 && <Tool label={t('docs.back')} icon="arrow-left" click={goBack} />}
      <strong title={item.target}>{item.title}</strong>
      <div ref={setToolbar} />
      <Tool label={t('common.refresh')} icon="refresh" click={() => setReload(n => n + 1)} />
      <a href={external} target="_blank" rel="noopener noreferrer" title={t('docs.newTab')} aria-label={t('docs.newTab')}><Icon name="external" size={16} /></a>
      <AddToFolder key={item.target} machineId={machineId} sessionId={sessionId} path={item.target} showItem={item} />
      <Tool label={t('docs.closeTab')} icon="close" click={() => docTabs.close(scope, tabId)} />
    </header>
    {error && <ErrorText><span className="show-error">{error}<Tool label={t('common.close')} icon="close" click={() => setError('')} /></span></ErrorText>}
    {/* 本机文档的「刷新」由查看器自己重读，不重新挂：滚动位置还在，也不闪 */}
    <div className="show-body" key={JSON.stringify([item.target, local ? 0 : reload])} data-show-content={item.kind}>
      {local && <Annotated on={item.kind === 'md'} machineId={machineId} sessionId={sessionId} path={item.target} client={client}><DocViewer client={client} machineId={machineId} path={item.target} sessionId={sessionId}
        hash={visit.hash} seq={visit.seq} search={visit.search} assetCwd={item.target.slice(0, item.target.lastIndexOf('/')) || '/'}
        includeProjectRoot visible={visible} touch={mobile} sitePreview={sitePreview} visit={visit} reload={reload} busy={pending !== null}
        sessionToolbar={toolbar} onSiteUrl={saveSiteUrl}
        onOpenDoc={onLink} onDocumentLink={onLink} onInsertPath={onInsertPath} /></Annotated>}
      {item.kind === 'web' && <ExternalPage url={item.target} title={item.title} token={ctx.token} />}
      {item.kind === 'feishu' && <FeishuEmbed session={{ machineId, sessionId }} hideHeader url={item.target} name={item.title}
        token={ctx.token} onBack={goBack} onDocumentLink={onLink} />}
    </div>
  </>;
}

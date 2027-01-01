import { createPortal } from 'react-dom';
import { FolderDocumentTools } from './FolderDocumentHeader';
import { AddToFolder } from './FolderDocuments';
import { Docs } from './FolderDocsProvider';
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { AnnotationRefresh } from './AnnotationPanel';
import { useTheme } from '../theme';
import { copyTextToClipboard } from '../clipboard';
import { docKindOf, displayPath } from './doc-paths';
import MarkdownDoc from './MarkdownDoc';
import { HEADING_ID_PREFIX } from './markdown-blocks';
import HtmlDoc from './HtmlDoc';
import SiteFrame from './SiteFrame';
import { useT } from '../i18n/react';
import { Icon } from '../icons';
import { FeishuToolbar } from '../FeishuSync';
import useDocContent from './useDocContent';
import useDocScroll from './doc-scroll';
import { useDocChanges } from './doc-seen';
import { prefetchDoc } from './doc-store';
import { firstHeading, pageTitle } from '../../../../../lib/doc-heading.mts';
import { FramePage } from './frame-page';
import { onTablet } from '../mobile/tablet-halves';
import Enlarged from './Enlarged';
import { DocProgress, DocError } from './DocFeedback';

// 一篇文档的查看器：读正文、渲染（markdown / HTML）、目录、盯着文件变化自动刷新、把路径交给 agent。
// 文档面板、「目录」Tab 的预览、手机版的文档页用的都是它。
//
// HTML 有两条路（docs/project-docs.md 第 11 节）：relay 与这台开发机的 daemon 都支持时**直接浏览**（SiteFrame：
// iframe 指向 relay 上的真实地址，相对资源、fetch、模块脚本、页间跳转都照常）；有一端是旧版本时退回**单文件方式**
//（HtmlDoc：正文经 read_file 读回来，图片 / 样式 / 脚本内联成 data: URL 塞进 srcdoc），并在上方说明原因。

const FLASH_MS = 2500;              // 「已复制」这类一句话提示留多久
const TOC_OPEN_KEY = 'hare-docs-toc-open';
const EXTERNAL_URL = /^(https?:|mailto:|\/\/)/i;

const loadTocOpen = () => localStorage.getItem(TOC_OPEN_KEY) === '1';

// 标题栏按钮。touch：手机上放大到手指好点的尺寸
const headerBtn = (T, touch, active = false) => ({
  background: active ? T.accentDim : T.bgCard,
  border: `1px solid ${active ? T.borderAccent : T.border}`,
  color: active ? T.accent : T.textSecondary,
  borderRadius: T.radiusSm, cursor: 'pointer',
  padding: touch ? '8px 12px' : '3px 9px', fontSize: touch ? '0.82rem' : T.fontCaption, fontFamily: T.fontSans,
  whiteSpace: 'nowrap', flexShrink: 0,
});

/**
 * @param {object} props
 * @param {HTMLElement | null} [props.folderToolbar]
 * @param {HTMLElement | null} [props.sessionToolbar]
 * @param {{ feature?: string, label: string, start: (path: string) => void }[]} [props.entries]  项目页能拿这份文档做的事（按这份做、设为项目文档）；要 relay 认得的带 feature，它不认得就不显示
 * @param {(title: string | null) => void} [props.onTitle]  文档自己的标题，给外面的标题栏
 * @param {(url: string) => void} [props.onSiteUrl]
 * @param {boolean} [props.annotated]
 * @param {boolean} [props.bridged]  从会话、「目录」打开的 HTML：有目录、能写批注，页间跳转照旧留在 iframe 里
 * @param {import('./doc-store').DocClient} props.client      文档客户端（doc-client.js）
 * @param {string} props.machineId
 * @param {string} props.path        文档在开发机上的绝对路径
 * @param {string} [props.hash]      打开后滚到哪个标题（链接里 # 后面的部分）
 * @param {string} [props.search]    HTML 地址的查询串（含问号）
 * @param {number} [props.seq]       每次跳转都变的序号：同一篇、同一个锚点再点一次也要再滚一次
 * @param {object} [props.visit]     打开这篇的那一步（标签里的一次访问、跳转记录里的一项）：退回来时接着看上次的地方
 * @param {number} [props.reload]    外面的「刷新」按钮每点一次加一
 * @param {boolean} [props.busy]     外面正在打开从这里点的链接
 * @param {string} [props.root]      项目根（显示相对路径、解 `/docs/a.md` 这种链接用）
 * @param {boolean} [props.includeProjectRoot] 从文件夹打开时由开发机解析项目根
 * @param {string} props.assetCwd    读图片等资源时用来定项目根的目录
 * @param {boolean} props.visible    面板看不见时不轮询
 * @param {(url: string) => void} [props.onDocumentLink]
 * @param {(path: string, hash: string, search?: string) => void} props.onOpenDoc  点了指向别的文档的链接
 * @param {() => void} [props.onBack]         退回上一篇；不给就没有返回按钮
 * @param {(path: string) => boolean} [props.onInsertPath]  把路径敲进会话的终端，返回发出去了没有（没发出去由调用方提示）；
 *        不给就没有这个按钮
 * @param {React.ReactNode} [props.actions]   标题栏最右边由外面放的按钮（展开 / 关闭）
 * @param {boolean} [props.touch]             手机上：标题栏按钮放大
 * @param {import('./site-preview').SiteSupport} [props.sitePreview]  HTML 走直接浏览还是单文件方式（site-preview.ts 的 siteSupport）
 * @param {string} [props.sessionId]          从会话打开时的会话：申请预览凭据时 relay 按它的归属校验
 */
export default function DocViewer(props) {
  return <Document key={JSON.stringify([props.machineId, props.path])} {...props} />;
}

function Document({
  client, machineId, path, annotated = false, bridged = false, hash = '', search = '', seq = 0, visit, reload = 0, busy: opening = false, root: sessionRoot,
  includeProjectRoot = false, assetCwd, visible,
  onOpenDoc, onDocumentLink, onBack, onInsertPath, entries, actions, folderToolbar, sessionToolbar, onSiteUrl, onTitle, touch = false,
  sitePreview = /** @type {import('./site-preview').SiteSupport} */ ({ mode: 'legacy', reason: null }), sessionId,
}) {
  const T = useTheme();
  const t = useT();
  const refreshAnnotations = useContext(AnnotationRefresh), features = useContext(Docs)?.features;
  const kind = docKindOf(path);
  // 直接浏览：正文不经 read_file，由 SiteFrame 自己申请凭据、自己盯文件变化。
  // 已经在直接浏览的，机器掉线、刚连回来时照旧留着
  const [wasSite, setWasSite] = useState(sitePreview.mode === 'site');
  const site = sitePreview.mode === 'site' || (wasSite && !!sitePreview.waiting);
  if (site !== wasSite) setWasSite(site);
  const direct = kind === 'html' && site;
  const online = sitePreview.mode === 'site';
  const legacyNote = kind === 'html' && !site && sitePreview.mode === 'legacy' ? sitePreview.reason : null;
  const [siteUrl, setSiteUrl] = useState(null);
  useEffect(() => { if (siteUrl && onSiteUrl) onSiteUrl(siteUrl); }, [siteUrl, onSiteUrl]);
  const [ownReload, setOwnReload] = useState(0);
  const reloadSeq = ownReload + reload;
  const { doc, verified, error, refreshError, setRefreshError, updated, setUpdated, busy: reading, loadAsset } = useDocContent({
    client, machineId, path, sessionId, assetCwd, includeProjectRoot, skip: direct, visible, reloadSeq,
  });
  const root = sessionRoot ?? doc?.projectRoot;
  // 直接浏览的页面自己报标题和目录（annotation-bridge.mts）
  const frame = useContext(FramePage), page = frame?.page;
  const title = useMemo(() => (doc ? (kind === 'html' ? pageTitle(doc.content) : firstHeading(doc.content)) : page?.title) || null, [doc, kind, page]);
  useEffect(() => { onTitle?.(title); }, [title, onTitle]);
  const [flash, setFlash] = useState(null);
  const [mdToc, setToc] = useState([]);
  const toc = useMemo(() => {
    const entries = kind === 'html' ? (page?.headings ?? []).map((heading, i) => ({ ...heading, id: `${i}` })) : mdToc;
    const top = Math.min(...entries.map(entry => entry.level));
    return entries.map(entry => ({ ...entry, depth: entry.level - top }));
  }, [kind, page, mdToc]);
  // 手机上目录是盖在正文上的一层：每次进来都先收着，点了一项就收起；桌面上开关状态按浏览器记住
  const [tocOpen, setTocOpen] = useState(() => !touch && loadTocOpen());
  const [skipped, setSkipped] = useState([]);
  const [skippedOpen, setSkippedOpen] = useState(false);
  const scrollRef = useRef(null);
  const ready = direct || doc !== null;
  const { scrollToAnchor, grown } = useDocScroll(scrollRef, { ready: ready && !direct, hash, seq, visit });
  const { count: changes, drawn, next: nextChange, clear: clearChanges } = useDocChanges(scrollRef, { machineId, path, mtime: doc?.mtime, content: doc?.content, confirmed: verified, visible });

  // 键盘点开的文档：原来的焦点跟着清单一起藏起来了，由标签面板接着（SessionDocuments），正文一出来就交给它，方向键、PageDown 直接能滚
  useEffect(() => {
    const box = scrollRef.current;
    if (box && document.activeElement?.matches('.doc-tab-panel') && document.activeElement.contains(box)) box.focus({ preventScroll: true });
  }, [ready]);

  const showFlash = useCallback((text) => setFlash({ text, at: Date.now() }), []);
  useEffect(() => {
    if (!flash) return undefined;
    const timer = setTimeout(() => setFlash(null), FLASH_MS);
    return () => clearTimeout(timer);
  }, [flash]);

  const copyPath = useCallback((target, okText) => {
    copyTextToClipboard(target, {
      onSuccess: () => showFlash(okText),
      onFailure: () => showFlash(t('docs.copyBlocked', { path: target })),
    });
  }, [showFlash, t]);

  const navigate = useCallback((target) => {
    if (target.type === 'anchor') {
      scrollToAnchor(target.hash);
    } else if (target.type === 'external') {
      // 只有 HTML 文档里的链接会走到这里（markdown 的站外链接自己就是开新标签页的 <a>）
      if (EXTERNAL_URL.test(target.url)) window.open(target.url, '_blank', 'noopener,noreferrer');
    } else if (target.kind) {
      onOpenDoc(target.path, target.hash, target.search);
    } else {
      copyPath(target.path, t('docs.notDocCopied', { path: displayPath(target.path, root) }));
    }
  }, [scrollToAnchor, onOpenDoc, copyPath, root, t]);
  // 指针移到链接上就先读：点下去时多半已经在手里了
  const prefetch = useCallback(
    (target) => { if (target.kind === 'md') prefetchDoc(client, machineId, target.path, { sessionId, includeProjectRoot }); },
    [client, machineId, sessionId, includeProjectRoot],
  );

  const markUpdated = useCallback(() => setUpdated(true), [setUpdated]);
  const openInNewTab = () => {
    // noopener：新标签页里的预览页拿不到 Dashboard 的 window；它自己也运行在不透明源里（relay 给的 CSP sandbox）
    if (siteUrl) window.open(new URL(siteUrl, window.location.href).href, '_blank', 'noopener,noreferrer');
  };

  const toggleToc = () => {
    const next = !tocOpen;
    setTocOpen(next);
    if (!touch) localStorage.setItem(TOC_OPEN_KEY, next ? '1' : '0');
  };

  const shown = displayPath(path, root);
  const tocButton = toc.length > 0 && (
    <button type="button" onClick={toggleToc} aria-pressed={tocOpen} title={t('docs.tocTitle')} style={headerBtn(T, touch, tocOpen)}>{t('docs.toc')}</button>
  );
  const tools = <>
        {updated && <span role="status" style={{ color: T.success, background: T.successDim, borderRadius: T.radiusPill, padding: '1px 8px', fontSize: T.fontCaption, flexShrink: 0 }}>{t('docs.updated')}</span>}
        {direct && !online && !annotated && <span role="status" style={{ color: T.warning, fontSize: T.fontCaption, flexShrink: 0 }}>{t('errors.annotation_offline')}</span>}
        {refreshError && <span role="alert" title={refreshError} style={{ color: T.warning, fontSize: T.fontCaption, flexShrink: 0 }}>{t('docs.refreshFailed', { error: refreshError })}</span>}
        {entries?.map(({ feature, label, start }) => (!feature || features?.includes(feature)) && <button key={label} type="button" onClick={() => start(path)} style={headerBtn(T, touch)}>{label}</button>)}
        {onInsertPath && (
          <button
            type="button"
            onClick={() => { if (onInsertPath(path)) showFlash(t('docs.pathInserted')); }}
            title={t('docs.insertPathTitle')}
            style={headerBtn(T, touch)}
          >{t('docs.insertPath')}</button>
        )}
        <button type="button" onClick={() => copyPath(path, t('docs.pathCopied'))} title={path} style={headerBtn(T, touch)}>{t('docs.copyPath')}</button>
        {direct && !annotated && !sessionToolbar && siteUrl && (
          <button type="button" onClick={openInNewTab} title={t('docs.newTabTitle')} style={headerBtn(T, touch)}>{t('docs.newTab')}</button>
        )}
        {!sessionToolbar && <button type="button" onClick={() => { setOwnReload(n => n + 1); refreshAnnotations?.(); }} title={t('docs.reloadTitle')} style={headerBtn(T, touch)}>{t('common.refresh')}</button>}
        {/\.(md|markdown)$/i.test(path) && <FeishuToolbar visible={visible} machineId={machineId} path={path} canonicalPath={doc?.realPath} root={root} assetCwd={assetCwd} client={client} />}
        {!annotated && !sessionToolbar && <AddToFolder machineId={machineId} path={path} style={headerBtn(T, touch)} />}
  </>;
  return (
    <div data-doc-viewer={path} onKeyDown={e => {
      if (e.key !== 'Escape' || !tocOpen || !e.currentTarget.contains(e.target)) return;   // 从这里打开的对话框画在 body 上，React 仍把它的按键送过来
      e.preventDefault();   // 只收起目录，不退出展开
      setTocOpen(false);
      scrollRef.current?.focus({ preventScroll: true });
    }} style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: T.bgBase }}>
      {folderToolbar || sessionToolbar ? createPortal(<FolderDocumentTools first={tocButton}>{tools}</FolderDocumentTools>, folderToolbar || sessionToolbar) : <div style={{
        display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap',
        padding: '6px 10px', borderBottom: `1px solid ${T.border}`, background: T.bgPanel, flexShrink: 0,
      }}>
        {onBack && <button type="button" onClick={onBack} title={t('docs.back')} aria-label={t('docs.back')} style={{ ...headerBtn(T, touch), display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}><Icon name="arrow-left" size={14} /></button>}
        <span title={path} style={{
          flex: '1 1 120px', minWidth: 0, fontFamily: T.fontMono, fontSize: T.fontCaption, color: T.textSecondary,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>{shown}</span>
        {tocButton}
        {tools}
        {actions}
      </div>}

      {legacyNote && (
        <div role="note" data-site-legacy style={{ padding: '5px 10px', borderBottom: `1px solid ${T.border}`, background: T.bgCard, color: T.textMuted, fontSize: T.fontCaption, flexShrink: 0 }}>
          {legacyNote}
        </div>
      )}

      {skipped.length > 0 && (
        <div role="alert" style={{ padding: '5px 10px', borderBottom: `1px solid ${T.border}`, background: T.bgCard, color: T.warning, fontSize: T.fontCaption, flexShrink: 0 }}>
          <button type="button" onClick={() => setSkippedOpen(v => !v)} aria-expanded={skippedOpen} style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', padding: 0, font: 'inherit', display: 'inline-flex', alignItems: 'center', gap: '3px' }}>
            <Icon name={skippedOpen ? 'chevron-down' : 'chevron-right'} size={12} />{t('docs.skippedResources', { count: skipped.length })}
          </button>
          {skippedOpen && (
            <ul style={{ margin: '4px 0 0', paddingLeft: '1.4em', color: T.textSecondary, maxHeight: '8em', overflowY: 'auto' }}>
              {skipped.map((s, i) => (
                <li key={`${s.url}-${i}`}><span style={{ fontFamily: T.fontMono }}>{s.url}</span> —— {s.reason}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* 正文 */}
      <div className="doc-reading"><div>
        <DocProgress busy={opening || reading} />
        {error && <DocError onRetry={() => setOwnReload(n => n + 1)}>{t('docs.readFailed', { error })}</DocError>}
        {!error && !ready && (
          <div style={{ padding: '1.5rem 2rem', color: T.textMuted, fontSize: '0.8rem' }}>{t('common.loading')}</div>
        )}
        {!error && direct && (
          <SiteFrame
            annotated={annotated} bridged={bridged} client={client} machineId={machineId} path={path} hash={hash} search={search} cwd={assetCwd} sessionId={sessionId}
            visible={visible} online={online} reloadSeq={reloadSeq} onOpenDoc={onOpenDoc} onUpdated={markUpdated}
            onRefreshError={setRefreshError} onUrl={setSiteUrl}
          />
        )}
        {!error && ready && !direct && kind === 'html' && (
          <HtmlDoc annotated={annotated} content={doc.content} docPath={path} root={root} search={search} hash={hash} onNavigate={navigate} loadAsset={loadAsset} onSkipped={setSkipped} />
        )}
        {!error && ready && kind !== 'html' && <>
          <div ref={scrollRef} data-doc-scroll data-tablet={(touch && onTablet()) || undefined} tabIndex={0} style={{
            flex: 1, minWidth: 0, minHeight: 0, overflow: 'auto', WebkitOverflowScrolling: 'touch', padding: folderToolbar ? '0 12px' : touch ? '1rem' : '1.2rem 1.6rem',
            color: T.textPrimary, fontFamily: T.fontSans, lineHeight: 1.7,
          }}>
            <MarkdownDoc onDocumentLink={onDocumentLink} content={doc.content} docPath={path} root={root} onNavigate={navigate} loadAsset={loadAsset} onToc={setToc} onGrow={grown} onPrefetch={prefetch} onDrawn={drawn} />
          </div>
          {touch && visible && <Enlarged within={scrollRef} />}
        </>}

        {tocOpen && ready && toc.length > 0 && (
          <nav aria-label={t('docs.tocLabel')} className="doc-toc">
            {toc.map(item => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  if (kind === 'html') frame.goTo(Number(item.id)); else scrollToAnchor(item.id.slice(HEADING_ID_PREFIX.length));
                  if (touch) setTocOpen(false);
                }}
                style={{
                  display: 'block', width: '100%', textAlign: 'left', background: 'none', border: 'none', cursor: 'pointer',
                  padding: `3px 12px 3px ${12 + item.depth * 12}px`,
                  minHeight: touch ? '40px' : undefined,
                  color: item.depth === 0 ? T.textPrimary : T.textSecondary, fontSize: touch ? '0.86rem' : T.fontCaption, fontFamily: T.fontSans,
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }}
              >{item.text}</button>
            ))}
          </nav>
        )}
        </div>

        {changes > 0 && (
          <div role="status" className="doc-changes" data-touch={touch}>
            <span>{t('docs.changed', { count: changes })}</span>
            <button type="button" onClick={nextChange}>{t('docs.nextChange')}</button>
            <button type="button" onClick={clearChanges} aria-label={t('common.close')} title={t('common.close')}><Icon name="close" size={14} /></button>
          </div>
        )}

        {flash && (
          <div role="status" style={{
            position: 'absolute', bottom: '10px', left: '50%', transform: 'translateX(-50%)', zIndex: 6,
            maxWidth: '90%', background: T.bgCard, border: `1px solid ${T.borderHover}`, color: T.textPrimary,
            borderRadius: T.radiusSm, padding: '5px 12px', fontSize: T.fontCaption, boxShadow: '0 4px 14px rgba(0,0,0,0.3)',
            overflowWrap: 'anywhere',
          }}>{flash.text}</div>
        )}
      </div>
    </div>
  );
}

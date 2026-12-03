import { createPortal } from 'react-dom';
import { FolderDocumentTools } from './FolderDocumentHeader';
import { AddToFolder } from './FolderDocuments';
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { AnnotationRefresh } from './AnnotationPanel';
import { useTheme } from '../theme';
import { copyTextToClipboard } from '../clipboard';
import { docKindOf, displayPath } from './doc-paths';
import MarkdownDoc, { HEADING_ID_PREFIX } from './MarkdownDoc';
import HtmlDoc from './HtmlDoc';
import SiteFrame from './SiteFrame';
import { useT } from '../i18n/react';
import { Icon } from '../icons';
import { FeishuToolbar } from '../FeishuSync';

// 一篇文档的查看器：读正文、渲染（markdown / HTML）、目录、盯着文件变化自动刷新、把路径交给 agent。
// 文档面板、「目录」Tab 的预览、手机版的文档页用的都是它。
//
// HTML 有两条路（docs/project-docs.md 第 11 节）：relay 与这台开发机的 daemon 都支持时**直接浏览**（SiteFrame：
// iframe 指向 relay 上的真实地址，相对资源、fetch、模块脚本、页间跳转都照常）；有一端是旧版本时退回**单文件方式**
//（HtmlDoc：正文经 read_file 读回来，图片 / 样式 / 脚本内联成 data: URL 塞进 srcdoc），并在上方说明原因。

const REFRESH_INTERVAL_MS = 3000;   // 隔多久问一次「这篇文档变了没有」
const UPDATED_HINT_MS = 5000;       // 「已更新」提示留多久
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
  padding: touch ? '8px 12px' : '3px 9px', fontSize: touch ? '0.82rem' : '0.72rem', fontFamily: T.fontSans,
  whiteSpace: 'nowrap', flexShrink: 0,
});

/**
 * @param {object} props
 * @param {HTMLElement | null} [props.folderToolbar]
 * @param {HTMLElement | null} [props.sessionToolbar]
 * @param {(url: string) => void} [props.onSiteUrl]
 * @param {boolean} [props.annotated]
 * @param {object} props.client      文档客户端（doc-client.js）
 * @param {string} props.machineId
 * @param {string} props.path        文档在开发机上的绝对路径
 * @param {string} [props.hash]      打开后滚到哪个标题（链接里 # 后面的部分）
 * @param {string} [props.search]    HTML 地址的查询串（含问号）
 * @param {number} [props.seq]       每次跳转都变的序号：同一篇、同一个锚点再点一次也要再滚一次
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
  client, machineId, path, annotated = false, hash = '', search = '', seq = 0, root: sessionRoot,
  includeProjectRoot = false, assetCwd, visible,
  onOpenDoc, onDocumentLink, onBack, onInsertPath, actions, folderToolbar, sessionToolbar, onSiteUrl, touch = false,
  sitePreview = /** @type {import('./site-preview').SiteSupport} */ ({ mode: 'legacy', reason: null }), sessionId,
}) {
  const T = useTheme();
  const t = useT();
  const refreshAnnotations = useContext(AnnotationRefresh);
  const kind = docKindOf(path);
  // 直接浏览：正文不经 read_file，由 SiteFrame 自己申请凭据、自己盯文件变化
  const direct = kind === 'html' && sitePreview.mode === 'site';
  const legacyNote = kind === 'html' && sitePreview.mode === 'legacy' ? sitePreview.reason : null;
  const [siteUrl, setSiteUrl] = useState(null);
  useEffect(() => { if (siteUrl && onSiteUrl) onSiteUrl(siteUrl); }, [siteUrl, onSiteUrl]);
  // { path, content, mtime, version }；version 每换一次内容加一（图片等资源跟着重读）
  const [doc, setDoc] = useState(null);
  const root = sessionRoot ?? doc?.projectRoot;
  const [error, setError] = useState(null);
  const [refreshError, setRefreshError] = useState(null);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [updated, setUpdated] = useState(false);
  const [flash, setFlash] = useState(null);
  const [toc, setToc] = useState([]);
  // 手机上目录是盖在正文上的一层：每次进来都先收着，点了一项就收起；桌面上开关状态按浏览器记住
  const [tocOpen, setTocOpen] = useState(() => !touch && loadTocOpen());
  const [skipped, setSkipped] = useState([]);
  const [skippedOpen, setSkippedOpen] = useState(false);
  const scrollRef = useRef(null);
  const handledReloadRef = useRef(0);   // 已经处理到第几次手动刷新
  const docRef = useRef(null);
  useEffect(() => { docRef.current = doc; }, [doc]);
  const ready = direct || doc !== null;

  const showFlash = useCallback((text) => setFlash({ text, at: Date.now() }), []);
  useEffect(() => {
    if (!flash) return undefined;
    const timer = setTimeout(() => setFlash(null), FLASH_MS);
    return () => clearTimeout(timer);
  }, [flash]);
  useEffect(() => {
    if (!updated) return undefined;
    const timer = setTimeout(() => setUpdated(false), UPDATED_HINT_MS);
    return () => clearTimeout(timer);
  }, [updated]);

  /**
   * 换上新读到的正文。同一篇文档内容变了才算「已更新」；只是修改时间变了就只记下时间。
   * reloadAssets：手动点的「刷新」—— 正文没变也换一版，让图片 / 样式 / 脚本重读（它们变了不会自动发现）。
   */
  const applyRead = useCallback((r, { reloadAssets = false } = {}) => {
    const prev = docRef.current;
    setError(null);
    setRefreshError(null);
    const content = r.unchanged ? prev.content : r.content;
    const changed = prev !== null && content !== prev.content;
    const projectRoot = r.projectRoot ?? prev?.projectRoot;
    const reload = changed || reloadAssets || prev?.realPath !== r.realPath;
    if (!prev || reload || r.mtime !== prev.mtime || projectRoot !== prev.projectRoot) {
      setDoc({ content, mtime: r.mtime, realPath: r.realPath, projectRoot,
        version: prev ? prev.version + Number(reload) : 1 });
    }
    if (changed) setUpdated(true);
  }, []);

  // 打开 / 手动刷新 / 重连后：读正文。手里已经有这一篇时读失败不清屏，只在标题栏提示
  useEffect(() => {
    if (direct) { setError(null); setRefreshError(null); setUpdated(false); return undefined; }
    let cancelled = false;
    const reloadAssets = reloadSeq !== handledReloadRef.current;
    handledReloadRef.current = reloadSeq;
    client.readFile(machineId, path, { includeProjectRoot, ...(sessionId && { sessionId }) }).then(
      (r) => { if (!cancelled) applyRead(r, { reloadAssets }); },
      (err) => {
        if (cancelled) return;
        if (docRef.current) setRefreshError(err.message);
        else setError(err.message);
      },
    );
    return () => { cancelled = true; };
  }, [client, machineId, path, reloadSeq, applyRead, direct, includeProjectRoot, sessionId]);

  // 自动刷新：面板看得见、标签页在前台时，隔几秒带着手里的修改时间去问一次，变了才拿回正文
  useEffect(() => {
    if (!visible || !ready || direct) return undefined;
    let cancelled = false;
    let busy = false;
    const tick = () => {
      if (busy || document.visibilityState !== 'visible') return;
      busy = true;
      client.readFile(machineId, path, { knownMtime: docRef.current.mtime, ...(sessionId && { sessionId }) }).then(
        (r) => { if (!cancelled) applyRead(r); },
        (err) => { if (!cancelled) setRefreshError(err.message); },
      ).finally(() => { busy = false; });
    };
    const timer = setInterval(tick, REFRESH_INTERVAL_MS);
    return () => { cancelled = true; clearInterval(timer); };
  }, [client, machineId, path, visible, ready, applyRead, direct, sessionId]);

  // 文档引用的图片 / 样式 / 脚本：同一版正文里同一个文件只读一次；正文一变就重读
  const version = doc?.version;
  const loadAsset = useMemo(() => {
    const cache = new Map();
    return (absPath) => {
      if (!cache.has(absPath)) cache.set(absPath, client.readAsset(machineId, assetCwd, absPath, sessionId));
      return cache.get(absPath);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- version / path 不在函数体里用，但它们一变就要换一份缓存
  }, [client, machineId, assetCwd, path, version, sessionId]);

  /** 滚到某个标题。标题 id 带前缀（rehype-slug）；脚注这类不是标题的锚点没有前缀，两种都找。 */
  const scrollToAnchor = useCallback((anchor) => {
    const box = scrollRef.current;
    if (!box) return;
    const wanted = [HEADING_ID_PREFIX + anchor, HEADING_ID_PREFIX + anchor.toLowerCase(), anchor];
    const el = Array.from(box.querySelectorAll('[id]')).find(e => wanted.includes(e.id));
    if (el) box.scrollTop += el.getBoundingClientRect().top - box.getBoundingClientRect().top;
  }, []);

  // 换了一篇（或又点了一次链接）：滚到锚点，没有锚点就回到顶上。自动刷新不经过这里，滚动位置原样留着。
  // 用 useLayoutEffect：新文档第一次画出来就已经在顶上；用 useEffect 的话是「先画、稍后再滚」，
  // 这中间用户（或测试）动过的滚动位置会被迟到的归零冲掉（11-29 全量跑测试时负载高，撞上过）。
  useLayoutEffect(() => {
    if (!ready || direct || !scrollRef.current) return;
    if (hash) scrollToAnchor(hash);
    else scrollRef.current.scrollTop = 0;
  }, [ready, direct, path, hash, seq, scrollToAnchor]);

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

  const markUpdated = useCallback(() => setUpdated(true), []);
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
  const tools = <>
        {updated && <span role="status" style={{ color: T.success, background: T.successDim, borderRadius: T.radiusPill, padding: '1px 8px', fontSize: '0.7rem', flexShrink: 0 }}>{t('docs.updated')}</span>}
        {refreshError && <span role="alert" title={refreshError} style={{ color: T.warning, fontSize: '0.7rem', flexShrink: 0 }}>{t('docs.refreshFailed', { error: refreshError })}</span>}
        {kind === 'md' && toc.length > 0 && (
          <button type="button" onClick={toggleToc} aria-pressed={tocOpen} title={t('docs.tocTitle')} style={headerBtn(T, touch, tocOpen)}>{t('docs.toc')}</button>
        )}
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
        {!sessionToolbar && <button type="button" onClick={() => { setReloadSeq(n => n + 1); refreshAnnotations?.(); }} title={t('docs.reloadTitle')} style={headerBtn(T, touch)}>{t('common.refresh')}</button>}
        {/\.(md|markdown)$/i.test(path) && <FeishuToolbar machineId={machineId} path={path} canonicalPath={doc?.realPath} root={root} assetCwd={assetCwd} client={client} />}
        {!annotated && !sessionToolbar && <AddToFolder machineId={machineId} path={path} />}
  </>;
  return (
    <div data-doc-viewer={path} style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', background: T.bgBase }}>
      {folderToolbar || sessionToolbar ? createPortal(<FolderDocumentTools>{tools}</FolderDocumentTools>, folderToolbar || sessionToolbar) : <div style={{
        display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap',
        padding: '6px 10px', borderBottom: `1px solid ${T.border}`, background: T.bgPanel, flexShrink: 0,
      }}>
        {onBack && <button type="button" onClick={onBack} title={t('docs.back')} aria-label={t('docs.back')} style={{ ...headerBtn(T, touch), display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}><Icon name="arrow-left" size={14} /></button>}
        <span title={path} style={{
          flex: '1 1 120px', minWidth: 0, fontFamily: T.fontMono, fontSize: '0.76rem', color: T.textSecondary,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        }}>{shown}</span>
        {tools}
        {actions}
      </div>}

      {legacyNote && (
        <div role="note" data-site-legacy style={{ padding: '5px 10px', borderBottom: `1px solid ${T.border}`, background: T.bgCard, color: T.textMuted, fontSize: '0.72rem', flexShrink: 0 }}>
          {legacyNote}
        </div>
      )}

      {skipped.length > 0 && (
        <div role="alert" style={{ padding: '5px 10px', borderBottom: `1px solid ${T.border}`, background: T.bgCard, color: T.warning, fontSize: '0.72rem', flexShrink: 0 }}>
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
      <div style={{ flex: 1, minHeight: 0, position: 'relative', display: 'flex', flexDirection: 'column' }}>
        {error && (
          <div role="alert" style={{ padding: '1.5rem 2rem', color: T.danger, fontSize: '0.85rem' }}>
            {t('docs.readFailed', { error })}
          </div>
        )}
        {!error && !ready && (
          <div style={{ padding: '1.5rem 2rem', color: T.textMuted, fontSize: '0.8rem' }}>{t('common.loading')}</div>
        )}
        {!error && direct && (
          <SiteFrame
            annotated={annotated} client={client} machineId={machineId} path={path} hash={hash} search={search} cwd={assetCwd} sessionId={sessionId}
            visible={visible} reloadSeq={reloadSeq} onOpenDoc={onOpenDoc} onUpdated={markUpdated}
            onRefreshError={setRefreshError} onUrl={setSiteUrl}
          />
        )}
        {!error && ready && !direct && kind === 'html' && (
          <HtmlDoc annotated={annotated} content={doc.content} docPath={path} root={root} search={search} hash={hash} onNavigate={navigate} loadAsset={loadAsset} onSkipped={setSkipped} />
        )}
        {!error && ready && kind !== 'html' && (
          <div ref={scrollRef} data-doc-scroll style={{
            flex: 1, minHeight: 0, overflow: 'auto', WebkitOverflowScrolling: 'touch', padding: folderToolbar ? '0 12px' : touch ? '1rem' : '1.2rem 1.6rem',
            color: T.textPrimary, fontFamily: T.fontSans, fontSize: '0.9rem', lineHeight: 1.7,
          }}>
            <MarkdownDoc onDocumentLink={onDocumentLink} content={doc.content} docPath={path} root={root} onNavigate={navigate} loadAsset={loadAsset} onToc={setToc} />
          </div>
        )}

        {tocOpen && ready && kind === 'md' && toc.length > 0 && (
          <nav aria-label={t('docs.tocLabel')} style={{
            position: 'absolute', top: '8px', right: '14px', zIndex: 5,
            width: 'min(260px, 80%)', maxHeight: '70%', overflowY: 'auto',
            background: T.bgPanel, border: `1px solid ${T.border}`, borderRadius: T.radiusMd,
            boxShadow: '0 8px 24px rgba(0,0,0,0.3)', padding: '6px 0',
          }}>
            {toc.map(item => (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  scrollToAnchor(item.id.slice(HEADING_ID_PREFIX.length));
                  if (touch) setTocOpen(false);
                }}
                style={{
                  display: 'block', width: '100%', textAlign: 'left', background: 'none', border: 'none', cursor: 'pointer',
                  padding: `3px 12px 3px ${12 + (item.level - 1) * 12}px`,
                  minHeight: touch ? '40px' : undefined,
                  color: item.level === 1 ? T.textPrimary : T.textSecondary, fontSize: touch ? '0.86rem' : '0.75rem', fontFamily: T.fontSans,
                  overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                }}
              >{item.text}</button>
            ))}
          </nav>
        )}

        {flash && (
          <div role="status" style={{
            position: 'absolute', bottom: '10px', left: '50%', transform: 'translateX(-50%)', zIndex: 6,
            maxWidth: '90%', background: T.bgCard, border: `1px solid ${T.borderHover}`, color: T.textPrimary,
            borderRadius: T.radiusSm, padding: '5px 12px', fontSize: '0.75rem', boxShadow: '0 4px 14px rgba(0,0,0,0.3)',
            overflowWrap: 'anywhere',
          }}>{flash.text}</div>
        )}
      </div>
    </div>
  );
}

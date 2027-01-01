import { feishuDocumentUrl } from '../feishu-link';
import { createContext, memo, useContext, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { useTheme } from '../theme';
import { resolveDocHref } from './doc-paths';
import { linkAt } from './enlarge';
import { splitFrontmatter } from './frontmatter';
import MermaidBlock from './MermaidBlock';
import { HeadingIds, hastText, useMarkdownBlocks } from './markdown-blocks';
import { useT } from '../i18n/react';

// markdown 文档的正文渲染（文档面板、「目录」Tab 的预览、手机版共用这一份）：
//   分段解析、代码高亮、标题锚点（markdown-blocks.ts）、mermaid 图、frontmatter 元数据块、
//   文档间的相对链接在面板里打开、相对路径的图片经开发机读回来、宽表格 / 长代码横向滚动。
// 文档里写的 HTML（居中的图标、<details>）只画 GitHub 允许的那些标签和属性（markdown-html.ts）：文档来自开发机，不能借它往 Dashboard 页面里注入脚本。

// 当前文档的上下文：链接、图片组件靠它知道自己在哪篇文档里、点了之后交给谁
const DocContext = createContext(null);

// 代码高亮的配色（highlight.js 的类名），明暗各一套
const SYNTAX = {
  dark: {
    comment: '#8b949e', keyword: '#ff7b72', string: '#a5d6ff', number: '#79c0ff',
    title: '#d2a8ff', type: '#ffa657', name: '#7ee787', added: 'rgba(46,160,67,0.2)', removed: 'rgba(248,81,73,0.2)',
  },
  light: {
    comment: '#6e7781', keyword: '#cf222e', string: '#0a3069', number: '#0550ae',
    title: '#8250df', type: '#953800', name: '#116329', added: 'rgba(46,160,67,0.18)', removed: 'rgba(248,81,73,0.16)',
  },
};

/**
 * 正文的样式表。逗号后面的每一段都要重新带上 .md-body：写成「.md-body h1,h2」时 h2 是全局选择器，
 * 文档开着的时候会改掉页面上其它地方所有 h2–h6 / ol / td 的样式（如共享窗口弹窗的标题）。
 * 写了宽和高的图在窄屏上只有宽被压住，高不跟着变就画扁了，所以高按比例算。
 */
function markdownCss(T) {
  const S = SYNTAX[T.mode];
  return `
    .md-body h1, .md-body h2, .md-body h3, .md-body h4, .md-body h5, .md-body h6 { color: ${T.textPrimary}; margin: 1.2em 0 0.4em; font-weight: 600; line-height: 1.3; }
    .md-body h1 { font-size: 1.6em; border-bottom: 1px solid ${T.border}; padding-bottom: 0.3em; }
    .md-body h2 { font-size: 1.3em; border-bottom: 1px solid ${T.border}; padding-bottom: 0.2em; }
    .md-body h3 { font-size: 1.12em; }
    .md-body h4 { font-size: 1em; }
    .md-body p { margin: 0.6em 0; }
    .md-body a { color: ${T.accent}; text-decoration: none; cursor: pointer; }
    .md-body a:hover { text-decoration: underline; }
    .md-body code { font-family: ${T.fontMono}; font-size: 0.85em; background: ${T.bgCard}; padding: 0.15em 0.4em; border-radius: 3px; }
    .md-body pre { background: ${T.bgCard}; border: 1px solid ${T.border}; border-radius: 6px; padding: 1em; overflow-x: auto; }
    .md-body pre code { background: none; padding: 0; font-size: 0.84em; white-space: pre; }
    .md-body blockquote { border-left: 3px solid ${T.border}; margin: 0.8em 0; padding: 0.4em 1em; color: ${T.textSecondary}; }
    .md-body ul, .md-body ol { padding-left: 1.5em; margin: 0.6em 0; }
    .md-body li { margin: 0.2em 0; }
    .md-body .contains-task-list { list-style: none; padding-left: 0.4em; }
    .md-body .md-table-wrap { overflow-x: auto; margin: 1em 0; }
    .md-body table { border-collapse: collapse; min-width: 100%; }
    .md-body th, .md-body td { border: 1px solid ${T.border}; padding: 0.4em 0.8em; text-align: left; }
    .md-body th { background: ${T.bgPanel}; font-weight: 600; }
    .md-body tr:nth-child(even) { background: ${T.bgCard}; }
    .md-body hr { border: none; border-top: 1px solid ${T.border}; margin: 1.5em 0; }
    .md-body img { max-width: 100%; border-radius: 4px; }
    .md-body img[width][height] { height: auto; }
    .md-body img[height]:not([width]) { object-fit: contain; }
    .md-body details { margin: 0.6em 0; padding: 0.3em 1em; border: 1px solid ${T.border}; border-radius: 6px; }
    .md-body summary { margin: 0 -0.4em; font-weight: 600; cursor: pointer; }
    .md-body kbd { padding: 0.1em 0.45em; border: 1px solid ${T.border}; border-bottom-width: 2px; border-radius: 4px; background: ${T.bgCard}; font-family: ${T.fontMono}; font-size: ${T.fontCaption}; }
    .md-body .md-img-note { display: inline-block; color: ${T.textMuted}; font-size: ${T.fontCaption}; border: 1px dashed ${T.border}; border-radius: 4px; padding: 0.2em 0.6em; overflow-wrap: anywhere; }
    .md-body .md-img-missing { color: ${T.warning}; border-color: ${T.warning}; }
    .md-body .md-frontmatter { display: grid; grid-template-columns: max-content 1fr; gap: 0.25em 1em; margin: 0 0 1.2em; padding: 0.7em 1em; background: ${T.bgCard}; border: 1px solid ${T.border}; border-radius: 6px; font-size: 0.84em; }
    .md-body .md-frontmatter dt { color: ${T.textMuted}; font-family: ${T.fontMono}; }
    .md-body .md-frontmatter dd { margin: 0; color: ${T.textSecondary}; white-space: pre-wrap; overflow-wrap: anywhere; }
    .md-body .md-mermaid { margin: 1em 0; overflow-x: auto; text-align: center; }
    .md-body .md-mermaid pre { text-align: left; }
    .md-body .md-mermaid-error { color: ${T.danger}; font-size: ${T.fontCaption}; text-align: left; margin-bottom: 0.4em; }
    .md-body [data-changed]:not(li):not(tr) { box-shadow: -6px 0 0 ${T.bgBase}, -9px 0 0 ${T.accent}; }
    .md-body li[data-changed] { position: relative; }
    .md-body li[data-changed]::before { content: ''; position: absolute; top: 0.2em; bottom: 0.2em; left: calc(-1.5em - 9px); width: 3px; background: ${T.accent}; }
    .md-body .contains-task-list > li[data-changed]::before { left: calc(-0.4em - 9px); }
    .md-body tr[data-changed] > :first-child { box-shadow: inset 3px 0 0 ${T.accent}; }
    .md-body .hljs-comment, .md-body .hljs-quote, .md-body .hljs-meta { color: ${S.comment}; }
    .md-body .hljs-keyword, .md-body .hljs-selector-tag, .md-body .hljs-doctag, .md-body .hljs-section { color: ${S.keyword}; }
    .md-body .hljs-string, .md-body .hljs-regexp, .md-body .hljs-meta .hljs-string { color: ${S.string}; }
    .md-body .hljs-number, .md-body .hljs-literal, .md-body .hljs-attr, .md-body .hljs-attribute, .md-body .hljs-variable, .md-body .hljs-template-variable, .md-body .hljs-selector-attr, .md-body .hljs-selector-class, .md-body .hljs-selector-id { color: ${S.number}; }
    .md-body .hljs-title, .md-body .hljs-title.class_, .md-body .hljs-title.function_ { color: ${S.title}; }
    .md-body .hljs-type, .md-body .hljs-built_in, .md-body .hljs-symbol, .md-body .hljs-bullet { color: ${S.type}; }
    .md-body .hljs-name, .md-body .hljs-selector-pseudo { color: ${S.name}; }
    .md-body .hljs-emphasis { font-style: italic; }
    .md-body .hljs-strong { font-weight: 700; }
    .md-body .hljs-addition { background: ${S.added}; }
    .md-body .hljs-deletion { background: ${S.removed}; }
  `;
}

/** react-markdown 给每个组件多传一个 node（hast 节点）：摘掉它，剩下的才能原样交给 DOM 元素。 */
function domProps(props) {
  const rest = { ...props };
  delete rest.node;
  return rest;
}

/** 链接：站外的开新标签页；其余（文档内锚点、别的文档、别的文件）交给面板处理，绝不让浏览器按 Dashboard 自己的地址去跳。 */
function DocLink(props) {
  const { href, children, ...rest } = domProps(props);
  const ctx = useContext(DocContext);
  const target = resolveDocHref(href, ctx);
  if (target.type === 'external') {
    const document = ctx.onDocumentLink && feishuDocumentUrl(href);
    return <a {...rest} href={href} onClick={document ? e => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      ctx.onDocumentLink(document.href);
    } : undefined} target="_blank" rel="noopener noreferrer">{children}</a>;
  }
  const prefetch = target.type === 'file' ? () => ctx.onPrefetch?.(target) : undefined;
  return (
    <a
      {...rest}
      onPointerEnter={prefetch}
      onFocus={prefetch}
      href={href}
      data-doc-link={target.type === 'file' ? target.path : undefined}
      onClick={(e) => { e.preventDefault(); ctx.onNavigate(target); }}
    >{children}</a>
  );
}

/**
 * 流程图里的链接（click A "…"）和正文里的一样开。那个 a 是 mermaid 画的，不说开在哪，照它自己的会把整个页面换掉。
 * 节点的字里还能写别的会跳走的东西（表单、图片热区），一律不让：文档可能是别人给的。
 */
function onDiagramClick(e, ctx) {
  if (!e.target.closest('.md-mermaid')) return;
  e.preventDefault();
  const href = linkAt(e.target);
  if (!href) return;
  const target = resolveDocHref(href, ctx), document = ctx.onDocumentLink && !(e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) && feishuDocumentUrl(href);
  if (target.type !== 'external') ctx.onNavigate(target);
  else if (document) ctx.onDocumentLink(document.href);
  else window.open(href, '_blank', 'noopener,noreferrer');
}

/** 图片：站外的照常加载；开发机上的经 loadAsset 读成 data: URL，读不到就把原因写在原位置。 */
function DocImage(props) {
  const t = useT();
  const { src, alt, ...rest } = domProps(props);
  const ctx = useContext(DocContext);
  const { docPath, root, loadAsset, pictures } = ctx;
  const target = useMemo(() => resolveDocHref(src, { docPath, root }), [src, docPath, root]);
  const localPath = target.type === 'file' ? target.path : null;
  // 前面加进一段，React 会把后面的图重新挂一遍：先画上次读到的那张，不缩成一行字再撑开
  const [state, setState] = useState(() => (pictures.has(localPath) ? { status: 'ok', url: pictures.get(localPath) } : { status: 'loading' }));

  useEffect(() => {
    if (!localPath) return undefined;
    let cancelled = false;
    // 文档刷新时重新读一遍图片，但新图到手之前旧图留着，不闪成「加载中」
    loadAsset(localPath).then(
      (url) => { if (!cancelled) { pictures.set(localPath, url); setState({ status: 'ok', url }); } },
      (err) => { if (!cancelled) setState({ status: 'error', error: err.message }); },
    );
    return () => { cancelled = true; };
  }, [localPath, loadAsset, pictures]);

  if (!localPath) return <img {...rest} src={src} alt={alt} referrerPolicy="no-referrer" />;
  if (state.status === 'ok') return <img {...rest} src={state.url} alt={alt} data-doc-src={localPath} />;
  if (state.status === 'error') {
    return <span className="md-img-note md-img-missing" data-doc-src={localPath} title={localPath}>{t('docs.imageNotLoaded', { src, error: state.error })}</span>;
  }
  return <span className="md-img-note" data-doc-src={localPath}>{t('docs.imageLoading')}</span>;
}

/** 明暗各一张的图：按界面的主题挑，不按系统的。 */
function DocPicture({ node }) {
  const { mode } = useTheme();
  const parts = node.children.filter(child => child.type === 'element');
  const img = parts.find(child => child.tagName === 'img');
  if (!img) return null;
  const themed = parts.find(child => child.tagName === 'source' && String(child.properties.media ?? '').replace(/\s/g, '').includes(`prefers-color-scheme:${mode}`));
  const file = themed && String(themed.properties.srcSet ?? '').trim().split(/[\s,]/)[0];
  return <DocImage {...img.properties} src={file || img.properties.src} />;
}

/** 代码块：mermaid 画成图，其余照常（高亮的 span 已由 rehype-highlight 加好）。 */
function CodeBlock(props) {
  const code = props.node?.children?.[0];
  if (code?.tagName === 'code' && (code.properties?.className || []).includes('language-mermaid')) {
    return <MermaidBlock unit={props['data-p']} code={hastText(code).replace(/\n$/, '')} />;
  }
  return <pre {...domProps(props)} />;
}

/** 表格包一层横向滚动：列多的表不把整个面板撑宽。 */
function ScrollTable(props) {
  return <div className="md-table-wrap"><table {...domProps(props)} /></div>;
}

const COMPONENTS = { a: DocLink, img: DocImage, picture: DocPicture, pre: CodeBlock, table: ScrollTable };

function Frontmatter({ entries }) {
  return (
    <dl className="md-frontmatter">
      {entries.map(({ key, value }) => (
        <div key={key} style={{ display: 'contents' }}>
          <dt>{key}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** 一段正文。key 与 item 都按原文认：文档刷新时没改的段不重新画。 */
const MarkdownBlock = memo(function MarkdownBlock({ block, ids }) {
  return (
    <HeadingIds.Provider value={ids}>
      <div className="md-block" style={{ containIntrinsicBlockSize: `auto ${block.height}px` }}>{block.element}</div>
    </HeadingIds.Provider>
  );
});

/**
 * @param {object} props
 * @param {string} props.content  markdown 原文
 * @param {string} props.docPath  这篇文档在开发机上的绝对路径（相对链接 / 图片按它解）
 * @param {string} [props.root]   项目根（`/docs/a.md` 这种写法按它解）
 * @param {(url: string) => void} [props.onDocumentLink]
 * @param {(target: object) => void} props.onNavigate  点了文档内锚点 / 别的文档 / 别的文件（resolveDocHref 的结果）
 * @param {(absPath: string) => Promise<string>} props.loadAsset  读开发机上的图片，给回 data: URL
 * @param {(toc: Array<{ id: string, text: string, level: number }>) => void} [props.onToc]  正文里的标题目录（整篇都画出来之后给）
 * @param {(target: object) => void} [props.onPrefetch]  指针移到（或焦点落到）指向文件的链接上
 * @param {() => void} [props.onGrow]  又画出来一截（长文第一次打开时分批画）；每次正文变化后也会叫一次
 * @param {(content: string) => void} [props.onDrawn]  这份正文整篇都画出来了
 */
function MarkdownDoc({ content, docPath, root, onNavigate, loadAsset, onToc, onDocumentLink, onGrow, onPrefetch, onDrawn }) {
  const T = useTheme();
  const { entries, body } = useMemo(() => splitFrontmatter(content), [content]);
  const [pictures] = useState(() => new Map());   // 这一篇里读到过的图
  const ctx = useMemo(() => ({ docPath, root, onNavigate, loadAsset, onDocumentLink, onPrefetch, pictures }), [docPath, root, onNavigate, loadAsset, onDocumentLink, onPrefetch, pictures]);
  const css = useMemo(() => markdownCss(T), [T]);
  // Parsing and highlighting depend on the source. Links and images still read
  // current navigation and asset handlers through DocContext.
  const { items, toc } = useMarkdownBlocks(body, COMPONENTS);
  useLayoutEffect(() => { onGrow?.(); }, [items, onGrow]);
  useEffect(() => { if (toc) onToc?.(toc); }, [toc, onToc]);
  useLayoutEffect(() => { if (toc) onDrawn?.(content); }, [toc, items, content, onDrawn]);

  return (
    <>
      <style>{css}</style>
      <div className="md-body" onClick={e => onDiagramClick(e, ctx)} onSubmit={e => e.preventDefault()}>
        {entries.length > 0 && <Frontmatter entries={entries} />}
        <DocContext.Provider value={ctx}>
          {items.map(({ key, block, ids }) => <MarkdownBlock key={key} block={block} ids={ids} />)}
        </DocContext.Provider>
      </div>
    </>
  );
}

export default memo(MarkdownDoc);

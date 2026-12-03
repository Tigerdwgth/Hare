import { feishuDocumentUrl } from '../feishu-embed';
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import rehypeSlug from 'rehype-slug';
import rehypeHighlight from 'rehype-highlight';
import { useTheme } from '../theme';
import { resolveDocHref } from './doc-paths';
import { splitFrontmatter } from './frontmatter';
import MermaidBlock from './MermaidBlock';
import { useT } from '../i18n/react';

// markdown 文档的正文渲染（文档面板、「目录」Tab 的预览、手机版共用这一份）：
//   代码高亮（rehype-highlight）、标题锚点（rehype-slug）、mermaid 图、frontmatter 元数据块、
//   文档间的相对链接在面板里打开、相对路径的图片经开发机读回来、宽表格 / 长代码横向滚动。
// 不开 rehype-raw：文档来自开发机，里面的原始 HTML 一律按文字显示，不能借它往 Dashboard 页面里注入脚本。

// 标题 id 的前缀。不加的话，文档里一个叫「root」的标题就和页面自己的 #root 撞了
export const HEADING_ID_PREFIX = 'doc-';
const TOC_SELECTOR = 'h1[id], h2[id], h3[id], h4[id]';

const REHYPE_PLUGINS = [
  [rehypeSlug, { prefix: HEADING_ID_PREFIX }],
  // mermaid 块留给 MermaidBlock 画；text / plain 明说了不要高亮
  [rehypeHighlight, { plainText: ['mermaid', 'text', 'txt', 'plain', 'plaintext'] }],
];
const REMARK_PLUGINS = [remarkGfm];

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
    .md-body pre code { background: none; padding: 0; font-size: 0.82em; white-space: pre; }
    .md-body blockquote { border-left: 3px solid ${T.border}; margin: 0.8em 0; padding: 0.4em 1em; color: ${T.textSecondary}; }
    .md-body ul, .md-body ol { padding-left: 1.5em; margin: 0.6em 0; }
    .md-body li { margin: 0.2em 0; }
    .md-body .contains-task-list { list-style: none; padding-left: 0.4em; }
    .md-body .md-table-wrap { overflow-x: auto; margin: 1em 0; }
    .md-body table { border-collapse: collapse; width: max-content; min-width: 100%; }
    .md-body th, .md-body td { border: 1px solid ${T.border}; padding: 0.4em 0.8em; text-align: left; }
    .md-body th { background: ${T.bgPanel}; font-weight: 600; }
    .md-body tr:nth-child(even) { background: ${T.bgCard}; }
    .md-body hr { border: none; border-top: 1px solid ${T.border}; margin: 1.5em 0; }
    .md-body img { max-width: 100%; border-radius: 4px; }
    .md-body .md-img-note { display: inline-block; color: ${T.textMuted}; font-size: 0.8em; border: 1px dashed ${T.border}; border-radius: 4px; padding: 0.2em 0.6em; }
    .md-body .md-img-missing { color: ${T.warning}; border-color: ${T.warning}; }
    .md-body .md-frontmatter { display: grid; grid-template-columns: max-content 1fr; gap: 0.25em 1em; margin: 0 0 1.2em; padding: 0.7em 1em; background: ${T.bgCard}; border: 1px solid ${T.border}; border-radius: 6px; font-size: 0.82em; }
    .md-body .md-frontmatter dt { color: ${T.textMuted}; font-family: ${T.fontMono}; }
    .md-body .md-frontmatter dd { margin: 0; color: ${T.textSecondary}; white-space: pre-wrap; overflow-wrap: anywhere; }
    .md-body .md-mermaid { margin: 1em 0; overflow-x: auto; text-align: center; }
    .md-body .md-mermaid pre { text-align: left; }
    .md-body .md-mermaid-error { color: ${T.danger}; font-size: 0.8em; text-align: left; margin-bottom: 0.4em; }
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

/** hast 节点里的全部文字。 */
function hastText(node) {
  if (node.type === 'text') return node.value;
  return (node.children || []).map(hastText).join('');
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
  return (
    <a
      {...rest}
      href={href}
      data-doc-link={target.type === 'file' ? target.path : undefined}
      onClick={(e) => { e.preventDefault(); ctx.onNavigate(target); }}
    >{children}</a>
  );
}

/** 图片：站外的照常加载；开发机上的经 loadAsset 读成 data: URL，读不到就把原因写在原位置。 */
function DocImage(props) {
  const t = useT();
  const { src, alt, ...rest } = domProps(props);
  const ctx = useContext(DocContext);
  const { docPath, root, loadAsset } = ctx;
  const target = useMemo(() => resolveDocHref(src, { docPath, root }), [src, docPath, root]);
  const localPath = target.type === 'file' ? target.path : null;
  const [state, setState] = useState({ status: 'loading' });

  useEffect(() => {
    if (!localPath) return undefined;
    let cancelled = false;
    // 文档刷新时重新读一遍图片，但新图到手之前旧图留着，不闪成「加载中」
    loadAsset(localPath).then(
      (url) => { if (!cancelled) setState({ status: 'ok', url }); },
      (err) => { if (!cancelled) setState({ status: 'error', error: err.message }); },
    );
    return () => { cancelled = true; };
  }, [localPath, loadAsset]);

  if (!localPath) return <img {...rest} src={src} alt={alt} referrerPolicy="no-referrer" />;
  if (state.status === 'ok') return <img {...rest} src={state.url} alt={alt} data-doc-src={localPath} />;
  if (state.status === 'error') {
    return <span className="md-img-note md-img-missing" data-doc-src={localPath} title={localPath}>{t('docs.imageNotLoaded', { src, error: state.error })}</span>;
  }
  return <span className="md-img-note" data-doc-src={localPath}>{t('docs.imageLoading')}</span>;
}

/** 代码块：mermaid 画成图，其余照常（高亮的 span 已由 rehype-highlight 加好）。 */
function CodeBlock(props) {
  const code = props.node?.children?.[0];
  if (code?.tagName === 'code' && (code.properties?.className || []).includes('language-mermaid')) {
    return <MermaidBlock code={hastText(code).replace(/\n$/, '')} />;
  }
  return <pre {...domProps(props)} />;
}

/** 表格包一层横向滚动：列多的表不把整个面板撑宽。 */
function ScrollTable(props) {
  return <div className="md-table-wrap"><table {...domProps(props)} /></div>;
}

const COMPONENTS = { a: DocLink, img: DocImage, pre: CodeBlock, table: ScrollTable };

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

/**
 * @param {object} props
 * @param {string} props.content  markdown 原文
 * @param {string} props.docPath  这篇文档在开发机上的绝对路径（相对链接 / 图片按它解）
 * @param {string} [props.root]   项目根（`/docs/a.md` 这种写法按它解）
 * @param {(url: string) => void} [props.onDocumentLink]
 * @param {(target: object) => void} props.onNavigate  点了文档内锚点 / 别的文档 / 别的文件（resolveDocHref 的结果）
 * @param {(absPath: string) => Promise<string>} props.loadAsset  读开发机上的图片，给回 data: URL
 * @param {(toc: Array<{ id: string, text: string, level: number }>) => void} [props.onToc]  正文里的标题目录
 */
function MarkdownDoc({ content, docPath, root, onNavigate, loadAsset, onToc, onDocumentLink }) {
  const T = useTheme();
  const bodyRef = useRef(null);
  const { entries, body } = useMemo(() => splitFrontmatter(content), [content]);
  const ctx = useMemo(() => ({ docPath, root, onNavigate, loadAsset, onDocumentLink }), [docPath, root, onNavigate, loadAsset, onDocumentLink]);
  const css = useMemo(() => markdownCss(T), [T]);
  // Parsing and highlighting depend on the source. Links and images still read
  // current navigation and asset handlers through DocContext.
  const markdown = useMemo(() => (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={REHYPE_PLUGINS} components={COMPONENTS}>
      {body}
    </ReactMarkdown>
  ), [body]);

  // 目录从渲染出来的标题里取（id 是 rehype-slug 给的，重名标题它已经加了序号）
  useEffect(() => {
    if (!onToc) return;
    const headings = Array.from(bodyRef.current.querySelectorAll(TOC_SELECTOR));
    onToc(headings.map(h => ({ id: h.id, text: h.textContent, level: Number(h.tagName[1]) })));
  }, [body, onToc]);

  return (
    <>
      <style>{css}</style>
      <div className="md-body" ref={bodyRef}>
        {entries.length > 0 && <Frontmatter entries={entries} />}
        <DocContext.Provider value={ctx}>
          {markdown}
        </DocContext.Provider>
      </div>
    </>
  );
}

export default memo(MarkdownDoc);

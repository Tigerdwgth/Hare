import { memo, useEffect, useRef, useState } from 'react';
import { useTheme } from '../theme';
import { useT } from '../i18n/react';
import { resolveDocHref } from './doc-paths';
import { inlineHtmlResources, DOC_FRAME_SOURCE } from './html-inline';

// HTML 文档（报告、图表页）放进沙箱 iframe 里显示。
//
// 沙箱只给 allow-scripts：报告类 HTML 常靠脚本画图，脚本要能跑；但**绝不能**加 allow-same-origin ——
// 页面来自开发机，加了它页面里的脚本就和 Dashboard 同源，能读登录票、localStorage、调同源接口。
// 也不给 allow-top-navigation / allow-popups：页面带不走 Dashboard，也开不了新窗口；
// 链接由注入的小脚本报给父页面（见 html-inline.js），站外的由面板开新标签页。
const SANDBOX = 'allow-scripts';

/**
 * @param {object} props
 * @param {boolean} [props.annotated]
 * @param {string} props.content  HTML 原文
 * @param {string} props.docPath  这篇文档在开发机上的绝对路径
 * @param {string} [props.root]   项目根
 * @param {string} [props.search]
 * @param {string} [props.hash]
 * @param {(target: object) => void} props.onNavigate  点了页面里的链接（resolveDocHref 的结果）
 * @param {(absPath: string) => Promise<string>} props.loadAsset  读开发机上的图片 / 样式 / 脚本，给回 data: URL
 * @param {(skipped: Array<{ url: string, reason: string }>) => void} props.onSkipped  没加载的资源清单
 */
function HtmlDoc({ annotated, content, docPath, root, search = '', hash = '', onNavigate, loadAsset, onSkipped }) {
  const T = useTheme();
  const t = useT();
  const [annotationId] = useState(() => crypto.getRandomValues(new Uint32Array(4)).join('-'));
  const frameRef = useRef(null);
  const scrollYRef = useRef(0);
  // 换了一篇文档：滚动位置从头算。同一篇刷新时留着，重载后滚回去
  const scrollDocRef = useRef(docPath);
  const [srcDoc, setSrcDoc] = useState(null);

  useEffect(() => {
    let cancelled = false;
    if (scrollDocRef.current !== docPath) {
      scrollDocRef.current = docPath;
      scrollYRef.current = 0;
    }
    inlineHtmlResources(content, { docPath, root, search, hash, loadAsset, scrollY: scrollYRef.current }).then(({ html, skipped }) => {
      if (cancelled) return;
      setSrcDoc(annotated ? html + `<script src="${location.origin}/api/doc-annotation-bridge.js" data-document="${annotationId}"></script>` : html);
      onSkipped(skipped);
    });
    return () => { cancelled = true; };
  }, [content, docPath, root, search, hash, loadAsset, onSkipped, annotated, annotationId]);

  useEffect(() => {
    function onMessage(e) {
      // 只认这个 iframe 发来的：页面上别的 iframe、别的窗口发的同形消息不理
      if (e.source !== frameRef.current?.contentWindow) return;
      const data = e.data;
      if (!data || data.source !== DOC_FRAME_SOURCE) return;
      if (data.type === 'scroll' && Number.isFinite(data.y)) scrollYRef.current = data.y;
      if (data.type === 'link' && typeof data.href === 'string') onNavigate(resolveDocHref(data.href, { docPath, root }));
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [docPath, root, onNavigate]);

  if (srcDoc === null) {
    return <div style={{ padding: '1.5rem 2rem', color: T.textMuted, fontSize: '0.8rem' }}>{t('docs.preparingPage')}</div>;
  }
  return (
    <iframe
      ref={frameRef}
      data-annotation-id={annotationId}
      title={docPath}
      sandbox={SANDBOX}
      srcDoc={srcDoc}
      referrerPolicy="no-referrer"
      // 没写背景色的 HTML 默认是白底黑字，夜间主题下也得给它白底，否则黑字落在深色面板上看不见
      style={{ flex: 1, width: '100%', minHeight: 0, border: 'none', background: '#fff' }}
    />
  );
}

export default memo(HtmlDoc);

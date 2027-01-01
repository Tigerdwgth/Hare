import { useEffect, useState } from 'react';
import { useTheme } from '../theme';
import { useT } from '../i18n/react';

// markdown 里的 ```mermaid 代码块 → 图。mermaid 很大（几百 KB），只有文档里真有图时才动态加载，
// 不进首屏包，也不进文档面板自己的那一块。

let mermaidLoader = null;
/** 整个页面只加载一次；加载失败（部署后旧分块被删）下次再试。 */
function loadMermaid() {
  if (!mermaidLoader) {
    mermaidLoader = import('mermaid').then(m => m.default).catch((err) => {
      mermaidLoader = null;
      throw err;
    });
  }
  return mermaidLoader;
}

let nextId = 0;
// 画好的图按主题和源码留着：关掉文档再打开、文档刷新时直接用，不重画
const drawn = new Map();
const DRAWN_LIMIT = 60;

/** 宽图最多缩到七成（字 11 像素左右），再窄就在自己的框里横着滑。mermaid 自己只写了 max-width，会一直缩到看不清 */
const readable = svg => svg.replace(/(<svg[^>]*style="max-width: ([\d.]+)px;)/, (all, head, width) => `${head} min-width: ${Math.round(width * 0.7)}px;`);

/**
 * @param {{ code: string, unit?: string }} props mermaid 图的定义；unit 见 doc-seen.ts
 */
export default function MermaidBlock({ code, unit }) {
  const T = useTheme();
  const t = useT();
  const key = `${T.mode}\0${code}`;
  // html 存成现成的对象：每次渲染都新建一个的话，React 会把同一张图重新塞一遍
  const [state, setState] = useState(() => (drawn.has(key) ? { status: 'ok', html: drawn.get(key) } : { status: 'loading' }));

  useEffect(() => {
    if (drawn.has(key)) { setState({ status: 'ok', html: drawn.get(key) }); return undefined; }
    let cancelled = false;
    const id = `hare-mermaid-${++nextId}`;
    loadMermaid().then(async (mermaid) => {
      // strict：图里的文字不当 HTML 解释、点击回调禁用 —— 文档来自开发机，不能借图表注入脚本
      mermaid.initialize({
        startOnLoad: false,
        securityLevel: 'strict',
        theme: T.mode === 'dark' ? 'dark' : 'default',
        suppressErrorRendering: true,
      });
      const { svg } = await mermaid.render(id, code);
      const html = { __html: readable(svg) };
      drawn.set(key, html);
      if (drawn.size > DRAWN_LIMIT) drawn.delete(drawn.keys().next().value);
      if (!cancelled) setState({ status: 'ok', html });
    }).catch((err) => {
      if (!cancelled) setState({ status: 'error', error: err?.message || String(err) });
    });
    return () => { cancelled = true; };
  }, [key, code, T.mode]);

  if (state.status === 'ok') {
    return <div className="md-mermaid" data-p={unit} data-mermaid="ok" dangerouslySetInnerHTML={state.html} />;
  }
  // 还在加载 / 画不出来（多半是图的语法写错了）：把源码原样给出来，画不出来时说明原因
  return (
    <div className="md-mermaid" data-p={unit} data-mermaid={state.status}>
      {state.status === 'error' && <div className="md-mermaid-error">{t('docs.mermaidFailed', { error: state.error })}</div>}
      <pre><code>{code}</code></pre>
    </div>
  );
}

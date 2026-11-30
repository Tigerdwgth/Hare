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

/**
 * @param {{ code: string }} props mermaid 图的定义
 */
export default function MermaidBlock({ code }) {
  const T = useTheme();
  const t = useT();
  const [state, setState] = useState({ status: 'loading' });

  useEffect(() => {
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
      if (!cancelled) setState({ status: 'ok', svg });
    }).catch((err) => {
      if (!cancelled) setState({ status: 'error', error: err?.message || String(err) });
    });
    return () => { cancelled = true; };
  }, [code, T.mode]);

  if (state.status === 'ok') {
    return <div className="md-mermaid" data-mermaid="ok" dangerouslySetInnerHTML={{ __html: state.svg }} />;
  }
  // 还在加载 / 画不出来（多半是图的语法写错了）：把源码原样给出来，画不出来时说明原因
  return (
    <div className="md-mermaid" data-mermaid={state.status}>
      {state.status === 'error' && <div className="md-mermaid-error">{t('docs.mermaidFailed', { error: state.error })}</div>}
      <pre><code>{code}</code></pre>
    </div>
  );
}

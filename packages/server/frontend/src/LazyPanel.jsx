import { Component, Suspense } from 'react';
import { useTheme } from './theme';
import { ChunkLoadError } from './lazy-chunk';
import { useT } from './i18n/react';
import { BackLayer } from './back-stack';
import { OVERLAY } from './layers';

// 懒加载面板（像素小镇 / 用量 / Markdown 预览）的加载失败处理。
//
// 部署前端就是 rsync 一份新 dist（--delete），旧分块文件当场被删。开着好几天的旧页面
// 手里还是旧 index.html，第一次点「用量」时去拉旧文件名的分块 → 404 → import() 被拒绝。
// React 的 lazy 把这个拒绝当成渲染错误往上抛，没有错误边界接着，整棵树被卸载，页面白屏。
//
// 这里只接「分块没拉到」这一种：它的唯一出路就是刷新拿新的 index.html，在面板原位置
// 说清楚并给个按钮。面板自己渲染出错不是这回事，照旧往上抛，不在这里吞掉。

function LazyFallback() {
  const T = useTheme();
  const t = useT();
  return <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: T.textMuted, fontSize: '0.8rem' }}>{t('common.loading')}</div>;
}

function ReloadPrompt({ onReload }) {
  const T = useTheme();
  const t = useT();
  return (
    <div role="alert" style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '10px', color: T.textSecondary, fontSize: '0.82rem' }}>
      <div>{t('dashboard.staleBuild')}</div>
      <button
        type="button"
        onClick={onReload}
        style={{
          background: T.accentDim, border: `1px solid ${T.borderAccent}`, color: T.accent,
          borderRadius: T.radiusPill, cursor: 'pointer', padding: '5px 16px',
          fontSize: '0.8rem', fontWeight: 500, fontFamily: T.fontSans,
        }}
      >{t('dashboard.reloadPage')}</button>
    </div>
  );
}

export class ChunkErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (!(error instanceof ChunkLoadError)) throw error;   // 面板自己的 bug：交给上层，不冒充「页面已更新」
    return this.props.reloadPrompt;
  }
}

/**
 * 懒加载面板的外壳：加载中显示「加载中…」，分块拉不到时在原位置提示刷新。
 * @param {{children: any, onReload?: () => void, overlayZIndex?: number}} props 弹窗加载期间的提示也要盖在主界面上。
 */
export function LazyPanel({ children, onReload = () => window.location.reload(), overlayZIndex }) {
  const T = useTheme();
  function placePrompt(prompt) {
    return overlayZIndex === undefined ? prompt : (
      <div style={{ position: 'fixed', inset: 0, zIndex: overlayZIndex, background: T.bgPanel, display: 'flex' }}>
        {prompt}
      </div>
    );
  }
  return (
    <ChunkErrorBoundary reloadPrompt={placePrompt(<ReloadPrompt onReload={onReload} />)}>
      <Suspense fallback={placePrompt(<LazyFallback />)}>{children}</Suspense>
    </ChunkErrorBoundary>
  );
}

/**
 * 手机上铺满全屏的懒加载页面，返回键能关掉它。外壳固定定位：分块加载中的「加载中…」不能进页面的 flex 布局（会把终端挤一下）。
 * @param {{ children: any, onBack: () => void, style?: import('react').CSSProperties }} props
 */
export function LazyPage({ children, onBack, style }) {
  return (
    <div style={{ ...OVERLAY, zIndex: 60, display: 'flex', flexDirection: 'column', ...style }}>
      <BackLayer onBack={onBack} />
      <LazyPanel>{children}</LazyPanel>
    </div>
  );
}

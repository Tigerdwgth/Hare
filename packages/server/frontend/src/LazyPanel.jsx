import { Children, Component, Suspense, useReducer } from 'react';
import { actionStyle } from './banner-style';
import { useTheme } from './theme';
import { ChunkLoadError, forgetFailures } from './lazy-chunk';
import { useT } from './i18n/react';
import { BackLayer } from './back-stack';
import { DIALOG_LAYER, OVERLAY } from './layers';
import { useDialogFocus, useEscape } from './useDialogFocus';

// 懒加载面板（像素小镇 / 用量 / Markdown 预览）的加载失败处理。
//
// 分块拉不到有两种：断网；或者线上换了版本 —— 部署前端就是 rsync 一份新 dist（--delete），旧分块文件当场被删，
// 开着好几天的旧页面第一次点「用量」时去拉旧文件名 → 404。React 的 lazy 把失败当成渲染错误往上抛，没有错误边界接着，
// 整棵树被卸载，页面白屏。
//
// 这里只接「分块没拉到」：在面板原位置说清楚，换了版本就请人刷新，否则重试；弹窗和整页还能关掉。
// 面板自己渲染出错不是这回事，照旧往上抛，不在这里吞掉。

/**
 * 面板的内容还没有时，在它的位置上放一句话。action 是下一步的按钮；给了 onClose 就有「关闭」，Esc 也能关。
 * 排成一行，窄了才换行：终端上方的标签条只有一个按钮高。
 */
function Placeholder({ text, action, onAction, onClose }) {
  const T = useTheme();
  const t = useT();
  useEscape(onClose);
  const button = { ...actionStyle(T), marginLeft: 0, minHeight: T.controlSize };
  return (
    <div role={action && 'alert'} style={{ flex: 1, display: 'flex', flexWrap: 'wrap', alignItems: 'center', alignContent: 'center', justifyContent: 'center', gap: '8px 12px', color: T.textSecondary, fontSize: T.fontBody }}>
      {text}
      <div style={{ display: 'flex', gap: 8 }}>
        {action && <button type="button" onClick={onAction} style={button}>{action}</button>}
        {onClose && <button type="button" onClick={onClose} style={{ ...button, background: 'none', borderColor: T.border, color: T.textSecondary }}>{t('common.close')}</button>}
      </div>
    </div>
  );
}

/** 弹窗的位置：拿走焦点。不然在终端里敲着字打开的弹窗，按 Esc 会发给它下面的程序。 */
function DialogCover({ onClose, ...props }) {
  return <div data-dialog-cover ref={useDialogFocus(onClose)} {...props} />;
}

/**
 * panels 说明里面开着哪些面板，变了就是又打开了一个。
 * @extends {Component<{ children: any, panels?: string, reloadPrompt: null | ((error: ChunkLoadError) => any) }, { error: any, panels?: string | null }>}
 */
export class ChunkErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null, panels: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  /** 打开面板时重新拉：以前没拉到的不算数，面板关着的时候才失败的也在内。 */
  static getDerivedStateFromProps({ panels }, state) {
    if (panels === state.panels) return null;
    forgetFailures();
    return { panels, error: null };
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (!(error instanceof ChunkLoadError)) throw error;   // 面板自己的 bug：交给上层，不冒充没拉到
    return this.props.reloadPrompt?.(error);
  }
}

/**
 * 懒加载面板的外壳：加载中显示「加载中…」，分块拉不到时在原位置说明并给出下一步。
 * @param {{children: any, onReload?: () => void, onClose?: () => void, overlayZIndex?: number, dialog?: boolean, frame?: (notice: any) => any}} props
 *   overlayZIndex：弹窗加载期间的提示也要盖在主界面上。盖住了别的东西就要给 onClose，不然人出不来。
 *   dialog：外面已经有弹窗的框了，提示放在框里，同样拿走焦点。
 */
export function LazyPanel({ children, onReload = () => window.location.reload(), onClose, overlayZIndex, dialog = overlayZIndex !== undefined, frame = notice => notice }) {
  const T = useTheme();
  const t = useT();
  const [attempt, retry] = useReducer(n => n + 1, 0);
  function place(content) {
    if (!dialog) return frame(content);
    const style = { flex: 1, display: 'flex', ...overlayZIndex !== undefined && { position: 'fixed', inset: 0, zIndex: overlayZIndex, background: T.bgPanel } };
    return onClose ? <DialogCover onClose={onClose} style={style}>{content}</DialogCover> : <div style={style}>{content}</div>;
  }
  return (
    <ChunkErrorBoundary key={attempt} panels={Children.toArray(children).map(child => child.key).join()} reloadPrompt={({ updated }) => place(<Placeholder onClose={onClose}
      {...updated ? { action: t('dashboard.reloadPage'), onAction: onReload } : { text: t('dashboard.loadFailed'), action: t('common.retry'), onAction: retry }} />)}>
      <Suspense fallback={place(<Placeholder text={t('common.loading')} onClose={onClose} />)}>{children}</Suspense>
    </ChunkErrorBoundary>
  );
}

/** 懒加载的弹窗：内容还没拉到时也关得掉。其余属性原样给弹窗。 */
export function LazyDialog({ dialog, onClose, ...props }) {
  const Dialog = dialog;
  return <LazyPanel overlayZIndex={DIALOG_LAYER} onClose={onClose}><Dialog {...props} onClose={onClose} /></LazyPanel>;
}

/**
 * 手机上铺满全屏的懒加载页面，返回键能关掉它。外壳固定定位：分块加载中的「加载中…」不能进页面的 flex 布局（会把终端挤一下）。
 * @param {{ children: any, onBack: () => void, style?: import('react').CSSProperties, 'data-project-page'?: boolean }} props
 */
export function LazyPage({ children, onBack, style, ...marks }) {
  return (
    <div data-page {...marks} style={{ ...OVERLAY, zIndex: 60, display: 'flex', flexDirection: 'column', ...style }}>
      <BackLayer onBack={onBack} />
      <LazyPanel onClose={onBack}>{children}</LazyPanel>
    </div>
  );
}

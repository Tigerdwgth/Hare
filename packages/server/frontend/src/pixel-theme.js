// 像素小镇的设计令牌。
//
// 这个子系统是从 VS Code 扩展（pixel-agents）移植过来的，它的样式分两处来源：
//   · VS Code 注入的 `--vscode-*` 主题变量（扩展里白给）
//   · 它自己样式表里的 `--pixel-*` 变量
// 移植进这个浏览器应用时**两套都没带过来**，于是整棵子树里 34 个 `var(--...)`
// 全部解析失败。CSS 的行为是「值无效 → 整条声明作废」，所以症状是一堆看起来
// 毫无关联的毛病，而且一个报错都没有：
//   · 按钮没有背景色、文字颜色靠继承（`var(--pixel-btn-bg)` / `var(--vscode-foreground)`）
//   · `zIndex: 'var(--pixel-controls-z)'` 作废 → z-index 变 auto → 缩放按钮/底部工具条
//     的层级靠 DOM 顺序，会被后面的覆盖层压住，点不着
//   · 暗角（vignette）、提示条背景、工具气泡的状态色全部不生效
//   · 禁用态按钮的 opacity 作废 → 看不出禁用
//
// 所以这里把令牌补齐，值取自本应用的主题对象（theme.js），顺带让小镇跟着
// 深色/浅色主题一起变 —— 原来那套 VS Code 变量是跟编辑器主题走的，在这里无主可跟。
//
// 作用域：只挂在小镇容器那一层（不污染全局），由 PixelView 注入。

export const PIXEL_SCOPE_CLASS = 'pixel-town-scope';

/**
 * 生成作用域内的 CSS 变量定义（CSS 里的注释写英文：它们进 <style>，界面文字扫描会把中文当成残留）。
 *   · --pixel-status-active 是正在跑（与侧栏黄灯同源），--pixel-status-permission 是等你确认；
 *   · 会话的工作阶段令牌名牌、会话列表共用，与侧栏红绿灯同源：黄 = 工作中，绿 = 空闲。
 *     -dim 是同色的浅底，用在名牌/列表行的底色上；主题色都是 6 位十六进制，直接拼透明度；
 *   · 层级：覆盖层(40) < 工具气泡 < 控件，否则按钮会被暗角和气泡压住点不着；
 *   · 「工作中」的状态灯慢呼吸，与侧栏黄灯的 pulse 同一个节奏；
 *   · 会话列表行、名牌的悬停叠一层浅色，不改各自的底色（等你/工作中的行有自己的浅底）。
 * @param {object} T theme.js 的主题对象（DARK / LIGHT）
 * @returns {string} 可直接塞进 <style> 的 CSS
 */
export function pixelThemeCss(T) {
  return `
.${PIXEL_SCOPE_CLASS} {
  /* panels and buttons */
  --pixel-bg: ${T.bgPanel};
  --pixel-btn-bg: ${T.bgCard};
  --pixel-btn-hover-bg: ${T.bgHover};
  --pixel-active-bg: ${T.accentDim};
  --pixel-border: ${T.border};
  --pixel-border-light: ${T.borderAccent};
  --pixel-shadow: 0 4px 16px rgba(0,0,0,0.4);
  --pixel-accent: ${T.accent};
  --pixel-accent-fill: ${T.accentFill};
  --pixel-on-accent: ${T.onAccent};
  --pixel-text: ${T.textPrimary};
  --pixel-text-dim: ${T.textSecondary};
  --pixel-btn-disabled-opacity: 0.35;

  /* secondary actions: close / reset */
  --pixel-close-text: ${T.textMuted};
  --pixel-close-hover: ${T.textPrimary};
  --pixel-reset-text: ${T.danger};
  --pixel-danger-bg: ${T.danger};

  /* characters and tool bubbles */
  --pixel-agent-bg: ${T.bgCard};
  --pixel-agent-hover-bg: ${T.bgHover};
  --pixel-agent-border: ${T.border};
  --pixel-agent-text: ${T.textPrimary};
  --pixel-hint-bg: rgba(0,0,0,0.65);
  --pixel-status-active: ${T.working};
  --pixel-status-permission: ${T.danger};

  /* session phases (name tags + session list); -dim = same color with alpha */
  --pixel-working: ${T.working};
  --pixel-working-dim: ${T.working}2e;
  --pixel-idle: ${T.success};
  --pixel-done: ${T.success};
  --pixel-done-dim: ${T.success}2e;
  --pixel-permission: ${T.danger};
  --pixel-permission-dim: ${T.danger}2e;
  --pixel-offline: ${T.textMuted};

  /* name tags and session list */
  --pixel-font: ${T.fontSans};
  --pixel-label-bg: ${T.bgCard}eb;
  --pixel-label-text: ${T.textPrimary};
  --pixel-label-sub: ${T.textSecondary};
  --pixel-label-border: ${T.borderHover};
  --pixel-label-shadow: 0 1px 4px rgba(0,0,0,0.35);
  --pixel-panel-bg: ${T.bgPanel};
  --pixel-row-hover: ${T.border};

  /* canvas vignette */
  --pixel-vignette: radial-gradient(ellipse at center, rgba(0,0,0,0) 55%, rgba(0,0,0,0.35) 100%);

  /* stacking: overlay(40) < tool bubbles < controls */
  --pixel-overlay-z: 45;
  --pixel-overlay-selected-z: 46;
  --pixel-controls-z: 50;

  /* leftover VS Code theme variables, mapped to this app's theme */
  --vscode-foreground: ${T.textPrimary};
  --vscode-editor-background: ${T.bgBase};
  --vscode-widget-border: ${T.border};
  --vscode-list-activeSelectionBackground: ${T.accentDim};
  --vscode-charts-red: ${T.danger};
  --vscode-charts-green: ${T.success};
  --vscode-charts-yellow: ${T.warning};
  --vscode-charts-blue: ${T.accent};
}
/* working light: slow breathing, same rhythm as the sidebar pulse */
@keyframes pixel-phase-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.35; }
}
.${PIXEL_SCOPE_CLASS} .pixel-phase-pulse { animation: pixel-phase-pulse 1.5s ease-in-out infinite; }
/* hover on roster rows and name tags: overlay a tint, keep each row's own background */
.${PIXEL_SCOPE_CLASS} .pixel-roster-row:hover,
.${PIXEL_SCOPE_CLASS} .pixel-agent-chip:hover { box-shadow: inset 0 0 0 999px var(--pixel-row-hover); }
.${PIXEL_SCOPE_CLASS} .pixel-roster-row:focus-visible,
.${PIXEL_SCOPE_CLASS} .pixel-agent-chip:focus-visible { outline: 2px solid var(--pixel-accent); outline-offset: -2px; }
`;
}

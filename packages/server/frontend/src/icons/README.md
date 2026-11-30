# 界面图标（`src/icons`）

Hare 自己画的一套线性图标，用来顶替界面里那些在不同系统上渲染成彩色表情、大小基线都不统一的 emoji。
不引图标库：几何是照通行的画法（钥匙、齿轮、显示器、电源键……）自己画的，内联 SVG。

```tsx
import { Icon, ICON_BUTTON_BOX } from './icons';

<button title="设置" aria-label="设置" style={{ ...ICON_BUTTON_BOX, color: T.textMuted }}>
  <Icon name="settings" />
</button>
```

## 规范

| 项 | 取值 |
|---|---|
| 画板 | 24 × 24，内容落在 3–21 之间（`tests/icons.test.tsx` 检查每个落点在 1–23 内） |
| 线宽 | 1.75（`ICON_STROKE`），圆头、圆角拐角；只描边不填充 |
| 颜色 | `stroke="currentColor"`：跟所在按钮的文字颜色走。常态 `T.textMuted` / `T.textSecondary`，激活态 `T.accent` |
| 尺寸 | `size` 默认 16；侧栏窄条 18，手机顶栏 20，菜单 15（桌面）/ 18（手机） |
| 无障碍 | 图标永远 `aria-hidden`；名字由按钮的 `aria-label` / `title` 或旁边的文字给 |
| 点击区 | 纯图标按钮用 `ICON_BUTTON_BOX`（28 × 28，图标居中）；手机上 Dashboard 的全局样式会把按钮撑到 44 × 44 |
| 状态 | 悬停 / 按下 / 键盘焦点由页面里的 `.sidebar-btn`、`.view-pill` 样式统一管（`Dashboard.jsx`），禁用态降透明度 |

## 文件

| 文件 | 内容 |
|---|---|
| `icon-paths.ts` | 所有图标的路径数据（`ICON_PATHS`）；名字描述「画的是什么」，不描述「用在哪」 |
| `Icon.tsx` | `<Icon name size strokeWidth />` |
| `icon-button.ts` | `ICON_BUTTON_BOX`：纯图标按钮的外框 |
| `legacy-emoji.ts` | 旧表情 → 图标名的对照（`LEGACY_EMOJI_ICONS`），同一个表情在个别地方意思不同的例外（`LEGACY_EMOJI_EXCEPTIONS`），以及 `findLegacyEmoji` |

## 菜单里的图标

桌面右键菜单 `ContextMenu` 和手机底部操作面板 `MobileActionSheet` 的菜单项都可以带 `icon`（图标名）：

```js
{ label: '置顶', icon: 'pin', onClick: … }
{ label: '接活', icon: 'inbox', checked: on, onClick: … }   // 开关项：role=menuitemcheckbox + aria-checked，开着时行尾画勾
```

只要有一项带图标，整个菜单就排成「图标 | 文字」两栏，没带图标的项留出空位，文字仍对齐同一列；一项都没带时和原来完全一样。
菜单文案（词条）里只放文字，不再带表情前缀。

## 现状：表情已清零，留下的字符

2026-11-30 起，`src/` 的代码与两种语言的词条里，`legacy-emoji.ts` 登记过的表情 / 符号一个都不剩：右键菜单与手机操作面板、会话行与分组、
文件浏览器、附件卡片、迁移对话框、任务看板、文档面板、提问浮层、消息徽标、各处关闭按钮都换成了 `<Icon>`。
`tests/icons.test.tsx` 末尾的全量守护扫所有字面量（注释与 `console` 输出不算，判据同 `npm run i18n:check`），
新加一个旧表情会被拦下，报出该换成的图标名。

有意保留字符的几处登记在那份测试的 `KEPT` 白名单里，每一项都写了理由：

| 哪里 | 留的字符 | 为什么 |
|---|---|---|
| 终端触屏键盘条（`TerminalPanel.jsx`、`mobile/MobileKeyBar.jsx`）、词条「⤓ 最新」 | `↑ ↓ ← → ⏎ ⇥ ⤓` | 键帽：画的就是键盘上那颗键。按钮设了 `font-variant-emoji: text`，系统不会换成彩色表情 |
| 顶栏分屏（`Dashboard.jsx`） | `↑ ↓ ← →` | 箭头就是「往哪边切 / 挪焦点」本身，同键帽处理；删除分屏的 ✕ 已换成 `close` 图标 |
| 迁移标记、设置步骤、诊断文字、线程页标题、迁移计划里的仓库路径 | `→ ←` | 句子里的排版箭头，读作「从 A 到 B」或「设置 → 群机器人」，不是图标 |
| 像素小镇（`pixel-components/`） | `✓ ✕` | 跟像素角色一起保持像素风，不在这套线性图标的范围里 |

发给 agent 的文字和用户自己写的内容（会话名、文件夹名、消息）里的表情不动。

## 加新界面时

1. 文案只写文字；要图标就在按钮里放 `<Icon name="…" />`（纯图标按钮套 `ICON_BUTTON_BOX`，并补 `aria-label` / `title`），菜单项补 `icon`；
2. 测试按 `title` / `aria-label` / `role` 找元素，要断言图标就查 `[data-icon="<名字>"]`；
3. 要新图标：在 `icon-paths.ts` 加一项（24 画板、只描边），要顶替某个表情就在 `legacy-emoji.ts` 登记一行；
4. 真要留一个字符（新的键帽之类），在 `tests/icons.test.tsx` 的 `KEPT` 里登记文件、字符和理由。

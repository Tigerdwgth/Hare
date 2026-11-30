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
```

只要有一项带图标，整个菜单就排成「图标 | 文字」两栏，没带图标的项留出空位，文字仍对齐同一列；一项都没带时和原来完全一样。

## 后续怎么接

还没换掉的表情（多半和文字写在同一个字符串里，比如右键菜单的「📌 置顶」）逐处列在
[docs/roadmap.md「界面图标」](../../../../../docs/roadmap.md#界面图标表情--线性图标) 一节，每一处都写了该用的图标名。换的时候：

1. 字符串里去掉表情，只留文字（文案在词条里的话改词条）；
2. 菜单项补 `icon: '<图标名>'`，按钮里放 `<Icon name="…" />`，纯图标按钮套 `ICON_BUTTON_BOX`；
3. 按 `title` / `aria-label` 改测试里按表情找元素的写法；
4. 把这个文件和它不再出现的表情加进 `tests/icons.test.tsx` 的 `REPLACED` 守护清单；用到了 `LEGACY_EMOJI_EXCEPTIONS` 里的哪一行，就把那一行删掉
   （测试会检查例外清单里的原文还在源码里）；
5. 从 roadmap 的表里删掉这一行。

要新图标：在 `icon-paths.ts` 加一项（24 画板、只描边），要顶替某个表情就在 `legacy-emoji.ts` 登记一行。

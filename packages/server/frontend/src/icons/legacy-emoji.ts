import type { IconName } from './icon-paths';

// 界面里原来当图标用的表情 / 符号字符 → 顶替它的线性图标。
// 2026-11-30 起 src/ 的代码与词条里这些字符已清零，tests/icons.test.tsx 的全量守护从这里取对照（不要另写一份）；
// 有意保留字符的几处（键帽、分屏方向、句中的排版箭头、像素小镇）登记在那份测试的 KEPT 白名单里，带理由。
// 同一个表情在个别地方表达的意思不同时，这里给的是**默认**图标，例外在 LEGACY_EMOJI_EXCEPTIONS 里。
export const LEGACY_EMOJI_ICONS = {
  // 侧栏工具条、顶栏
  '🔑': 'key',
  '👤': 'user',
  '👥': 'users',
  '⚙': 'settings',
  '🖥': 'monitor',
  '⏻': 'power',
  '☰': 'menu',
  '☀': 'sun',
  '🌙': 'moon',
  '🔔': 'bell',
  '🔕': 'bell-off',
  '🙈': 'eye-off',
  // 视图、页签
  '📚': 'book',
  '⌨': 'terminal',
  '🎮': 'gamepad',
  '📊': 'chart',
  '📋': 'board',
  '📄': 'file-text',
  '📃': 'file',
  '🕘': 'history',
  '📁': 'folder',
  '📂': 'folder-open',
  '🗂': 'folders',
  '✉': 'mail',
  // 右键菜单、会话行、对话框
  '📌': 'pin',
  '✎': 'pencil',
  '🗑': 'trash',
  '⧉': 'copy',
  '🚚': 'truck',
  '↳': 'folder-out',
  '＋': 'plus', // i18n-allow: 对照数据（全角加号算中日韩字符），不在界面上显示
  '✓': 'check',
  '✕': 'close',
  '■': 'stop',
  '▶': 'play',
  '↩': 'restore',
  '⋯': 'more',
  '★': 'star',
  '⇄': 'swap',
  '⏸': 'pause',
  '●': 'circle-dot',
  '○': 'circle',
  '🏠': 'home',
  '📎': 'paperclip',
  // 展开 / 收起
  '▸': 'chevron-right',
  '▾': 'chevron-down',
  '▴': 'chevron-up',
  '▼': 'chevron-down',
  // 方向与键位（终端键盘条的键帽保留字符，图标留给按钮以外的地方用）
  '↑': 'arrow-up',
  '↓': 'arrow-down',
  '←': 'arrow-left',
  '→': 'arrow-right',
  '⤓': 'arrow-down-to-line',
  '⏎': 'corner-down-left',
  '⇥': 'arrow-right-to-line',
} as const satisfies Record<string, IconName>;

export type LegacyEmoji = keyof typeof LEGACY_EMOJI_ICONS;

/**
 * 同一个表情、换个地方意思就不一样的几处：「原文所在的文件 + 原文」→ 该用的图标。界面文字在词条里时原文在 src/i18n/locales/zh-CN/ 下。
 * 2026-11-30 全部换完，清单是空的；以后再遇到「默认对照不合适」的旧表情时在这里登记一行（守护测试会核对原文还在源码里）。
 */
export const LEGACY_EMOJI_EXCEPTIONS: readonly { file: string; text: string; icon: IconName }[] = [];

/** 一段文字里出现的所有登记过的表情（守护测试与替换脚本用） */
export function findLegacyEmoji(text: string): LegacyEmoji[] {
  return (Object.keys(LEGACY_EMOJI_ICONS) as LegacyEmoji[]).filter(e => text.includes(e));
}

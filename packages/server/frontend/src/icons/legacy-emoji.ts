// i18n-allow-file: 表情 → 图标的对照数据（按源码 / 词条里的原文匹配），不在界面上显示
import type { IconName } from './icon-paths';

// 界面里原来当图标用的表情 / 符号字符 → 顶替它的线性图标。
// 后续把剩下的表情换掉时（逐处清单见 docs/roadmap.md「界面图标」一节），替换脚本和守护测试都从这里取对照，
// 不要各写一份。同一个表情在个别地方表达的意思不同时，这里给的是**默认**图标，例外在 LEGACY_EMOJI_EXCEPTIONS 里。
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
  '＋': 'plus',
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
  // 方向与键位（终端键盘条；键帽要不要换成图标见 docs/roadmap.md）
  '↑': 'arrow-up',
  '↓': 'arrow-down',
  '←': 'arrow-left',
  '→': 'arrow-right',
  '⤓': 'arrow-down-to-line',
  '⏎': 'corner-down-left',
  '⇥': 'arrow-right-to-line',
} as const satisfies Record<string, IconName>;

export type LegacyEmoji = keyof typeof LEGACY_EMOJI_ICONS;

/** 同一个表情、换个地方意思就不一样的几处：「原文所在的文件 + 原文」→ 该用的图标。界面文字搬进词条后，原文在 src/i18n/locales/zh-CN/ 下 */
export const LEGACY_EMOJI_EXCEPTIONS: readonly { file: string; text: string; icon: IconName }[] = [
  { file: 'src/i18n/locales/zh-CN/sessions.ts', text: '📋 派任务给它…', icon: 'clipboard' },
  { file: 'src/i18n/locales/zh-CN/sessions.ts', text: '接活 ✓', icon: 'inbox' },
  { file: 'src/i18n/locales/zh-CN/sessions.ts', text: '取消置顶', icon: 'pin-off' },
  { file: 'src/i18n/locales/zh-CN/sessions.ts', text: '共享窗口…', icon: 'share' },
  { file: 'src/i18n/locales/zh-CN/sessions.ts', text: '＋ 新建子文件夹', icon: 'folder-plus' },
  { file: 'src/SessionTabs.jsx', text: '＋📁', icon: 'folder-plus' },
  { file: 'src/i18n/locales/zh-CN/sessions.ts', text: '✕ 删除', icon: 'trash' },
  { file: 'src/i18n/locales/zh-CN/mobile.ts', text: '⌨直连', icon: 'keyboard' },
  { file: 'src/i18n/locales/zh-CN/mobile.ts', text: '＋图片', icon: 'image' },
];

/** 一段文字里出现的所有登记过的表情（守护测试与替换脚本用） */
export function findLegacyEmoji(text: string): LegacyEmoji[] {
  return (Object.keys(LEGACY_EMOJI_ICONS) as LegacyEmoji[]).filter(e => text.includes(e));
}

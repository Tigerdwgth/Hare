// 会话里 agent 正在跑的对话 ID（开发机的对话绑定台账经 active_sessions 带下来的 conversationId）。
// 右键菜单里给一项「复制对话 ID」：tmux 崩溃重建后想手动 `claude --resume <id>` / `codex resume <id>` 时要用。
// 旧开发机不带这个字段，菜单里就没有这一项。
import { copyTextToClipboard } from './clipboard.js';
import { t } from './i18n';

/** 菜单里显示的短 ID：UUID 只留前 8 位，其余原样（最长 16 字）。 */
export function shortConversationId(id) {
  const text = String(id || '');
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(text)) return text.slice(0, 8);
  return text.length > 16 ? `${text.slice(0, 15)}…` : text;
}

/** 右键菜单项（ContextMenu 的 items 格式）；没有对话 ID 时返回空数组。 */
export function conversationMenuItems(session) {
  const id = session?.conversationId;
  if (!id) return [];
  return [{
    label: t('sessions.copyConversationId', { id: shortConversationId(id) }),
    icon: 'copy',
    onClick: () => copyTextToClipboard(id, {
      // 浏览器拒绝写剪贴板时给一个能手动选中复制的出口，不能「点了没反应」
      onFailure: (text) => window.prompt(t('sessions.copyConversationPrompt'), text),
    }),
  }];
}

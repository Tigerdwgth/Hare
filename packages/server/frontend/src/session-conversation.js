// 会话里 agent 正在跑的对话 ID（开发机的对话绑定台账经 active_sessions 带下来的 conversationId）。
// 右键菜单里给一项「复制对话 ID」：终端会话重建后想手动 `claude --resume <id>` / `codex resume <id>` 时要用。
// 对不上对话 ID 的会话（还没发话的 codex、不带 --no-daemon 的裸 codex、shell……）退一步给「复制窗口编号」：
// zmx 自己的会话名（zmxName，建好不变、改名也不变），`zmx attach <编号>` 直接接上这个窗口。
// 两个字段旧开发机都不带，菜单里就没有这一项。
import { copyTextToClipboard } from './clipboard.js';
import { t } from './i18n';

/** 菜单里显示的短 ID：UUID 只留前 8 位，其余原样（最长 16 字）。 */
export function shortConversationId(id) {
  const text = String(id || '');
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(text)) return text.slice(0, 8);
  return text.length > 16 ? `${text.slice(0, 15)}…` : text;
}

export function copyItem(label, value, prompt) {
  return {
    label,
    icon: /** @type {const} */ ('copy'),
    onClick: () => copyTextToClipboard(value, {
      // 浏览器拒绝写剪贴板时给一个能手动选中复制的出口，不能「点了没反应」
      onFailure: (text) => window.prompt(prompt, text),
    }),
  };
}

/** 右键菜单项（ContextMenu 的 items 格式）：有对话 ID 给对话 ID，没有就给窗口编号；都没有返回空数组。 */
export function conversationMenuItems(session) {
  const id = session?.conversationId;
  if (id) return [copyItem(t('sessions.copyConversationId', { id: shortConversationId(id) }), id, t('sessions.copyConversationPrompt'))];
  const windowId = session?.zmxName;
  if (windowId) return [copyItem(t('sessions.copyWindowId', { id: shortConversationId(windowId) }), windowId, t('sessions.copyWindowPrompt'))];
  return [];
}

// 「把路径给 agent」：把文档路径放进会话的终端输入，不回车 —— 人接着写要 agent 拿这篇文档做什么。
// 与粘贴 / 拖入文件后的做法一致（TerminalPanel 的上传回执）：路径按 shell 规则加引号，后面留一个空格。
import { encodeInput } from '../terminal-io';
import { quotePath } from '../terminal-upload';

/**
 * @param {(payload: object) => boolean} send  发给 relay；返回是否发出去了
 * @param {{ machineId: string, sessionId: string }} session
 * @param {string} path 开发机上的绝对路径
 * @returns {boolean} 发出去了没有
 */
export function insertPathIntoSession(send, { machineId, sessionId }, path) {
  // tmux 停在 copy-mode（往上翻过历史）时，敲进去的字会被它吃掉：先退出来
  if (!send({ type: 'scroll_to_bottom', machineId, sessionId })) return false;
  return send({ type: 'terminal_input', machineId, sessionId, data: encodeInput(`${quotePath(path)} `) });
}

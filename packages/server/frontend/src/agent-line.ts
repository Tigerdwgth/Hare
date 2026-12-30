// 把一行话或一条命令交给终端里的 agent，按它收得到的写法。
// Codex 把来得太快的字当成粘贴，紧跟着的回车就成了换行：话留在它的框里，没有提交。
// 所以给 Codex 的字一律包成粘贴（它一直开着 bracketed paste），粘贴之后的回车才是提交；`/命令`、`!命令` 也认。
import { formatTextBlock, pasteBlock } from './terminal-io';
import { INTERRUPT_DELAY_MS, sendSlashCommand } from './slash-commands';

const ESC = '\x1b';
/** 清空 agent 自己的输入框。一次 Ctrl+U 只清光标所在的一行，框里有几行草稿时，剩下的会跟着后面的命令一起发出去；多按的几次没有作用。
 * 不能再多：一次收到超过 64 个字符，Claude Code 就当成粘贴，按键和命令都不认了（2.1.358 实测）。 */
export const EMPTY_BOX = '\x15'.repeat(30);

// 「继续」按钮发出去的话，电脑和手机同一句
const CONTINUE_PROMPT = '继续'; // i18n-allow: 发给 agent 的续跑指令（按钮文字另走词条），不随界面语言变

export function agentLine(text: string, bracketedPaste: boolean, harness: string | undefined): string {
  return harness === 'codex' ? pasteBlock(text) : formatTextBlock(text, bracketedPaste);
}

export const continueLine = (harness: string | undefined) => `${agentLine(CONTINUE_PROMPT, false, harness)}\r`;

/** 先打断，再发一条斜杠命令。空闲的 Codex 收到 Ctrl+C 会直接退出，所以给它的是 Esc，再清掉它框里没发的字。 */
export function sendAgentCommand(sendText: (text: string) => void, command: string, harness: string | undefined) {
  if (harness !== 'codex') { sendSlashCommand(sendText, command); return; }
  sendText(ESC);
  setTimeout(() => sendText(`${EMPTY_BOX}${pasteBlock(command)}\r`), INTERRUPT_DELAY_MS);
}

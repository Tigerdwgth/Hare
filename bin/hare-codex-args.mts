// shell 里的 codex 函数（lib/terminal/codex-shell.mts 写进 rc 文件）调用：退出码 0 = 这次要加 --no-daemon。
// 参数就是用户敲给 codex 的参数。不输出任何东西。
import { paneNeedsNoDaemon } from '../lib/terminal/codex-shell.mts';

process.exit(paneNeedsNoDaemon(process.argv.slice(2)) ? 0 : 1);

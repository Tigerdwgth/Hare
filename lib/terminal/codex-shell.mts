// 新版 Codex（0.179 已是这样）在终端里直接敲的 `codex` 会连到共享的后台服务（app-server daemon），
// 它的 hook 在后台进程里跑，查不到是哪个 Hare 会话，状态灯和「需要你处理」都收不到。
// Hare 自己起的 Codex 带 --no-daemon（codex-launch.mts）。这里给用户手敲的那种也补上：往 shell 的 rc 文件
// 写一个 codex 函数，只在 Hare 的终端会话里给 Codex 界面加 --no-daemon，其余情况原样执行。
// 老版 Codex（如 0.144）没有共享后台，也不认 --no-daemon（加了直接报错退出），这种机器不写这一段。
import fs from 'node:fs';
import path from 'node:path';
import { CODEX_IMAGE_ENV, paneLocalCommand } from './codex-launch.mts';
import { socketDirOrNull } from './zmx-exec.mts';

export const BLOCK_BEGIN = '# >>> hare codex >>>';
export const BLOCK_END = '# <<< hare codex <<<';

/** `codex --help` 的输出里有没有 --no-daemon：有才说明这版 Codex 有共享后台、也认这个参数。 */
export function helpOffersNoDaemon(help: string): boolean {
  return /(^|\s)--no-daemon\b/m.test(help);
}

/** 单引号包起来给 sh / bash / zsh 用。 */
function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/**
 * rc 文件里那一段。`function codex {` 的写法在 bash 和 zsh 里都能用，用户另有 codex 别名时也不会解析出错。
 * @param node 跑判断脚本的 Node（≥ 22.18，要加载 .mts）
 * @param script bin/hare-codex-args.mts 的绝对路径
 */
export function shellBlock(node: string, script: string): string {
  return [
    BLOCK_BEGIN,
    '# Written by Hare: in Hare terminal sessions the Codex TUI starts with --no-daemon so Hare sees its status, and may show images.',
    'function codex {',
    `  if [ -n "\${ZMX_SESSION-}" ] && ${shellQuote(node)} ${shellQuote(script)} "$@"; then`,
    `    ${CODEX_IMAGE_ENV} command codex --no-daemon "$@"`,
    '  else',
    '    command codex "$@"',
    '  fi',
    '}',
    BLOCK_END,
  ].join('\n');
}

/** 要写的 rc 文件：已有的 ~/.zshrc、~/.bashrc，加上登录 shell 自己的那个（没有就新建）。 */
export function rcFiles(home: string, loginShell = process.env.SHELL || ''): string[] {
  const files = ['.zshrc', '.bashrc'].filter(name => fs.existsSync(path.join(home, name)));
  const own = { zsh: '.zshrc', bash: '.bashrc' }[path.basename(loginShell)];
  if (own && !files.includes(own)) files.push(own);
  return files.map(name => path.join(home, name));
}

/** 去掉文件里已有的那一段（连同它前面我们加的空行），返回剩下的内容。 */
function withoutBlock(text: string): string {
  const begin = text.indexOf(BLOCK_BEGIN);
  if (begin < 0) return text;
  const end = text.indexOf(BLOCK_END, begin);
  if (end < 0) throw new Error(`${BLOCK_BEGIN} 没有配对的 ${BLOCK_END}，请手动检查`);
  const before = text.slice(0, begin).replace(/\n+$/, '\n');
  const after = text.slice(end + BLOCK_END.length).replace(/^\n/, '');
  return before === '\n' ? after : before + after;
}

/** 写入（或更新）各 rc 文件里的那一段，返回实际改动了的文件。重复执行是幂等的。 */
export function installCodexShell({ home, node, script, loginShell }: {
  home: string; node: string; script: string; loginShell?: string;
}): string[] {
  const block = shellBlock(node, script);
  const changed: string[] = [];
  for (const file of rcFiles(home, loginShell)) {
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const rest = withoutBlock(text);
    const next = `${rest}${rest && !rest.endsWith('\n') ? '\n' : ''}${rest ? '\n' : ''}${block}\n`;
    if (next === text) continue;
    fs.writeFileSync(file, next);
    changed.push(file);
  }
  return changed;
}

/** 从 ~/.zshrc、~/.bashrc 里摘掉那一段，返回实际改动了的文件。 */
export function removeCodexShell(home: string): string[] {
  const changed: string[] = [];
  for (const name of ['.zshrc', '.bashrc']) {
    const file = path.join(home, name);
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    const next = withoutBlock(text);
    if (next === text) continue;
    fs.writeFileSync(file, next);
    changed.push(file);
  }
  return changed;
}

/** 这次 codex 调用要不要加 --no-daemon：只在 Hare 的 zmx 会话里、且这条命令会起 Codex 界面时才加。 */
export function paneNeedsNoDaemon(args: string[], env: NodeJS.ProcessEnv = process.env): boolean {
  const dir = socketDirOrNull();
  if (!env.ZMX_SESSION || !env.ZMX_DIR || !dir || path.resolve(env.ZMX_DIR) !== path.resolve(dir)) return false;
  return paneLocalCommand(['codex', ...args]).length > args.length + 1;
}

export const DEFAULT_LAUNCH_COMMAND = ['codex'];

export const CLI_CMDS = [
  { label: 'codex', cmd: ['codex'] },
  { label: 'claude', cmd: ['claude'] },
  { label: 'agy', cmd: ['agy'] },
  // OpenCode 官方文档（opencode.ai/docs/cli）：在项目目录里不带参数运行 `opencode` 即进入全屏 TUI
  { label: 'opencode', cmd: ['opencode'] },
  { label: 'bash', cmd: ['bash'] },
  { label: 'zsh', cmd: ['zsh'] },
];

/**
 * 某台开发机上能选的启动命令：内置的几项，加上这台机器在配置里自己加的（machine_list 的 launchOptions，
 * 见 lib/launch-options.mts，例如同一个 agent 换一套模型配置）。
 * @param {{ launchOptions?: { label: string, command: string[] }[] } | undefined} machine
 * @returns {{ label: string, cmd: string[] }[]}
 */
export function launchChoices(machine) {
  return [...CLI_CMDS, ...(machine?.launchOptions ?? []).map(o => ({ label: o.label, cmd: o.command }))];
}

/** 两条启动命令是否完全相同（同一个程序带不同参数是不同的选项）。 */
export function sameCommand(a, b) {
  return a.length === b.length && a.every((arg, i) => arg === b[i]);
}

export function getLaunchCommand(command) {
  return (command && command.length > 0) ? command : DEFAULT_LAUNCH_COMMAND;
}

// sessionId 会成为开发机上的会话名，relay 只放行字母、数字、- 和 _，总长不超过 48。
// 所以只取命令名本身（去掉路径）、小写、其余字符折成 -，
// 并截短：`/usr/bin/python3.11` → `new-python3-11-<时间戳>`。daemon 用 `new-<工具>-` 推断工具名。
const COMMAND_NAME_MAX = 24;

export function createSessionId(command, now = Date.now()) {
  const name = getLaunchCommand(command)[0].split('/').pop().toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-').slice(0, COMMAND_NAME_MAX);
  return `new-${name}-${now}`;
}

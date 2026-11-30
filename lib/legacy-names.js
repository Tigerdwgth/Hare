// lib/legacy-names.js
// 产品从 VibeAnything 改名为 Hare（docs/rename-to-hare.md）之后，lib / hooks / bin 里唯一还写着旧名字的 JS 文件。
// 旧名字只为两件事保留，别处一律用新名字：
//
//   1. 改名前启动的会话。tmux 会话和里面的 agent 进程是长寿命的，环境里只有旧名字的变量；它们之后触发的
//      hook、MCP 服务、命令行跑的却是新代码。这几个「注入进会话、之后才被读」的变量用 sessionEnv 读：
//      新名字优先，旧名字其次。写入处（service unit、crontab、Codex 的放行名单之外的一切）只写新名字。
//   2. 改名前的安装。那时写进 Claude / Codex / OpenCode / tmux 配置里的条目带着旧名字，重跑安装或卸载时
//      要认得出是自己的，否则新旧两套会同时生效。
//
// 这里不做的事：配置目录的自动搬迁、旧服务的自动卸载、MCP 工具名的别名 —— 那些在各机器上手工做。
// 等改名前的会话都重开过、各机器都重跑过安装，这个文件连同引用它的分支可以整个删掉。

/** 新名字 → 改名前的名字。只收「注入进会话环境、之后由 hook / MCP 服务 / 命令行读」的变量。 */
const LEGACY_SESSION_ENV = Object.freeze({
  HARE_HOME: 'VIBEANYTHING_HOME',
  HARE_MACHINE_ID: 'VIBEANYTHING_MACHINE_ID',
  HARE_TMUX_SOCKET: 'VIBE_TMUX_SOCKET',
});

/**
 * 读一个会话环境变量：新名字优先，没有再看改名前的名字（为改名前启动的会话保留）。
 * @param {keyof typeof LEGACY_SESSION_ENV} name 新名字
 * @param {object} [env] 默认 process.env
 * @returns {string} 没设时是空串
 */
function sessionEnv(name, env = process.env) {
  return env[name] || env[LEGACY_SESSION_ENV[name]] || '';
}

/** 改名前的产品名（小写）：MCP 服务的注册名、tmux 配置块标记与 OpenCode 插件文件名里用的都是它。 */
const LEGACY_NAME = 'vibeanything';

/** 改名前注册进各家 agent 的 MCP 服务名。 */
const LEGACY_MCP_SERVER = LEGACY_NAME;

/** 改名前写进 ~/.config/opencode/plugins/ 的状态插件文件名。 */
const LEGACY_OPENCODE_PLUGIN = `${LEGACY_NAME}-status.js`;

/** 改名前写进 ~/.tmux.conf 与 ~/.tmux/boot-restore.sh 的块标记。 */
const LEGACY_RESTORE_MARKERS = Object.freeze({
  begin: `# >>> ${LEGACY_NAME} agent-restore >>>`,
  end: `# <<< ${LEGACY_NAME} agent-restore <<<`,
});

/** 改名前的目录名：配置目录 ~/.vibeanything，仓库目录 vibeanything / VibeAnything（各机器大小写不一）。 */
const LEGACY_DIR_NAME = new RegExp(`^\\.?${LEGACY_NAME}$`, 'i');

module.exports = {
  LEGACY_SESSION_ENV, sessionEnv,
  LEGACY_MCP_SERVER, LEGACY_OPENCODE_PLUGIN, LEGACY_RESTORE_MARKERS, LEGACY_DIR_NAME,
};

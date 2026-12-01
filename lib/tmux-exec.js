// lib/tmux-exec.js
// 所有 tmux 调用的唯一出口：决定连哪个 tmux server，并在测试里拦住「连到默认 socket」的调用。
//
// - 生产默认行为不变：没设 HARE_TMUX_SOCKET 时不加任何全局选项，tmux 按 $TMUX / TMUX_TMPDIR / 默认 socket 自己找。
// - HARE_TMUX_SOCKET=<绝对路径>：一律 `tmux -S <路径>`（-S 优先于 $TMUX，继承了用户 $TMUX 的进程也连不到用户的 server）；
//   HARE_TMUX_CONF=<文件> 同时给 `-f`（测试给 /dev/null，免得 lib 新起 server 时加载 ~/.tmux.conf 把用户会话恢复一份）。
// - 哨兵：HARE_TMUX_GUARD=1，或在 `node --test` 的子进程里（NODE_TEST_CONTEXT），却没给 HARE_TMUX_SOCKET
//   → 直接抛错。测试里任何一条漏网的 tmux 调用都会以失败暴露出来，而不是悄悄写进用户正在用的 server
//   （LESSONS_LEARNED 2026-11-25：pty-command 测试在真实 server 上起了 cc-s1 / cc-s2）。
//
// socket 经 sessionEnv 读：命令行 / MCP 服务跑在会话里，改名前启动的会话只有旧名字的变量（lib/legacy-names.js）。
// 配置文件与哨兵只在起 server、跑测试时用，不进会话，直接读新名字。
const { spawnSync, execFile } = require('node:child_process');
const execFileAsync = require('node:util').promisify(execFile);
const { sessionEnv } = require('./legacy-names');

const ENV_SOCKET = 'HARE_TMUX_SOCKET';
const ENV_CONF = 'HARE_TMUX_CONF';
const ENV_GUARD = 'HARE_TMUX_GUARD';

class TmuxSocketGuardError extends Error {
  constructor(args) {
    super(`拒绝在默认 tmux socket 上执行 \`tmux ${args.join(' ')}\`：测试进程（${ENV_GUARD} / NODE_TEST_CONTEXT）必须用 ${ENV_SOCKET} 指定私有 socket`);
    this.name = 'TmuxSocketGuardError';
    this.code = 'TMUX_DEFAULT_SOCKET_GUARD';
  }
}

function guardActive(env) {
  return env[ENV_GUARD] === '1' || !!env.NODE_TEST_CONTEXT;
}

/**
 * 完整的 tmux 参数（全局选项 + 子命令）。
 * @param {string[]} args 子命令及其参数
 * @param {object} [env] 子进程将要拿到的环境；socket / 哨兵在它和 process.env 里都看
 */
function tmuxArgv(args, env) {
  const socket = (env && sessionEnv(ENV_SOCKET, env)) || sessionEnv(ENV_SOCKET);
  if (socket) {
    const conf = (env && env[ENV_CONF]) || process.env[ENV_CONF];
    return ['-S', socket, ...(conf ? ['-f', conf] : []), ...args];
  }
  if (guardActive(process.env) || (env && guardActive(env))) throw new TmuxSocketGuardError(args);
  return args;
}

/** spawnSync('tmux', …) 的替代：参数经 tmuxArgv。 */
function spawnTmuxSync(args, opts = {}) {
  return spawnSync('tmux', tmuxArgv(args, opts.env), opts);
}

function execTmux(args) {
  return execFileAsync('tmux', tmuxArgv(args), { encoding: 'utf8' });
}

module.exports = { tmuxArgv, spawnTmuxSync, execTmux, TmuxSocketGuardError, ENV_SOCKET, ENV_CONF, ENV_GUARD };

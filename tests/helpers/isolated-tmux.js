// tests/helpers/isolated-tmux.js
// 测试专用的私有 tmux server（LESSONS_LEARNED 2026-11-19 / 2026-11-04 两次事故的规矩）：
//   - 一律显式 `-S <自己建的 socket 绝对路径>`，并且环境里去掉 TMUX —— $TMUX 优先于 TMUX_TMPDIR，
//     继承了主会话 $TMUX 的进程裸调 tmux 会连到用户正在用的 server；
//   - `-f /dev/null`：私有 socket 只隔离 server、不隔离配置，不加会加载 ~/.tmux.conf 把用户的会话恢复一份；
//   - 被测代码（daemon、status.js、identity.js）直接调 `tmux`，所以给它们一个 PATH shim：
//     `exec <真 tmux> -S <socket> -f /dev/null "$@"`；
//   - 收尾只按这个 socket kill-server，绝不裸 kill-server。
//   - 进程内调 lib（PtyManager、getTmuxSessions…）的测试用 `useInProcess()`：设 HARE_TMUX_SOCKET，lib/tmux-exec.js
//     就一律 `-S <私有 socket>`；
//   - 哨兵：require 本文件即设 HARE_TMUX_GUARD=1（`node --test` 子进程另有 NODE_TEST_CONTEXT），此后 lib 里任何
//     没指定 socket 的 tmux 调用直接抛错（LESSONS_LEARNED 2026-11-25：旧测试在用户真实 server 上起过 cc-s1 / cc-s2）。
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ENV_SOCKET, ENV_CONF, ENV_GUARD } = require('../../lib/tmux-exec');

process.env[ENV_GUARD] = '1';

/** 用户默认 tmux socket 所在目录（tmux 按 TMUX_TMPDIR 或 /tmp 拼 tmux-<uid>）。私有 socket 绝不能落在这里。 */
function defaultSocketDirs() {
  const uid = process.getuid ? process.getuid() : 0;
  const bases = new Set(['/tmp', '/private/tmp']);
  return [...bases].map((b) => path.join(b, `tmux-${uid}`));
}

function assertPrivateSocket(sock) {
  const real = path.resolve(sock);
  for (const dir of defaultSocketDirs()) {
    if (real === dir || real.startsWith(dir + path.sep)) {
      throw new Error(`isolated-tmux: 拒绝使用默认 tmux socket 目录下的 ${sock}`);
    }
  }
}

function realTmuxPath() {
  const r = spawnSync('/bin/sh', ['-c', 'command -v tmux'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * createIsolatedTmux() 的结果。TypeScript 写的测试按这份说明做类型检查（docs/typescript.md），加减成员时一起改。
 * @typedef {object} IsolatedTmux
 * @property {string} root 这个私有 server 的临时目录
 * @property {string} sock socket 的绝对路径
 * @property {string} shimDir 放 tmux 垫片脚本的目录（给子进程的 PATH 用）
 * @property {string} real 真 tmux 的路径
 * @property {(extra?: Record<string, string | undefined>) => NodeJS.ProcessEnv} env 给子进程用的环境
 * @property {(args: string[], opts?: import('node:child_process').SpawnSyncOptions) => import('node:child_process').SpawnSyncReturns<string>} tmux 直接调真 tmux（显式 -S）
 * @property {(name: string, cwd: string) => void} startIdleSession 建一个已进入 cwd 的空闲窗格
 * @property {() => void} useInProcess 让本进程里的 lib 代码连这个私有 server
 * @property {(name: string) => string} paneOf
 * @property {(target: string) => string} capture
 * @property {() => string} tmuxEnvValue
 * @property {() => void} kill 只收这个私有 server，并还原 useInProcess() 改过的环境变量
 */

/**
 * @param {string} prefix mkdtemp 前缀。放在 os.tmpdir()：unix socket 路径有 104 字节上限，scratchpad 太深
 * @returns {IsolatedTmux | null} 本机没有 tmux 时返回 null
 */
function createIsolatedTmux(prefix = 'hare-tmux-') {
  const real = realTmuxPath();
  if (!real) return null;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const sock = path.join(root, 't.sock');
  assertPrivateSocket(sock);
  const shimDir = path.join(root, 'bin');
  fs.mkdirSync(shimDir);
  fs.writeFileSync(path.join(shimDir, 'tmux'), `#!/bin/sh\nexec ${JSON.stringify(real)} -S ${JSON.stringify(sock)} -f /dev/null "$@"\n`, { mode: 0o755 });

  /** 给子进程（daemon / CLI / 窗格）用的环境：PATH 先走 shim，去掉所有指向用户 tmux 的变量。 */
  function env(extra = {}) {
    const e = { ...process.env, PATH: `${shimDir}:${process.env.PATH}`, [ENV_SOCKET]: sock, [ENV_CONF]: '/dev/null', [ENV_GUARD]: '1' };
    delete e.TMUX;
    delete e.TMUX_PANE;
    delete e.TMUX_TMPDIR;
    // extra 里可以显式给 TMUX / TMUX_PANE（扮演窗格里的进程）；值为 undefined 表示去掉该变量
    for (const [k, v] of Object.entries(extra)) {
      if (v === undefined) delete e[k];
      else e[k] = v;
    }
    return e;
  }

  /** 直接调真 tmux，显式 -S（测试自己用）。 */
  function tmux(args, opts = {}) {
    return spawnSync(real, ['-S', sock, '-f', '/dev/null', ...args], { encoding: 'utf8', timeout: 5000, env: env(), ...opts });
  }

  // new-session 返回时，窗格子进程可能还没执行 chdir；Linux 的 pane_current_path 此时仍是 server 的目录。
  // 由窗格内的命令发信号，保证扫描前 cwd 已生效。wait-for 会保留先到的信号，不靠 sleep 猜启动时机。
  function startIdleSession(name, cwd) {
    const ready = `ready-${name}`;
    const started = tmux(['new-session', '-d', '-s', name, '-c', cwd,
      '/bin/sh', '-c', 'unset TMUX; "$1" -S "$2" -f /dev/null wait-for -S "$3"; exec sleep 600',
      'sh', real, sock, ready]);
    if (started.status !== 0) throw started.error || new Error(started.stderr);
    const waited = tmux(['wait-for', ready]);
    if (waited.status !== 0) throw waited.error || new Error(waited.stderr);
  }

  // useInProcess() 之前的 process.env 取值，kill() 时还原
  let saved = null;
  const IN_PROCESS_KEYS = [ENV_SOCKET, ENV_CONF, 'TMUX', 'TMUX_PANE', 'TMUX_TMPDIR'];

  /** 让本测试进程里直接调用的 lib 代码连这个私有 server（kill() 时还原）。 */
  function useInProcess() {
    if (!saved) saved = Object.fromEntries(IN_PROCESS_KEYS.map((k) => [k, process.env[k]]));
    process.env[ENV_SOCKET] = sock;
    process.env[ENV_CONF] = '/dev/null';
    delete process.env.TMUX;
    delete process.env.TMUX_PANE;
    delete process.env.TMUX_TMPDIR;
  }

  return {
    root, sock, shimDir, real, env, tmux, startIdleSession, useInProcess,
    paneOf: (name) => tmux(['display-message', '-p', '-t', `=${name}:`, '#{pane_id}']).stdout.trim(),
    capture: (target) => tmux(['capture-pane', '-p', '-J', '-t', target, '-S', '-200']).stdout,
    /** 窗格里进程看到的 $TMUX（socket,server_pid,session） */
    tmuxEnvValue: () => `${sock},0,0`,
    kill() {
      tmux(['kill-server'], { stdio: 'ignore' });   // 只是 -S 指定的这个私有 server
      fs.rmSync(root, { recursive: true, force: true });
      if (saved) {
        for (const [k, v] of Object.entries(saved)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
        saved = null;
      }
    },
  };
}

module.exports = { createIsolatedTmux, realTmuxPath, assertPrivateSocket };

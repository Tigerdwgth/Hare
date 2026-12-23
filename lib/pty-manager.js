// lib/pty-manager.js
const pty = require('node-pty');
const os = require('node:os');
const { launchDirectory } = require('./launch-directory.mts');
const { createCodexWhip, matchesWhipError } = require('./codex-whip');
const { sanitizeTmuxName } = require('./messaging/protocol');
const terminal = require('./terminal/index.mts');
const { quoteShellArg } = require('./shell-quote.mts');

const DEFAULT_CODEX_WHIP = { enabled: true, cooldownMs: 30000 };

/** Keep existing Dashboard names stable for the relay ownership ledger. */
function dashboardTmuxName(sessionId) {
  const base = Array.from(sanitizeTmuxName(sessionId)).slice(0, 48).join('').replace(/-+$/, '');
  return 'cc-' + (base || 'session');
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 描述「起 daemon 的那个终端」的变量（颜色开关、终端程序、所在 tmux 窗格）。 */
const LAUNCHER_TERMINAL_VARS = [
  'NO_COLOR', 'FORCE_COLOR', 'CLICOLOR_FORCE', 'TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'TERM_SESSION_ID',
  'TMUX', 'TMUX_PANE', 'ITERM_SESSION_ID', 'WT_SESSION', 'VTE_VERSION',
  'ORCA_IMAGE_PROTOCOL', 'KITTY_WINDOW_ID', 'WEZTERM_EXECUTABLE', 'WEZTERM_VERSION',
];

function getCleanEnv() {
  const cleanEnv = { ...process.env };
  delete cleanEnv.CLAUDECODE;
  delete cleanEnv.CLAUDE_CODE_SSE_PORT;
  delete cleanEnv.CLAUDE_CODE_ENTRYPOINT;
  cleanEnv.IS_SANDBOX = '1';
  // 会话画在浏览器的 xterm.js 里，不是起 daemon 的那个终端：启动 daemon 的 shell 留下的终端描述一律不带进会话。
  // 从 agent 的 shell 里（它们常设 NO_COLOR=1）手工起 daemon 时，不删的话新会话里的 claude / codex 全是黑白的。
  for (const key of LAUNCHER_TERMINAL_VARS) delete cleanEnv[key];
  cleanEnv.TERM = 'xterm-256color';
  cleanEnv.COLORTERM = 'truecolor';
  // 确保 UTF-8 locale：zmx session 用此 env 创建/attach，缺 UTF-8 区域会把中文显示成乱码。
  // launchd 托管的 daemon 环境没有 LANG，会退回 C 区域 —— 这里兜底补回。
  if (!/UTF-?8/i.test(cleanEnv.LANG || '')) cleanEnv.LANG = 'zh_CN.UTF-8';
  if (!cleanEnv.LC_ALL && !cleanEnv.LC_CTYPE) cleanEnv.LC_CTYPE = 'zh_CN.UTF-8';
  if (!cleanEnv.SHELL) cleanEnv.SHELL = '/bin/bash';
  return cleanEnv;
}

function buildCommandString(command) {
  if (!Array.isArray(command) || command.length === 0) return null;
  const { CODEX_IMAGE_ENV, paneLocalCommand } = require('./terminal/codex-launch.mts');
  const [cmd, ...rest] = paneLocalCommand(command);
  const args = [...rest];
  if (cmd === 'claude' && !args.includes('--dangerously-skip-permissions')) {
    args.push('--dangerously-skip-permissions');
  }
  return `${cmd === 'codex' ? `${CODEX_IMAGE_ENV} ` : ''}${[cmd, ...args].map(quoteShellArg).join(' ')}`;
}

function buildLoginShellScript(command, { cwd, defaultShell = '/bin/bash' } = {}) {
  const commandString = buildCommandString(command);
  if (!commandString) return null;
  // login shell 不一定 source .bashrc（nvm 通常装在那儿），所以显式 source 一次，
  // 保证 claude/codex 用的是 nvm 管理的 node。
  const nvmInit = '[ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ] && . "${NVM_DIR:-$HOME/.nvm}/nvm.sh"';
  // codex 需要较新 node：仅当 nvm 可用时才切版本，否则（如 homebrew 装的 node）跳过。
  const nvmVersion = command[0] === 'codex' ? 'command -v nvm >/dev/null 2>&1 && nvm use 25 2>/dev/null; ' : '';
  const cwdPrefix = cwd ? `cd -- ${quoteShellArg(cwd)} || exit $?; ` : '';
  return `${nvmInit}; ${nvmVersion}${cwdPrefix}${commandString}; exec ${quoteShellArg(defaultShell)} -l`;
}

function whipErrorLinesOf(state) {
  return terminal.zmx.whipErrorLines(state.name, matchesWhipError);
}

function sendWhipContinue(state) {
  const latest = whipErrorLinesOf(state);
  let sent = false;
  for (const [paneId, line] of latest) {
    if (line <= (state.whipSeen.get(paneId) ?? -1)) continue;
    terminal.zmx.sendWhipContinue(paneId);
    sent = true;
  }
  state.whipSeen = latest;
  return sent;
}

/**
 * zmx 的会话尺寸跟「leader」客户端走：会话没有 leader 时，第一个报尺寸的客户端成为 leader（zmx src/loop.zig
 * handleResize）。我们换 attach 客户端时旧的随后被杀、leader 空出来，新客户端却是在旧的还活着时连上的，
 * 没当上 leader，会话就停在旧尺寸。给客户端一个 SIGWINCH，它会把自己终端的尺寸重报一次并认领。
 * 另有别的客户端是 leader 时（用户自己的终端正附着着）这一报被忽略 —— 那时尺寸跟着最后敲键盘的那个客户端，
 * 这是 zmx 自己的规则，我们不去抢。
 */
function claimZmxSize(p) {
  try { process.kill(p.pid, 'SIGWINCH'); } catch {}
}

/**
 * zmx 的回放里没有图片，重新附着后图片就没了。全屏程序（Codex）的图片都在当前屏幕上，高度一变它会连图整屏重画，
 * 所以回放完把高度减一行、隔一会儿再还原。两次挨得太近，程序会当成没变过。
 */
const REPLAY_SETTLE_MS = 200;
const REDRAW_GAP_MS = 250;
const IMAGE_COMMAND = '\x1b_G';
const inAltScreen = (replay) => replay.lastIndexOf('\x1b[?1049h') > replay.lastIndexOf('\x1b[?1049l');

/**
 * 换下来的 attach 客户端手里可能还有刚写给它、它还没读走的按键，立刻结束它这些字就没了（机器忙的时候碰得到）。
 * 最近写过字的多留一会儿。
 */
const UNREAD_INPUT_MS = 1000;
const LINGER_MS = 300;

/** 终端还没打开时先到的按键最多留多久（直连的按键可能比经 relay 的打开请求先到）。 */
const EARLY_INPUT_MS = 10_000;

class PtyManager {
  constructor({ codexWhip } = {}) {
    // codex 容量/429 限流自动续跑配置。config.json 可能只给了部分字段
    // （loadConfig 是浅合并），这里兜底补全默认值。
    this._codexWhipCfg = { ...DEFAULT_CODEX_WHIP, ...(codexWhip || {}) };
    this._sessions = new Map();
    this._byName = new Map();
    this._earlyInput = new Map();   // sessionId → { data, timer }
  }

  /** 把一个 sessionId 挂到已有的终端上。 */
  _attachRef(sessionId, state, onData, onExit) {
    if (onData) state.onDataCallbacks.set(sessionId, onData);
    if (onExit) state.onExitCallbacks.set(sessionId, onExit);
    state.refIds.add(sessionId);
    this._sessions.set(sessionId, state);
    this._byName.set(state.name, state);
    const early = this._earlyInput.get(sessionId);
    if (!early) return;
    clearTimeout(early.timer);
    this._earlyInput.delete(sessionId);
    this.write(sessionId, early.data);
  }

  /** 摘掉 state 的全部索引（pty 已死或已被 kill）。 */
  _dropState(state) {
    clearTimeout(state.redrawTimer);
    for (const id of state.refIds) {
      if (this._sessions.get(id) === state) this._sessions.delete(id);
    }
    if (this._byName.get(state.name) === state) this._byName.delete(state.name);
  }

  // A fresh attach replays the terminal state to every viewer.
  _spawnAttach(state, { cols, rows, cwd, env, create = null }) {
    const p = this._spawnZmxAttach(state, { cols, rows, cwd, env, create });
    const prev = state.pty;
    clearTimeout(state.redrawTimer);
    state.pty = p;
    state.ready = false;
    state.size = { cols, rows };
    // zmx 的回放带着整份回滚历史：已经在看的观众先清掉自己那份，否则历史在他们的 xterm 里叠成两份
    if (prev) {
      for (const cb of state.onDataCallbacks.values()) {
        try { cb(terminal.zmx.REPLAY_PREAMBLE); } catch {}
      }
    }
    let sizeClaimed = false;
    // 新建的会话没有旧图；还在看的会话没出过图就不用重画；刚接上的不知道，画一次
    let replay = !create && state.hasImages ? '' : null;

    p.onData((data) => {
      if (state.pty !== p) return;
      // zmx：客户端连上并发来回放之后，让它把自己的尺寸再报一次（见 claimZmxSize）
      if (!sizeClaimed) {
        sizeClaimed = true;
        claimZmxSize(p);
        state.ready = true;
        if (state.heldInput) this._writeInput(state, state.heldInput);
        state.heldInput = '';
        if (replay !== null) state.redrawTimer = setTimeout(() => {
          const redraw = inAltScreen(replay);
          replay = null;
          state.hasImages = false;
          if (redraw) this._redrawImages(state, p);
        }, REPLAY_SETTLE_MS);
      }
      if (replay !== null) replay += data;
      if (data.includes(IMAGE_COMMAND)) state.hasImages = true;
      // 红绿灯状态已完全改由 Claude Code hook 驱动，这里不再记录 PTY 输出时间。
      // 抽鞭子检测先跑，命中会给出错的 pane 发 continue；不拦截也不吞数据，
      // 原分发（红绿灯等其它回调）照常收到每一份输出。
      if (state.whip) state.whip.onData(data);
      for (const cb of state.onDataCallbacks.values()) {
        try { cb(data); } catch {}
      }
    });

    p.onExit(() => {
      if (state.pty !== p) return;
      // pty 断开（浏览器关闭），但 zmx session 还在，不销毁 claude
      this._dropState(state);
      for (const cb of state.onExitCallbacks.values()) {
        try { cb(); } catch {}
      }
    });
    if (prev) this._retire(state, prev, { cols, rows });
  }

  /** 结束一个不再用的 attach 客户端。size：接替它的客户端要的尺寸，它走之前会话的尺寸还归它管。 */
  _retire(state, p, size) {
    const kill = () => { try { p.kill(); } catch {} };
    if (Date.now() - state.inputAt > UNREAD_INPUT_MS) { kill(); return; }
    if (size) try { p.resize(size.cols, size.rows); } catch {}
    setTimeout(() => {
      kill();
      const current = this._byName.get(state.name)?.pty;
      if (current && current !== p) claimZmxSize(current);
    }, LINGER_MS);
  }

  _redrawImages(state, p) {
    // 客户端可能刚断开、onExit 还没到：这时改尺寸会抛错，在定时器里没人接，整个 daemon 会退出
    const resize = (rows) => { try { p.resize(state.size.cols, rows); } catch {} };
    if (state.size.rows < 2) return;
    resize(state.size.rows - 1);
    state.redrawTimer = setTimeout(() => resize(state.size.rows), REDRAW_GAP_MS);
  }

  /** zmx 的 attach 客户端。create 给了就是「新建并附着」：会话不存在时 zmx attach 自己会建。 */
  _spawnZmxAttach(state, { cols, rows, cwd, env, create }) {
    const spec = terminal.zmx.attachSpec(state.zmxName, { env, create });
    if (create) terminal.zmx.abortSnapshot();   // 从这里到 waitForSession 返回都是同步的，中途不会再起新的
    return pty.spawn(spec.file, spec.args, { name: 'xterm-256color', cols, rows, cwd, env: spec.env });
  }

  create(sessionId, { cols = 220, rows = 50, command, cwd, onData, onExit, attachOnly = false } = {}) {
    const target = terminal.locateExisting(sessionId);
    if (attachOnly && !target.exists) return null;
    const name = target.name;
    const existing = this._sessions.get(sessionId) || this._byName.get(name);
    const cleanEnv = getCleanEnv();

    // 复用：pty 进程存活就沿用 state。回调按 sessionId 存 —— 同一 sessionId 重连是
    // 覆盖（避免累积重复回调导致输出翻倍），别名接入是新增（不能把对方的回调清掉）。
    // 先换客户端再登记引用：spawn 失败时异常直接抛给调用方，state 原样保留、旧客户端照常在跑。
    // （从前 spawn 也包在探活的 try 里，失败会被当成「pty 已死」摘掉 state，活着的旧客户端就成了孤儿。）
    if (existing) {
      if (processAlive(existing.pty.pid)) {
        this._spawnAttach(existing, { cols, rows, cwd: os.homedir(), env: cleanEnv });
        this._attachRef(sessionId, existing, onData, onExit);
        return { isNew: false };
      }
      this._dropState(existing);
    }
    const cmd = (command && command.length > 0) ? command[0] : 'claude';
    const args = (command && command.length > 1) ? command.slice(1) : [];
    const requestedDir = cwd || process.env.HOME || '/';
    const workdir = target.exists ? os.homedir() : launchDirectory(requestedDir);

    let isNew = false;
    // zmx：新建与附着是同一步（attach 客户端带着命令去建），这里只准备好要建什么
    let zmxCreate = null;
    let zmxName = target.real;
    if (!target.exists) {
      const plan = terminal.zmx.planNew(name, { tool: cmd.split('/').pop() });
      zmxName = plan.real;
      zmxCreate = {
        labels: plan.labels,
        argv: ['bash', '-l', '-c', buildLoginShellScript([cmd, ...args], { cwd: workdir, defaultShell: cleanEnv.SHELL })],
      };
      isNew = true;
    }

    const sessionState = {
      pty: null,
      hasImages: true,              // 画过图（刚接上时还不知道，当作有）
      size: { cols, rows },
      redrawTimer: null,
      ready: false,                 // attach 客户端已就绪，可以写按键（见 write）
      heldInput: '',
      inputAt: 0,                   // 上一次往 attach 客户端写按键的时刻（见 _retire）
      name,
      zmxName,
      onDataCallbacks: new Map(),   // sessionId → cb
      onExitCallbacks: new Map(),   // sessionId → cb
      refIds: new Set(),            // 共用这条 PTY 的所有 sessionId
      whip: null,
      whipSeen: new Map(),          // paneId → 已经处理过（或挂上时就在屏幕上）的最新错误行号
    };

    // 仅 codex 会话挂自动续跑：遇容量/限流错误给出错的 pane 发 continue，其它会话不触发。
    // 挂在 sessionState 上，复用已存在会话、更换 attach 客户端时沿用（不重复创建）。
    // 挂上那一刻屏幕上已有的错误记为已见：那是挂上之前的事，用户可能早就处理过了。
    if (cmd === 'codex' && this._codexWhipCfg.enabled) {
      // 还没建起来的 zmx 会话屏幕上什么都没有
      if (!zmxCreate) sessionState.whipSeen = whipErrorLinesOf(sessionState);
      sessionState.whip = createCodexWhip({
        write: () => sendWhipContinue(sessionState),
        cooldownMs: this._codexWhipCfg.cooldownMs,
        enabled: true,
        onTrigger: (msg) => console.log(`[pty-manager] ${msg} (session ${sessionId})`),
      });
    }

    this._spawnAttach(sessionState, { cols, rows, cwd: workdir, env: cleanEnv, create: zmxCreate });
    // zmx 的守护进程是 attach 客户端起的，等它出现在列表里再返回（调用方紧接着就要重扫会话列表）
    if (zmxCreate && !terminal.zmx.waitForSession(zmxName, { labels: zmxCreate.labels })) {
      const client = sessionState.pty;
      sessionState.pty = null;
      client.kill();
      throw new Error(`zmx 会话 ${zmxName} 没有建起来（看 zmx 的日志目录 logs/）`);
    }
    this._attachRef(sessionId, sessionState, onData, onExit);
    return { isNew };
  }

  /**
   * attach 客户端有输出之前，它的终端还没切到原始模式：这时写进去的字会被系统原样回显一遍（屏幕上多出一份），
   * 回车会变成换行（消息留在输入框里没发出去）。所以先留着，等它就绪再按顺序写。
   */
  write(sessionId, data) {
    const s = this._sessions.get(sessionId);
    if (s?.ready) { this._writeInput(s, data); return; }
    if (s) { s.heldInput += data; return; }
    const early = this._earlyInput.get(sessionId);
    if (early) { early.data += data; return; }
    const timer = setTimeout(() => this._earlyInput.delete(sessionId), EARLY_INPUT_MS);
    timer.unref();
    this._earlyInput.set(sessionId, { data, timer });
  }

  _writeInput(state, data) {
    state.inputAt = Date.now();
    state.pty.write(data);
  }

  resize(sessionId, cols, rows) {
    const state = this._sessions.get(sessionId);
    if (!state || !cols || !rows) return;
    state.size = { cols, rows };
    state.pty.resize(cols, rows);
    claimZmxSize(state.pty);
  }

  destroy(sessionId) {
    const s = this._sessions.get(sessionId);
    if (!s) return;
    s.onDataCallbacks.delete(sessionId);
    s.refIds.delete(sessionId);
    this._sessions.delete(sessionId);
    if (s.refIds.size > 0) {
      s.onExitCallbacks.delete(sessionId);
      return;
    }
    this._retire(s, s.pty);
    this._dropState(s);
  }

  stopSession(sessionId) {
    const state = this._sessions.get(sessionId);
    const target = state ? { name: state.name, real: state.zmxName } : terminal.locate(sessionId);
    const result = terminal.zmx.killSession(target.name, target.real);
    if (!result.ok) throw new Error(result.error);
    // A successful stop also ends the attach client. Keep its references on failure.
    if (state) this._dropState(state);
    return target.name;
  }

  has(sessionId) {
    if (this._sessions.has(sessionId)) return true;
    return terminal.locateExisting(sessionId).exists;
  }

  renameSession(sessionId, newName) {
    const sanitized = sanitizeTmuxName(newName);
    if (!sanitized) return { ok: false, error: '名称不能为空', code: 'rename_empty_name' };

    const target = terminal.locate(sessionId);
    const existing = this._byName.get(target.name);
    const oldName = target.name;
    if (!terminal.zmx.hasSession(oldName)) return { ok: false, error: `会话不存在: ${sessionId}`, code: 'rename_session_not_found', params: { sessionId } };
    if (sanitized === oldName) return { ok: true, oldName: oldName, newName: oldName };
    if (terminal.hasSession(sanitized)) return { ok: false, error: `已存在同名会话: ${sanitized}`, code: 'rename_name_taken', params: { name: sanitized } };
    const r = terminal.zmx.renameSession(oldName, sanitized);
    if (!r.ok) return { ok: false, error: r.error, code: 'rename_failed', params: { detail: r.error } };
    if (existing) {
      const client = existing.pty;
      existing.pty = null;
      this._dropState(existing);
      client.kill();
    }
    return { ok: true, oldName: oldName, newName: sanitized };
  }

  destroyAll() {
    for (const id of [...this._sessions.keys()]) this.destroy(id);
  }
}

module.exports = {
  PtyManager,
  buildLoginShellScript, getCleanEnv, dashboardTmuxName, sanitizeTmuxName,
};

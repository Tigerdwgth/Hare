// lib/pty-manager.js
const fs = require('node:fs');
const os = require('node:os');
const { launchDirectory } = require('./launch-directory.mts');
const { createCodexWhip, matchesWhipError } = require('./codex-whip');
const { sanitizeTmuxName } = require('./messaging/protocol');
const terminal = require('./terminal/index.mts');
const { quoteShellArg } = require('./shell-quote.mts');
const { ZmxClient, directoryOf } = require('./terminal/zmx-client.mts');
const { sessionSocket } = require('./terminal/zmx-exec.mts');
const { changeSession } = require('./terminal/session-lock.mts');

const DEFAULT_CODEX_WHIP = { enabled: true, cooldownMs: 30000 };

/** Keep existing Dashboard names stable for the relay ownership ledger. */
function dashboardTmuxName(sessionId) {
  const base = Array.from(sanitizeTmuxName(sessionId)).slice(0, 48).join('').replace(/-+$/, '');
  return 'cc-' + (base || 'session');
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

/** 屏幕上有比上次更新的错误才发 continue；返回发了没有。 */
async function sendWhipContinue(state) {
  const latest = await terminal.zmx.whipErrorLine(state.zmxName, matchesWhipError);
  if (latest === null) return false;
  const isNew = latest > state.whipSeen;
  if (isNew) await terminal.sendLine(terminal.zmx.paneIdOf(state.zmxName), 'continue');
  state.whipSeen = latest;
  return isNew;
}

/** 起一个客户端把会话建出来。会话从一开始打印的东西先留着，attach 之后交给观众。 */
async function startCreator(real, options) {
  let printed = '';
  let deliver = (data) => { printed += data; };
  const { client, gone } = await terminal.zmx.startSession(real, { ...options, onData: (data) => deliver(data) });
  return {
    gone,
    attach(to) {
      deliver = to;
      if (printed) to(printed);
    },
    leave() { client.kill(); },
  };
}

/**
 * zmx 的回放里没有图片，重新附着后图片就没了。全屏程序（Codex）的图片都在当前屏幕上，高度一变它会连图整屏重画，
 * 所以回放完把高度减一行、隔一会儿再还原。两次挨得太近，程序会当成没变过。
 */
const REPLAY_SETTLE_MS = 200;
const REDRAW_GAP_MS = 250;
const IMAGE_COMMAND = '\x1b_G';
const inAltScreen = (replay) => replay.lastIndexOf('\x1b[?1049h') > replay.lastIndexOf('\x1b[?1049l');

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
    this._opening = new Map();      // sessionId → 还没打开完的请求数
  }

  /** 同一个会话的打开、关闭、改名、停止按来的先后一个个做：每一步都要等 zmx，中间状态会变。 */
  _change(sessionId, change) {
    return changeSession([sessionId, dashboardTmuxName(sessionId)], change);
  }

  /** 让一个 sessionId 看这个终端。 */
  _addViewer(sessionId, state, onData, onExit) {
    if (onData) state.onDataCallbacks.set(sessionId, onData);
    if (onExit) state.onExitCallbacks.set(sessionId, onExit);
    state.refIds.add(sessionId);
    this._sessions.set(sessionId, state);
    this._byName.set(state.name, state);
  }

  /** 终端打开之前先到的按键。 */
  _typeEarlyInput(sessionId) {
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

  /**
   * 接上 zmx 会话 real。creator 是刚把它建出来的客户端（zmx 建会话必须有个带终端的客户端），我们自己的连接一接上它就退场。
   * 换到别的会话时 state 不变，旧连接由调用方关。
   */
  _connect(state, real, creator = null) {
    let handedOver = false;
    const leaveCreator = () => {
      if (handedOver) return;
      handedOver = true;
      creator?.leave();
    };
    // 新建的会话没有旧图；还在看的会话没出过图就不用重画；刚接上的不知道，画一次
    if (creator) state.hasImages = false;

    const client = new ZmxClient(real, state.size, {
      onReplay: () => {
        if (state.pty !== client) return;
        leaveCreator();
        // 回放带着整份回滚历史：已经在看的观众先清掉自己那份，否则历史在他们的 xterm 里叠成两份
        this._deliver(state, terminal.zmx.REPLAY_PREAMBLE);
        clearTimeout(state.redrawTimer);
        state.replay = state.hasImages ? '' : null;
        if (state.replay !== null) state.redrawTimer = setTimeout(() => {
          const redraw = inAltScreen(state.replay);
          state.replay = null;
          state.hasImages = false;
          if (redraw) this._redrawImages(state, client);
        }, REPLAY_SETTLE_MS);
      },
      onData: (data) => { if (state.pty === client) this._deliver(state, data); },
      onSwitch: (target, cwdUri) => { if (state.pty === client) void this._switch(state, target, cwdUri); },
      onClose: () => {
        leaveCreator();
        // 它走了，会话的尺寸没人管了：还接着这个会话的连接报一次自己的
        for (const other of new Set(this._byName.values())) if (other.pty.real === real) other.pty.claimSize();
        if (state.pty !== client) return;
        // 会话结束了（或者观众都走了）
        this._dropState(state);
        this._deliver(state, terminal.zmx.REPLAY_PREAMBLE);
        for (const cb of state.onExitCallbacks.values()) {
          try { cb(); } catch {}
        }
      },
    }, !!creator);
    state.pty = client;
    // 接上之前会话里打印的东西照样给观众：程序一启动就问终端的颜色、能力，等的是观众的终端回答
    creator?.attach((data) => { if (!handedOver) this._deliver(state, data); });
    void creator?.gone.then(() => client.claimSize());
  }

  _deliver(state, data) {
    if (state.replay !== null) state.replay += data;
    if (data.includes(IMAGE_COMMAND)) state.hasImages = true;
    // 红绿灯状态已完全改由 Claude Code hook 驱动，这里不再记录 PTY 输出时间。
    // 抽鞭子检测先跑，命中会给出错的 pane 发 continue；不拦截也不吞数据，
    // 原分发（红绿灯等其它回调）照常收到每一份输出。
    if (state.whip) state.whip.onData(data);
    for (const cb of state.onDataCallbacks.values()) {
      try { cb(data); } catch {}
    }
  }

  /** 会话里的程序让终端换看别的会话（在会话里敲 `hare zmx attach 别的会话`）。没有那个会话就建一个，和 zmx 自己的客户端一样。 */
  async _switch(state, target, cwdUri) {
    const from = state.pty;
    try {
      const creator = await changeSession([target], () => this._createMissing(state, target, cwdUri));
      // 建的时候观众走了、会话停了或改了名：建出来的会话留着，这里不接
      if (state.pty !== from || from.closed) { creator?.leave(); return; }
      this._connect(state, target, creator);
    } catch (error) {
      console.error(`[pty-manager] 切换到会话 ${target} 失败: ${error.message}`);
      return;
    }
    from.close();
  }

  async _createMissing(state, target, cwdUri) {
    if (fs.existsSync(sessionSocket(target))) return null;
    // 目录是 shell 自己报的，未必打得开（目录名里的 % 没转义、目录已删），打不开就从主目录开始
    const cwd = cwdUri ? directoryOf(cwdUri) : '';
    return startCreator(target, {
      size: state.size, cwd: fs.existsSync(cwd) ? cwd : os.homedir(), env: getCleanEnv(),
      create: { labels: terminal.zmx.planNew(target, { real: target }).labels },
    });
  }

  _redrawImages(state, client) {
    if (state.size.rows < 2) return;
    client.resize({ cols: state.size.cols, rows: state.size.rows - 1 });
    state.redrawTimer = setTimeout(() => client.resize(state.size), REDRAW_GAP_MS);
  }

  /**
   * 打开一个会话，没有就新建。
   * @returns {Promise<{ isNew: boolean }|null>} attachOnly 而会话不存在时为 null
   */
  async create(sessionId, options = {}) {
    this._opening.set(sessionId, (this._opening.get(sessionId) || 0) + 1);
    try {
      return await this._change(sessionId, () => this._open(sessionId, options));
    } finally {
      const left = this._opening.get(sessionId) - 1;
      if (left) this._opening.set(sessionId, left);
      else this._opening.delete(sessionId);
    }
  }

  async _open(sessionId, { cols = 220, rows = 50, command, cwd, onData, onExit, attachOnly = false }) {
    const size = { cols, rows };
    const join = (state) => {
      this._show(state, size);
      this._addViewer(sessionId, state, onData, onExit);
      this._typeEarlyInput(sessionId);
      return { isNew: false };
    };
    // 连接还在，会话就还在：不用问 zmx
    const open = this._sessions.get(sessionId);
    if (open && !open.pty.closed) return join(open);

    const { name, entry } = terminal.locate(sessionId, await terminal.sessionEntries());
    if (attachOnly && !entry) return null;
    const existing = this._byName.get(name);
    if (existing && !existing.pty.closed) return join(existing);
    for (const dead of [open, existing]) if (dead) this._dropState(dead);

    const cmd = (command && command.length > 0) ? command[0] : 'claude';
    const cleanEnv = getCleanEnv();
    const plan = entry ? null : terminal.zmx.planNew(name, { tool: cmd.split('/').pop() });
    const state = {
      pty: null,                    // 到 zmx 会话的连接（ZmxClient）
      hasImages: true,              // 画过图（刚接上时还不知道，当作有）
      size,
      redrawTimer: null,
      replay: null,                 // 正在收的回放；null = 不用留（见 _connect）
      name,
      zmxName: entry ? entry.real : plan.real,
      onDataCallbacks: new Map(),   // sessionId → cb
      onExitCallbacks: new Map(),   // sessionId → cb
      refIds: new Set(),            // 共用这条 PTY 的所有 sessionId
      whip: null,
      whipSeen: -1,                 // 已经处理过（或挂上时就在屏幕上）的最新错误行号
    };
    const whips = cmd === 'codex' && this._codexWhipCfg.enabled;
    let creator = null;
    if (plan) {
      const workdir = launchDirectory(cwd || process.env.HOME || '/');
      creator = await startCreator(state.zmxName, {
        size, cwd: workdir, env: cleanEnv,
        create: { labels: plan.labels, argv: ['bash', '-l', '-c', buildLoginShellScript(command?.length ? command : [cmd], { cwd: workdir, defaultShell: cleanEnv.SHELL })] },
      });
    } else if (whips) {
      // 挂上那一刻屏幕上已有的错误记为已见：那是挂上之前的事，用户可能早就处理过了
      state.whipSeen = await terminal.zmx.whipErrorLine(state.zmxName, matchesWhipError) ?? -1;
    }
    if (whips) state.whip = this._createWhip(sessionId, state);
    this._addViewer(sessionId, state, onData, onExit);
    this._connect(state, state.zmxName, creator);
    this._typeEarlyInput(sessionId);
    return { isNew: !!plan };
  }

  /** 连接沿用，请 zmx 再放一遍当前屏给新观众。 */
  _show(state, size) {
    state.size = size;
    clearTimeout(state.redrawTimer);   // 改到一半的高度由这次的尺寸盖掉
    if (state.pty.real === state.zmxName) { state.pty.replay(size); return; }
    // 里面的命令让它换看了别的会话（见 _switch）：打开的是这一个，换回来
    const elsewhere = state.pty;
    this._connect(state, state.zmxName);
    elsewhere.close();
  }

  /** 仅 codex 会话挂自动续跑：遇容量/限流错误给它发 continue，其它会话不触发。挂在 state 上，复用已存在会话时沿用。 */
  _createWhip(sessionId, state) {
    return createCodexWhip({
      write: () => sendWhipContinue(state),
      cooldownMs: this._codexWhipCfg.cooldownMs,
      enabled: true,
      onTrigger: (msg) => console.log(`[pty-manager] ${msg} (session ${sessionId})`),
    });
  }

  write(sessionId, data) {
    const s = this._sessions.get(sessionId);
    if (s) { s.pty.write(data); return; }
    const early = this._earlyInput.get(sessionId);
    if (early) early.data += data;
    else this._keepEarlyInput(sessionId, { data });
  }

  /** 正在打开的终端要等 zmx，机器忙时不止 10 秒：打开完之前不丢。 */
  _keepEarlyInput(sessionId, early) {
    early.timer = setTimeout(() => {
      if (this._opening.has(sessionId)) this._keepEarlyInput(sessionId, early);
      else this._earlyInput.delete(sessionId);
    }, EARLY_INPUT_MS);
    early.timer.unref();
    this._earlyInput.set(sessionId, early);
  }

  async resize(sessionId, cols, rows) {
    if (!cols || !rows) return;
    await this._change(sessionId, async () => {
      const state = this._sessions.get(sessionId);
      if (!state) return;
      state.size = { cols, rows };
      state.pty.resize(state.size);
    });
  }

  async destroy(sessionId) {
    await this._change(sessionId, async () => this._leave(sessionId));
  }

  _leave(sessionId) {
    const s = this._sessions.get(sessionId);
    if (!s) return;
    s.onDataCallbacks.delete(sessionId);
    s.refIds.delete(sessionId);
    this._sessions.delete(sessionId);
    if (s.refIds.size > 0) {
      s.onExitCallbacks.delete(sessionId);
      return;
    }
    s.pty.close();
    this._dropState(s);
  }

  /** @returns {Promise<string>} 停掉的会话名 */
  stopSession(sessionId) {
    return this._change(sessionId, async () => {
      const state = this._sessions.get(sessionId);
      const { name, entry } = state ? { name: state.name, entry: { real: state.zmxName } } : terminal.locate(sessionId, await terminal.sessionEntries());
      if (!entry) throw new Error(`zmx session not found: ${name}`);
      const result = await terminal.killSession(entry.real);
      if (!result.ok) throw new Error(result.error);
      // A successful stop also closes the connection. Keep its references on failure.
      if (state) this._dropState(state);
      return name;
    });
  }

  async renameSession(sessionId, newName) {
    const sanitized = sanitizeTmuxName(newName);
    if (!sanitized) return { ok: false, error: '名称不能为空', code: 'rename_empty_name' };
    return changeSession([sessionId, dashboardTmuxName(sessionId), sanitized], async () => {
      const entries = await terminal.sessionEntries();
      const { name: oldName, entry } = terminal.locate(sessionId, entries);
      if (!entry) return { ok: false, error: `会话不存在: ${sessionId}`, code: 'rename_session_not_found', params: { sessionId } };
      if (sanitized === oldName) return { ok: true, oldName, newName: oldName };
      if (terminal.zmx.findByName(sanitized, entries)) return { ok: false, error: `已存在同名会话: ${sanitized}`, code: 'rename_name_taken', params: { name: sanitized } };
      const r = await terminal.zmx.renameSession(entry.real, sanitized);
      if (!r.ok) return { ok: false, error: r.error, code: 'rename_failed', params: { detail: r.error } };
      const existing = this._byName.get(oldName);
      if (existing) {
        const client = existing.pty;
        existing.pty = null;
        this._dropState(existing);
        client.close();
      }
      return { ok: true, oldName, newName: sanitized };
    });
  }

  /** daemon 退出时：马上断开，不等正在做的事。 */
  destroyAll() {
    for (const id of [...this._sessions.keys()]) this._leave(id);
  }
}

module.exports = {
  PtyManager,
  buildLoginShellScript, getCleanEnv, dashboardTmuxName, sanitizeTmuxName,
};

// tests/helpers/real-agents.js
// 真实 agent（Claude Code / Codex / OpenCode）E2E 的环境搭建（docs/session-messaging.md 7.3 节）。
//
// 规矩（LESSONS_LEARNED 2026-11-04 / 2026-11-19 / 2026-11-20）：
//   - 一切都在临时 HOME 里：hook、MCP 注册、各家配置都只写临时目录，绝不碰用户真实的 ~/.claude、~/.codex、~/.config/opencode；
//   - 凭据只读：Claude 从 macOS 钥匙串（或 ~/.claude/.credentials.json）读出 access token，经 CLAUDE_CODE_OAUTH_TOKEN 给临时进程，
//     不拷 refresh token（临时进程不可能刷新、轮换掉用户真实的登录态）；Codex / OpenCode 拷一份 auth.json，结束时核对原文件没变；
//   - 临时根目录取 realpath：Codex 的 hook 信任键是规范路径，HOME 里带 `//` 或 /var→/private/var 软链时
//     app-server 写的信任和 TUI 算的对不上，启动就弹「Hooks need review」（2026-11-20 实测）；
//   - 关掉更新检查；窗格环境用 `env -i` 从零给，不把跑测试的 Claude Code 会话的 CLAUDECODE / CLAUDE_CODE_* 漏进去
//     （CLAUDECODE=1 会让 status.js 把 Codex 的事件认成 claude）。
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const CLAUDE_TOKEN_MIN_LEFT_MS = 15 * 60_000;

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const which = (name) => {
  const r = spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
};

/** 用户真实配置里的顶层 `key = "value"`（只读，只取第一个 [section] 之前的部分）。 */
function topLevelToml(file, key) {
  if (!fs.existsSync(file)) return null;
  const head = fs.readFileSync(file, 'utf8').split(/^\[/m)[0];
  return (new RegExp(`^${key}\\s*=\\s*"([^"]+)"`, 'm').exec(head) || [])[1] || null;
}

/** Claude 的 OAuth access token（只读）。返回 { token } 或 { unavailable: 原因 }。 */
function readClaudeToken(realHome) {
  let raw = null;
  if (process.platform === 'darwin') {
    const r = spawnSync('security', ['find-generic-password', '-s', 'Claude Code-credentials', '-w'], { encoding: 'utf8' });
    if (r.status === 0) raw = r.stdout;
  }
  const file = path.join(realHome, '.claude', '.credentials.json');
  if (!raw && fs.existsSync(file)) raw = fs.readFileSync(file, 'utf8');
  if (!raw) return { unavailable: '没找到 Claude Code 登录凭据' };
  const oauth = JSON.parse(raw).claudeAiOauth;
  if (!oauth?.accessToken) return { unavailable: 'Claude 凭据里没有 accessToken' };
  if (oauth.expiresAt && oauth.expiresAt - Date.now() < CLAUDE_TOKEN_MIN_LEFT_MS) {
    return { unavailable: 'Claude access token 15 分钟内过期（等真实会话刷新后再跑）' };
  }
  return { token: oauth.accessToken };
}

/**
 * 搭临时 HOME：凭据只读拷贝、各家最小配置、跑真 `--install-status-hooks` 与 `--install-messaging`。
 * @param {{ want: string[], zmxDir: string }} opts
 */
function stageAgentHome({ want, zmxDir }) {
  const realHome = os.homedir();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vrae-')));
  const shimDir = path.join(root, 'bin');
  fs.mkdirSync(shimDir);
  const home = path.join(root, 'home');
  const hareHome = path.join(home, '.hare');
  const secrets = path.join(root, 'secrets');
  for (const d of [home, secrets, path.join(home, '.codex'), path.join(home, '.config', 'opencode'), path.join(home, '.local', 'share', 'opencode')]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  const available = {};
  const originals = [];   // [真实文件, 原 sha256]：结束时核对没被改

  // 窗格里的「全局安装」：投递正文提示 agent 用 `hare msg reply`，npm 全局装过的机器上就是这个命令
  fs.writeFileSync(path.join(shimDir, 'hare'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(CLI)} "$@"\n`, { mode: 0o755 });

  if (want.includes('claude')) {
    const bin = which('claude');
    const cred = bin ? readClaudeToken(realHome) : { unavailable: '没装 claude' };
    if (cred.token) {
      const tokenFile = path.join(secrets, 'claude-token');
      fs.writeFileSync(tokenFile, cred.token, { mode: 0o600 });
      fs.writeFileSync(path.join(shimDir, 'claude-run'),
        `#!/bin/sh\nCLAUDE_CODE_OAUTH_TOKEN="$(cat ${JSON.stringify(tokenFile)})"\nexport CLAUDE_CODE_OAUTH_TOKEN\nexec ${JSON.stringify(bin)} "$@"\n`, { mode: 0o700 });
      available.claude = true;
    } else available.claude = cred.unavailable;
  }
  if (want.includes('codex')) {
    const auth = path.join(realHome, '.codex', 'auth.json');
    if (which('codex') && fs.existsSync(auth)) {
      fs.copyFileSync(auth, path.join(home, '.codex', 'auth.json'));
      fs.chmodSync(path.join(home, '.codex', 'auth.json'), 0o600);
      originals.push([auth, sha256(auth)]);
      const model = topLevelToml(path.join(realHome, '.codex', 'config.toml'), 'model');
      fs.writeFileSync(path.join(home, '.codex', 'config.toml'), [
        model ? `model = "${model}"` : '',
        'model_reasoning_effort = "low"',
        'approval_policy = "never"',
        'sandbox_mode = "danger-full-access"',
        'check_for_update_on_startup = false',
        '', '[tui]', 'screen_reader_detection_done = true', '',
      ].join('\n'));
      available.codex = true;
    } else available.codex = '没装 codex 或没有 ~/.codex/auth.json';
  }
  if (want.includes('opencode')) {
    const auth = path.join(realHome, '.local', 'share', 'opencode', 'auth.json');
    if (which('opencode') && fs.existsSync(auth)) {
      fs.copyFileSync(auth, path.join(home, '.local', 'share', 'opencode', 'auth.json'));
      fs.chmodSync(path.join(home, '.local', 'share', 'opencode', 'auth.json'), 0o600);
      originals.push([auth, sha256(auth)]);
      const realCfg = ['opencode.json', 'opencode.jsonc'].map((f) => path.join(realHome, '.config', 'opencode', f)).find((f) => fs.existsSync(f));
      const model = realCfg ? (/"model"\s*:\s*"([^"]+)"/.exec(fs.readFileSync(realCfg, 'utf8')) || [])[1] : null;
      fs.writeFileSync(path.join(home, '.config', 'opencode', 'opencode.json'), JSON.stringify({
        $schema: 'https://opencode.ai/config.json', ...(model ? { model, small_model: model } : {}), autoupdate: false,
        permission: { bash: 'allow', edit: 'allow', read: 'allow', external_directory: 'allow' },
      }, null, 2));
      available.opencode = true;
    } else available.opencode = '没装 opencode 或没有 OpenCode 登录凭据';
  }

  const env = {
    HOME: home, HARE_HOME: hareHome, HARE_ZMX_DIR: zmxDir, CODEX_HOME: path.join(home, '.codex'),
    PATH: `${shimDir}:${path.dirname(process.execPath)}:${process.env.PATH}`,
    USER: os.userInfo().username, LOGNAME: os.userInfo().username, SHELL: '/bin/zsh',
    TMPDIR: os.tmpdir(), LANG: 'en_US.UTF-8', TERM: 'xterm-256color',
    DISABLE_AUTOUPDATER: '1', OPENCODE_DISABLE_AUTOUPDATE: '1',
  };
  // 窗格启动器：zmx 给会话设的 ZMX_SESSION / ZMX_DIR 要留下（status.js、MCP 服务靠它们认窗格），其余从零给
  const launcher = path.join(shimDir, 'agent-env');
  const kv = Object.entries(env).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(' ');
  fs.writeFileSync(launcher, `#!/bin/sh\nexec /usr/bin/env -i ZMX_SESSION="$ZMX_SESSION" ZMX_DIR="$ZMX_DIR" ${kv} "$@"\n`, { mode: 0o755 });

  const run = (args, extra = {}) => spawnSync('/usr/bin/env', ['-i', ...Object.entries({ ...env, ...extra }).map(([k, v]) => `${k}=${v}`), ...args],
    { encoding: 'utf8', timeout: 120_000, input: '' });
  for (const flag of ['--install-status-hooks', '--install-messaging']) {
    const r = run([process.execPath, CLI, flag]);
    if (r.status !== 0) throw new Error(`${flag} 失败：${r.stdout}${r.stderr}`);
  }
  // 临时 HOME 是全新的：Claude 首次启动会先走主题选择，跳过；「信任此文件夹」留给界面驱动去答
  const claudeJson = path.join(home, '.claude.json');
  if (fs.existsSync(claudeJson)) {
    const cfg = JSON.parse(fs.readFileSync(claudeJson, 'utf8'));
    Object.assign(cfg, { hasCompletedOnboarding: true, theme: 'dark' });
    fs.writeFileSync(claudeJson, JSON.stringify(cfg, null, 2));
  }
  const settings = path.join(home, '.claude', 'settings.json');
  if (fs.existsSync(settings)) {
    const s = JSON.parse(fs.readFileSync(settings, 'utf8'));
    s.skipDangerousModePermissionPrompt = true;
    fs.writeFileSync(settings, JSON.stringify(s, null, 2));
  }

  return {
    root, home, hareHome, shimDir, env, launcher, available, run,
    /** 用户真实凭据文件有没有被动过（应当一个都没有）。 */
    changedOriginals: () => originals.filter(([file, hash]) => sha256(file) !== hash).map(([file]) => file),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

// ── 读各家自己的会话记录：断言「只提交了一次、内容逐字一致」 ───────────────

function jsonl(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

function walk(dir, pred, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, pred, out);
    else if (pred(e.name)) out.push(p);
  }
  return out;
}

const textOf = (content) => (typeof content === 'string' ? content
  : (content || []).filter((c) => c.type === 'text' || c.type === 'input_text').map((c) => c.text).join(''));

/** 某家 agent 收到的、含 needle 的用户 prompt（一次提交一条）。 */
function submittedPrompts(agent, home, needle) {
  if (agent === 'claude') {
    return walk(path.join(home, '.claude', 'projects'), (n) => n.endsWith('.jsonl'))
      .flatMap(jsonl).filter((d) => d.type === 'user' && !d.isMeta).map((d) => textOf(d.message?.content)).filter((t) => t.includes(needle));
  }
  if (agent === 'codex') {
    return walk(path.join(home, '.codex', 'sessions'), (n) => /^rollout-.*\.jsonl$/.test(n))
      .flatMap(jsonl).filter((d) => d.type === 'response_item' && d.payload?.type === 'message' && d.payload.role === 'user')
      .map((d) => textOf(d.payload.content)).filter((t) => t.includes(needle));
  }
  if (agent === 'opencode') {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(home, '.local', 'share', 'opencode', 'opencode.db'), { readOnly: true });
    try {
      const rows = db.prepare(`SELECT p.message_id AS mid, json_extract(p.data, '$.text') AS text FROM part p JOIN message m ON p.message_id = m.id
        WHERE json_extract(m.data, '$.role') = 'user' AND json_extract(p.data, '$.type') = 'text'`).all();
      return rows.map((r) => r.text || '').filter((t) => t.includes(needle));
    } finally { db.close(); }
  }
  throw new Error(`未知 agent ${agent}`);
}

/**
 * Codex 后端限流（HTTP 429）：TUI 只显示「Working (2m…)」，Codex 自己按分钟级退避重试，等多久都不会有回答。
 * 超时报错时附上这一条，免得把后端限流当成投递 bug（2026-11-20 实测两次）。读的是临时 CODEX_HOME 里 Codex 自己的日志库。
 */
function codexThrottled(home, sinceMs) {
  const file = path.join(home, '.codex', 'logs_2.sqlite');
  if (!fs.existsSync(file)) return null;
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare(`SELECT feedback_log_body AS body FROM logs WHERE level = 'WARN' AND ts >= ? AND feedback_log_body LIKE '%429 Too Many Requests%'
      ORDER BY id DESC LIMIT 1`).get(Math.floor(sinceMs / 1000));
    return row ? `Codex 后端限流：${(/stream disconnected[^\n]*/.exec(row.body) || [row.body.slice(-200)])[0]}` : null;
  } finally { db.close(); }
}

module.exports = { stageAgentHome, submittedPrompts, codexThrottled, which };

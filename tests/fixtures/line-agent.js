#!/usr/bin/env node
// tests/fixtures/line-agent.js —— 端到端测试里放在 tmux 窗格中、代替真实 agent TUI 的程序。
//
// 它只做真实 agent 在这条链路上会做的事，全部走真实组件：
//   - 开启括号粘贴模式（\e[?2004h），终端原始模式读输入，像 TUI 一样按「粘贴块 + 回车」认一次提交；
//   - 每次提交时经真实的 hooks/status.js 上报 UserPromptSubmit（带 prompt），处理完上报 Stop（带 last_assistant_message）；
//   - 带恢复参数启动时沿用参数里的对话 ID，并把启动参数记进 $LINE_AGENT_ARGV_LOG（崩溃恢复测试用）；
//   - 正文里要求「显式回复」时，在自己的窗格里调用真实的 `hare msg reply`（像 agent 用 Bash 工具那样）。
// 每次提交的原文追加写进 $LINE_AGENT_LOG（JSON 一行一条），测试据此断言「只提交一次、内容逐字一致」。
//
// 迁移测试（tests/migration-e2e.test.js）另开 LINE_AGENT_STORE=1：像真 agent 一样把对话落在官方位置、按 ID 恢复时从那里读回历史 ——
//   claude   $CLAUDE_CONFIG_DIR|~/.claude/projects/<cwd 非字母数字换 -> /<id>.jsonl（恢复时在所有项目目录里找，找不到就报错退出）
//   codex    $CODEX_HOME|~/.codex/sessions/YYYY/MM/DD/rollout-<时间>-<id>.jsonl（首行 session_meta）
//   opencode 历史从真 `opencode export <id>` 读 —— 会话在真 OpenCode 的 SQLite 里
// 问到「暗号是什么」时从历史里找「暗号是 X」作答（Stop 的 last_assistant_message 与 $LINE_AGENT_LOG 里都有）。
// 恢复命令带的首轮 prompt（claude/codex 的位置参数、opencode 的 --prompt）当成第一次提交处理（迁移说明那一轮）。
// `--version`、`auth status` / `login status` / `auth list` 像真 CLI 一样立即作答（daemon 探测用；LINE_AGENT_VERSION /
// LINE_AGENT_LOGGED_OUT=1 可改）。
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..');
const STATUS = path.join(ROOT, 'hooks', 'status.js');
const CLI = path.join(ROOT, 'bin', 'cli.js');
const LOG = process.env.LINE_AGENT_LOG;
// 对话 ID：被当成 claude / codex / opencode 以恢复参数启动时（`--resume <id>`、`resume <id>`、`--session <id>`），
// 像真 agent 一样沿用那个对话的 ID 上报；否则每个进程一个新 ID
const ARGV = process.argv.slice(2);
const AS = process.env.LINE_AGENT_AS || 'claude';
const STORE = process.env.LINE_AGENT_STORE === '1';
const replayHistory = process.env.LINE_AGENT_REPLAY_HISTORY === '1';

// Serve hook inputs for several TUI clients from one persistent process.
if (AS === 'codex' && ARGV[0] === 'app-server') {
  const lines = require('node:readline').createInterface({ input: process.stdin });
  lines.on('line', input => {
    const result = spawnSync(process.execPath, [STATUS, '--codex'], { input, stdio: ['pipe', 'ignore', 'inherit'] });
    if (result.status !== 0) throw new Error('Codex status hook failed');
  });
  return;
}

// 版本与登录态探测：像真 CLI 一样立即作答后退出（不起 TUI）
const DEFAULT_VERSION = { claude: '2.1.329 (Claude Code)', codex: 'codex-cli 0.171.0', opencode: '1.19.5' };
if (ARGV[0] === '--version' || ARGV[0] === '-v') {
  process.stdout.write(`${process.env.LINE_AGENT_VERSION || DEFAULT_VERSION[AS]}\n`);
  process.exit(0);
}
if ((ARGV[0] === 'auth' && (ARGV[1] === 'status' || ARGV[1] === 'list')) || (ARGV[0] === 'login' && ARGV[1] === 'status')) {
  const out = process.env.LINE_AGENT_LOGGED_OUT === '1';
  process.stdout.write(AS === 'opencode' ? `${out ? 0 : 1} credentials\n` : `${out ? 'Not logged in' : 'Logged in'}\n`);
  process.exit(out && AS !== 'opencode' ? 1 : 0);
}

/**
 * 恢复参数：claude `--resume <id> [prompt]`、codex `resume [选项] <id> [prompt]`、
 * opencode `[run] --session|-s <id> [message]`（`-s` 只对 opencode 是会话；codex 的 `-s` 是 sandbox）。
 */
function parseResume(argv) {
  const VALUE = new Set(['-C', '--cd', '-c', '--config', '-m', '--model', '-s', '--sandbox', '-a', '--ask-for-approval', '-p', '--profile', '--permission-mode', '--add-dir', '--agent', '--prompt']);
  let id = null;
  let prompt = null;
  const promptAt = argv.indexOf('--prompt');
  if (promptAt >= 0) prompt = argv[promptAt + 1] || null;
  const at = argv.findIndex(a => a === '--resume' || a === 'resume' || a === '--session' || (AS === 'opencode' && a === '-s'));
  if (at < 0) return { id, prompt };
  if (argv[at] !== 'resume') {
    id = argv[at + 1] || null;
    const rest = argv.slice(at + 2).filter((a, i, arr) => !a.startsWith('-') && !VALUE.has(arr[i - 1]));
    if (!prompt && rest.length) prompt = rest[0];
    return { id, prompt };
  }
  const pos = [];
  for (let i = at + 1; i < argv.length; i++) {
    if (argv[i].startsWith('-')) { if (VALUE.has(argv[i])) i++; continue; }
    pos.push(argv[i]);
  }
  return { id: pos[0] || null, prompt: prompt || pos[1] || null };
}
const RESUME = parseResume(ARGV);
// `opencode run -s <id> <message>`：官方非交互一轮（迁移恢复的首轮），不起 TUI，答完就退出
const RUN_ONCE = STORE && AS === 'opencode' && ARGV[0] === 'run';
const SESSION = RESUME.id || (STORE && AS !== 'opencode' ? require('node:crypto').randomUUID() : `line-agent-${process.pid}`);
// 崩溃恢复测试（tests/agent-restore.test.js）要断言「送进窗格的命令行」：启动参数与工作目录另记一份
if (process.env.LINE_AGENT_ARGV_LOG) {
  fs.appendFileSync(process.env.LINE_AGENT_ARGV_LOG, `${JSON.stringify({ pid: process.pid, argv: ARGV, cwd: process.cwd(), as: process.env.LINE_AGENT_AS || '' })}\n`);
}
const TRANSCRIPT = '/tmp/line-agent/.claude/projects/fixture.jsonl';   // 让 status.js 认出 agent=claude

// ── 对话存储（LINE_AGENT_STORE=1）──
const os = require('node:os');
const claudeRoot = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const codexRoot = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
function walkFiles(dir, out = []) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, out); else out.push(p);
  }
  return out;
}
/** 打开（或新建）这段对话的存储，返回 { file, history: string[] }；恢复时找不到 → 像真 CLI 一样报错退出。 */
function openStore() {
  if (AS === 'opencode') {
    if (!RESUME.id) return { file: null, history: [] };
    const r = spawnSync('opencode', ['export', RESUME.id], { encoding: 'utf8', env: { ...process.env, OPENCODE_DISABLE_AUTOUPDATE: '1' } });
    if (r.status !== 0) { process.stdout.write(`Session not found: ${RESUME.id}\r\n`); process.exit(1); }
    const exp = JSON.parse(r.stdout);
    record({ resumedFrom: 'opencode export', directory: exp.info.directory });
    return { file: null, history: exp.messages.flatMap(m => m.parts.filter(p => p.type === 'text').map(p => p.text)) };
  }
  let file;
  if (AS === 'claude') {
    const projects = path.join(claudeRoot(), 'projects');
    const found = walkFiles(projects).filter(f => path.basename(f) === `${SESSION}.jsonl` && path.dirname(path.dirname(f)) === projects);
    if (RESUME.id && found.length !== 1) { process.stdout.write(`No conversation found with session ID: ${SESSION}\r\n`); process.exit(1); }
    file = found[0] || path.join(projects, process.cwd().replace(/[^A-Za-z0-9]/g, '-'), `${SESSION}.jsonl`);
  } else {
    const found = walkFiles(path.join(codexRoot(), 'sessions')).filter(f => f.endsWith(`-${SESSION}.jsonl`));
    if (RESUME.id && found.length !== 1) { process.stdout.write(`No saved session found with ID ${SESSION}\r\n`); process.exit(1); }
    const d = new Date();
    const ymd = [String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')];
    file = found[0] || path.join(codexRoot(), 'sessions', ...ymd, `rollout-${d.toISOString().replace(/[:.]/g, '-')}-${SESSION}.jsonl`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!fs.existsSync(file) && AS === 'codex') fs.writeFileSync(file, `${JSON.stringify({ type: 'session_meta', payload: { id: SESSION, cwd: process.cwd() } })}\n`);
  const history = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)).filter(e => e.prompt).map(e => e.prompt) : [];
  if (RESUME.id) record({ resumedFrom: file, cwd: process.cwd(), historyTurns: history.length });
  return { file, history };
}
const store = STORE ? openStore() : null;
function remember(prompt, answer) {
  if (!store) return;
  store.history.push(prompt);
  if (store.file) fs.appendFileSync(store.file, `${JSON.stringify({ type: 'user', sessionId: SESSION, cwd: process.cwd(), prompt, answer })}\n`);
  if (AS === 'codex' && replayHistory) {
    for (const [role, text] of [['user', prompt], ['assistant', answer || `Received: ${prompt}`]]) {
      const type = role === 'user' ? 'input_text' : 'output_text';
      fs.appendFileSync(store.file, JSON.stringify({ type: 'response_item', payload: { type: 'message', role, content: [{ type, text }] } }) + '\n');
    }
  }
}
/** 问暗号：从这段对话的历史里找「暗号是 X」。 */
function answerFor(prompt) {
  if (!store || !prompt.includes('暗号是什么')) return null;
  for (const h of store.history) {
    const m = /暗号是\s*([A-Za-z0-9]+)/.exec(h);
    if (m) return `暗号是 ${m[1]}`;
  }
  return '不知道暗号（这段对话里没有）';
}

function hook(event, extra = {}) {
  const r = spawnSync(process.execPath, [STATUS], {
    // 以 codex / opencode 的身份被拉起时显式报 hare_agent（status.js 优先认它），否则靠 transcript 路径认成 claude
    input: JSON.stringify({
      hook_event_name: event, session_id: SESSION, cwd: process.cwd(), transcript_path: store?.file || TRANSCRIPT,
      ...(process.env.LINE_AGENT_AS ? { hare_agent: process.env.LINE_AGENT_AS } : {}), ...extra,
    }),
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  return r.status;
}

function record(entry) {
  if (LOG) fs.appendFileSync(LOG, `${JSON.stringify(entry)}\n`);
}

function handle(prompt) {
  record({ prompt });
  hook('UserPromptSubmit', { prompt });
  process.stdout.write(`收到 ${prompt.length} 字\r\n`);
  const answer = answerFor(prompt);
  remember(prompt, answer);
  if (answer) {
    record({ answer });
    process.stdout.write(`${answer}\r\n`);
    hook('Stop', { last_assistant_message: answer });
    return;
  }
  const id = (/<hare-message id="(m_[A-Za-z0-9_-]+)"/.exec(prompt) || [])[1];
  if (id && prompt.includes('请显式回复')) {
    const child = spawn(process.execPath, [CLI, 'msg', 'reply', id, '-m', 'pong（显式回复）'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (code) => {
      record({ replyExit: code, replyOut: out });
      process.stdout.write(`已回复 ${id}\r\n`);
      hook('Stop', { last_assistant_message: '这段不该被当成自动回复（已显式回复）' });
    });
    return;
  }
  hook('Stop', { last_assistant_message: `自动回复：我看完了 ${prompt.length} 字` });
}

// 一次提交 = 回车；括号粘贴块内的回车只是正文里的换行
let buf = '';
let inPaste = false;
let pending = '';
const START = '\x1b[200~';
const END = '\x1b[201~';

// Local-migration tests inspect the source TUI's focused composer. Keep it
// on fresh lines below any transcript output, with the cursor in the editor.
function renderPrompt() {
  if (process.env.LINE_AGENT_COMPOSER !== '1') return;
  process.stdout.write('\r\x1b[J\r\n');
  const rule = '─'.repeat(process.stdout.columns);
  if (AS === 'claude') {
    const footer = buf ? '' : '? for shortcuts';
    process.stdout.write(`\r\n${rule}\r\n❯ ${buf}\x1b[7m \x1b[0m\r\n${rule}\r\n${footer}\x1b[2A\x1b[${3 + buf.length}G`);
  } else if (AS === 'codex') {
    const input = buf || '\x1b[2mAsk Codex to do anything\x1b[0m';
    process.stdout.write(`\r\n\x1b[1m›\x1b[0m ${input}\r\n\r\n? for shortcuts\x1b[2A\x1b[${3 + buf.length}G`);
  } else {
    const input = buf ? '\x1b[97m' + buf : '\x1b[90mAsk anything... "What is this project?"';
    process.stdout.write(`\r\n  ┃\r\n  ┃  ${input}\x1b[0m\r\n  ┃\r\n  ┃  \x1b[94mBuild \x1b[97mModel \x1b[90mProvider\x1b[0m\r\n  ╹▀▀▀▀\r\nctrl+p commands\x1b[4A\x1b[${6 + buf.length}G`);
  }
}

function feed(chunk) {
  let s = pending + chunk;
  pending = '';
  while (s.length) {
    if (inPaste) {
      const end = s.indexOf(END);
      if (end < 0) {
        // 结束标记可能被拆在两个 chunk 之间：留下尾巴下次再拼
        const keep = Math.min(s.length, END.length - 1);
        buf += s.slice(0, s.length - keep).replace(/\r/g, '\n');
        pending = s.slice(s.length - keep);
        return;
      }
      // tmux paste-buffer 与 xterm 一样把正文里的换行写成 \r，括号粘贴块里的 \r 是换行不是提交
      buf += s.slice(0, end).replace(/\r/g, '\n');
      s = s.slice(end + END.length);
      inPaste = false;
      continue;
    }
    if (s.startsWith(START)) { inPaste = true; s = s.slice(START.length); continue; }
    if (s[0] === '\x1b' && START.startsWith(s)) { pending = s; return; }
    const ch = s[0];
    s = s.slice(1);
    if (ch === '\r' || ch === '\n') {
      const prompt = buf;
      buf = '';
      if (prompt) handle(prompt);
    } else if (ch === '\x03') {
      process.exit(0);
    } else {
      buf += ch;
    }
  }
  renderPrompt();
}

if (RUN_ONCE) {
  if (RESUME.prompt) handle(RESUME.prompt);
  process.exit(0);
}
process.stdout.write('\x1b[?2004h');                        // 开启括号粘贴（与真实 TUI 一样）
process.stdout.write('line-agent 就绪。测试用假密钥 sk-ant-api03-FIXTUREFIXTUREFIXTUREFIXTURE 应被脱敏\r\n');
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', feed);
if (STORE && AS === 'claude') hook('SessionStart', { source: RESUME.id ? 'resume' : 'startup' });
if (replayHistory && RESUME.id) {
  // These clients can paint the stored conversation without firing a hook until the next turn.
  const turns = AS === 'opencode' ? store.history : fs.readFileSync(store.file, 'utf8').trim().split('\n')
    .map(line => JSON.parse(line)).filter(row => row.type === 'response_item').flatMap(row => row.payload.content.map(part => part.text));
  for (const turn of turns) process.stdout.write(turn + '\r\n');
} else hook('Stop');                                         // 启动完成 = 空闲（phase idle）
renderPrompt();
// 恢复命令带的首轮 prompt（迁移说明）：像真 agent 一样当成第一次提交
if (STORE && RESUME.prompt) setTimeout(() => handle(RESUME.prompt), 300);

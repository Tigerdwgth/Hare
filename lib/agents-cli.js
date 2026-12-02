// lib/agents-cli.js
// `hare agents <子命令>`：会话 ↔ agent 对话绑定的命令行入口。
const { restoreAgents } = require('./agent-restore');
const { loadConfig } = require('./config');

const USAGE = `用法: hare agents restore [--dry-run] [--session <tmux 会话名>] [--wait <秒>] [--json]
       hare agents migrate …（跨机迁移对话，见 hare agents migrate --help）

  按对话绑定台账（~/.hare/agent-bindings.json）把每个 tmux 会话里原来的 agent 对话接回来：
  只往空闲的 shell 窗格里送官方恢复命令（claude --resume / codex resume / opencode --session），不杀任何进程。
  --dry-run  只打印计划（只读查询 tmux），不送任何按键
  --session  只处理这一个会话
  --wait     每个窗格最多等多少秒让 shell 画出提示符（默认 15）
`;

function parse(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = /^--([a-z-]+)=(.*)$/.exec(a);
    if (eq) opts[eq[1]] = eq[2];
    else if (a === '--session' || a === '--wait') {
      if (i + 1 >= argv.length) throw new Error(`选项 ${a} 缺少值`);
      opts[a.slice(2)] = argv[++i];
    } else if (a.startsWith('--')) opts[a.slice(2)] = true;
    else opts._.push(a);
  }
  return opts;
}

/** @returns {Promise<number>} 退出码 */
async function run(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  // 跨机迁移（docs/agent-tasks.md 第 5 节）：走本机 socket → relay，参数解析与输出在 lib/migration/cli.js
  if (argv[0] === 'migrate' || argv[0] === 'unarchive') {
    return require('./migration/cli').run(argv[0], argv.slice(1), { stdout, stderr });
  }
  let opts;
  try { opts = parse(argv); } catch (e) { stderr.write(`${e.message}\n${USAGE}`); return 2; }
  if (opts._[0] !== 'restore' || opts.help) { (opts.help ? stdout : stderr).write(USAGE); return opts.help ? 0 : 2; }
  const wait = opts.wait === undefined ? 15 : Number(opts.wait);
  if (!Number.isFinite(wait) || wait < 0) { stderr.write(`--wait 必须是非负数: ${opts.wait}\n`); return 2; }

  const stamp = () => new Date().toISOString();
  const log = opts.json ? () => {} : (line) => stdout.write(`[${stamp()}] ${line}\n`);
  const { plan, locked } = await restoreAgents({
    dryRun: Boolean(opts['dry-run']),
    session: typeof opts.session === 'string' ? opts.session : null,
    waitMs: wait * 1000,
    templates: loadConfig().agentRestore?.commands || {},
    log,
  });
  if (opts.json) stdout.write(`${JSON.stringify({ locked, plan }, null, 2)}\n`);
  else if (!locked && plan.length === 0) log('台账里没有要处理的会话');
  return plan.some(item => item.action === 'pending' || item.action === 'failed') ? 1 : 0;
}

module.exports = { run, USAGE };

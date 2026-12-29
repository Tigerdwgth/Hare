// lib/agents-cli.js
// `hare agents <子命令>`：会话 ↔ agent 对话绑定的命令行入口。
const { restoreAgents } = require('./agent-restore');
const { loadConfig } = require('./config');
const { parseArgs } = require('./messaging/cli');

const USAGE = `用法: hare agents restore [--dry-run] [--session <zmx 会话名>] [--wait <秒>] [--json]
       hare agents migrate …（跨机迁移对话，见 hare agents migrate --help）

  按对话绑定台账（~/.hare/agent-bindings.json）把每个 zmx 会话里原来的 agent 对话接回来：
  只往空闲的 shell 窗格里送官方恢复命令（claude --resume / codex resume / opencode --session），不杀任何进程。
  --dry-run  只打印计划（只读查询 zmx），不送任何按键
  --session  只处理这一个会话
  --wait     每个窗格最多等多少秒让 shell 画出提示符（默认 15）
`;

const VALUE_FLAGS = new Set(['session', 'wait']);
const KNOWN_FLAGS = new Set([...VALUE_FLAGS, 'dry-run', 'json', 'help', 'h']);

/** restore 会往 shell 窗格里送命令：选项写错时不能当没看见继续做，一律拒绝。 */
function parse(argv) {
  const { opts, positional } = parseArgs(argv, VALUE_FLAGS, KNOWN_FLAGS);
  const extra = positional.slice(1);
  if (extra.length) throw new Error(`多余的参数：${extra.join(' ')}`);
  return { ...opts, command: positional[0] };
}

/** @returns {Promise<number>} 退出码 */
async function run(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  // 跨机迁移（docs/machine-load-and-migration.md 第 5 节）：走本机 socket → relay，参数解析与输出在 lib/migration/cli.js
  if (argv[0] === 'migrate' || argv[0] === 'unarchive') {
    return require('./migration/cli').run(argv[0], argv.slice(1), { stdout, stderr });
  }
  let opts;
  try { opts = parse(argv); } catch (e) { stderr.write(`${e.message}\n${USAGE}`); return 2; }
  if (opts.help || opts.h) { stdout.write(USAGE); return 0; }
  if (opts.command !== 'restore') { stderr.write(USAGE); return 2; }
  const wait = opts.wait === undefined ? 15 : Number(opts.wait);
  if (!Number.isFinite(wait) || wait < 0) { stderr.write(`--wait 必须是非负数: ${opts.wait}\n`); return 2; }

  const stamp = () => new Date().toISOString();
  const log = opts.json ? () => {} : (line) => stdout.write(`[${stamp()}] ${line}\n`);
  const { plan, locked } = await restoreAgents({
    dryRun: Boolean(opts['dry-run']),
    session: opts.session ?? null,
    waitMs: wait * 1000,
    templates: loadConfig().agentRestore?.commands || {},
    log,
  });
  if (opts.json) stdout.write(`${JSON.stringify({ locked, plan }, null, 2)}\n`);
  else if (!locked && plan.length === 0) log('台账里没有要处理的会话');
  return plan.some(item => item.action === 'pending' || item.action === 'failed') ? 1 : 0;
}

module.exports = { run, USAGE };

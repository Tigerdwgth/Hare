// lib/messaging/cli.js
// 命令行入口 `hare msg <子命令>`：解析参数 → 调本机 socket → 打印。没有任何判定逻辑。
// 默认输出人读格式，--json 输出与 MCP 工具相同的 JSON。
const { request } = require('./client');
const P = require('./protocol');

const USAGE = `用法: hare msg <子命令> [选项] [--json]

  whoami                                   当前会话的地址与代理身份
  ls [--machine M] [--agent A] [--phase P] [--query Q] [--limit N]
                                           列出能触达的会话（A: claude|codex|opencode|shell|unknown，
                                           P: running|idle|waiting|unknown，Q: 会话名、标题或目录的一部分）；
                                           行尾「」里是它在页面上显示的标题，发消息仍用前面的地址
  send <机器/会话>... (-m <正文> | 从 stdin 读) [--no-reply] [--wait 秒]
                                           可用 @pinned 或 @folder:机器/文件夹ID；--wait 发完等回复
  read <机器/会话> [--lines N] [--pane agent|active|all]
                                           读对方窗格的最近输出（目标机上脱敏，尽力而为）
  wait [<消息id>...] [--session <机器/会话>] [--until reply|idle|running|any] [--timeout 秒]
                                           等回复或状态变化（默认 ${P.LIMITS.waitCli.def} 秒，上限 ${P.LIMITS.waitCli.max}）
  inbox [--all] [--limit N]                收件箱：发给本会话的消息与对方的回复（读取即标记已读）
  reply <消息id> (<正文> | -m <正文> | 从 stdin 读)
                                           回复发给本会话的消息
  ask (<问题> | -m <问题> | 从 stdin 读) [--options "选项A|选项B"] [--timeout 秒]
                                           向人提问：Dashboard / 手机上显示成按钮，菜单栏灯变「等你确认」；
                                           人答了之后回答粘回本会话。--timeout 挂着等（默认不等，上限 ${P.LIMITS.askCli.max}）
`;

// 带值的选项；其余以 -- 开头的是开关
const VALUE_FLAGS = new Set(['machine', 'agent', 'phase', 'query', 'limit', 'm', 'text', 'wait', 'lines', 'pane', 'session', 'until', 'timeout', 'options']);

/**
 * @param {string[]} argv
 * @param {Set<string>} [valueFlags] 带值的选项
 * @param {Set<string>} [knownFlags] 给了就只认这些选项（valueFlags 要包含在内），并要求带值的有值、开关不带值；
 *   写错一个选项就会真动手的命令用它
 */
function parseArgs(argv, valueFlags = VALUE_FLAGS, knownFlags = null) {
  const opts = {};
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { positional.push(...argv.slice(i + 1)); break; }
    const m = /^--?([A-Za-z-]+)(?:=(.*))?$/s.exec(a);
    if (!m) { positional.push(a); continue; }
    const name = m[1];
    if (knownFlags && !knownFlags.has(name)) throw new P.MessagingError('bad_request', `未知选项：${a}`);
    if (knownFlags && !valueFlags.has(name) && m[2] !== undefined) throw new P.MessagingError('bad_request', `选项 --${name} 不带值：${a}`);
    if (m[2] !== undefined) opts[name] = m[2];
    else if (valueFlags.has(name)) {
      if (i + 1 >= argv.length) throw new P.MessagingError('bad_request', `选项 ${a} 缺少值`);
      opts[name] = argv[++i];
    } else opts[name] = true;
    if (knownFlags && opts[name] === '') throw new P.MessagingError('bad_request', `选项 --${name} 缺少值`);
  }
  return { opts, positional };
}

async function readStdin(stdin) {
  if (stdin.isTTY) return null;
  let text = '';
  stdin.setEncoding('utf8');
  for await (const chunk of stdin) text += chunk;
  return text.replace(/\n$/, '');
}

async function bodyText(opts, rest, io) {
  const inline = opts.m ?? opts.text ?? (rest.length ? rest.join(' ') : null);
  if (typeof inline === 'string') return inline;
  const piped = await readStdin(io.stdin);
  if (piped === null) throw new P.MessagingError('bad_request', '缺少正文：用 -m "<正文>" 或从 stdin 传入');
  return piped;
}

/**
 * 调用方所在机器被判为共用账号、且管理员没信任它时（relay 回 sharedAccount / reason: shared_account）给的说明与出路。
 * relay 侧的 hint 里有同样的话（packages/server/agent-identity.js），只升级 relay 时 --json / MCP 也看得到。
 */
const SHARED_ACCOUNT_NOTE = '注意：这台机器上有多个用户的会话（共用 Unix 账号），只能触达本机会话。'
  + '\n要触达其他机器：让管理员在 Dashboard 的开发机面板（🖥）为这台机器打开「信任共用账号」（只在这些用户互相信任时打开），'
  + '或给每个用户用独立的系统账号与 daemon';

/** 页面上显示的标题（会话在 agent 里的名字）；没有就不写。 */
const titled = (text, { title }) => (title ? `${text} 「${title}」` : text);

/** 子命令 → { method, params, render } */
const COMMANDS = {
  whoami: async () => ({
    method: 'whoami', params: {},
    render: r => `${titled(r.ref, r)}（代理身份 ${r.principal}${r.ownerSource === 'defaultOwner' ? '，按机器默认主人' : ''}；agent ${r.agent}；窗格 ${r.pane || '-'}）`
      + (r.sharedAccount ? `\n${SHARED_ACCOUNT_NOTE}` : ''),
  }),

  ls: async ({ opts }) => ({
    method: 'list_sessions',
    params: { machine: opts.machine, agent: opts.agent, phase: opts.phase, query: opts.query, limit: opts.limit },
    render: (r) => {
      const note = r.sharedAccount ? `\n${SHARED_ACCOUNT_NOTE}` : '';
      if (!r.sessions.length) return `（没有能触达的会话）${note}`;
      const rows = r.sessions.map(s => titled(
        `${s.self ? '*' : ' '} ${s.ref.padEnd(36)} ${s.agent.padEnd(8)} ${s.phase.padEnd(8)} ${s.pendingFromMe ? `排队${s.pendingFromMe} ` : ''}${s.cwd}`, s));
      const offline = r.machines.filter(m => !m.messaging).map(m => m.machineId);
      return rows.join('\n') + (r.truncated ? '\n…（还有更多，用 --limit 调大）' : '')
        + (offline.length ? `\n不支持消息的机器（daemon 太旧）: ${offline.join(', ')}` : '') + note;
    },
  }),

  send: async ({ opts, positional }, io) => {
    if (!positional.length) throw new P.MessagingError('bad_request', 'send 至少要一个目标：hare msg send <机器/会话> -m "<正文>"');
    return {
      method: 'send',
      params: { to: positional, text: await bodyText(opts, [], io), expectReply: !opts['no-reply'], wait: opts.wait },
      timeoutMs: opts.wait ? (P.clampInt(opts.wait, P.LIMITS.waitCli, 'wait') + 30) * 1000 : undefined,
      render: (r) => {
        const lines = r.messages.map(m => `${m.id || '-'} → ${m.to}  ${m.status}${m.reason ? `（${m.reason}）` : ''}`);
        if (r.messages.some(m => m.reason === 'shared_account')) lines.push(SHARED_ACCOUNT_NOTE);
        if (r.wait) lines.push(renderWait(r.wait));
        return lines.join('\n');
      },
    };
  },

  read: async ({ opts, positional }) => {
    if (positional.length !== 1) throw new P.MessagingError('bad_request', 'read 需要且只需要一个目标');
    return {
      method: 'read_output', params: { target: positional[0], lines: opts.lines, pane: opts.pane },
      render: r => `── ${r.ref} 窗格 ${r.pane}（${r.lines} 行${r.truncated ? '，上面还有' : ''}，脱敏 ${r.redactions} 处，phase ${r.phase}）──\n${r.text}`,
    };
  },

  wait: async ({ opts, positional }) => {
    const timeout = P.clampInt(opts.timeout, P.LIMITS.waitCli, 'timeout');
    return {
      method: 'wait',
      params: { messages: positional, session: opts.session, until: opts.until, timeout },
      timeoutMs: (timeout + 30) * 1000,
      render: renderWait,
    };
  },

  inbox: async ({ opts }) => ({
    method: 'inbox', params: { unread: !opts.all, limit: opts.limit },
    render: (r) => (r.messages.length
      ? r.messages.map(m => `[${m.id}] ${m.from} → ${m.to}${m.replyTo ? `（回复 ${m.replyTo}${m.auto ? '，自动' : ''}）` : ''}  ${m.status}\n${m.text}`).join('\n\n')
      : '（没有未读消息）'),
  }),

  reply: async ({ opts, positional }, io) => {
    const [id, ...rest] = positional;
    if (!id) throw new P.MessagingError('bad_request', 'reply 需要消息 id：hare msg reply <id> -m "<正文>"');
    return {
      method: 'reply', params: { id, text: await bodyText(opts, rest, io) },
      render: r => r.messages.map(m => `已回复 ${m.replyTo} → ${m.to}（${m.id}，${m.status}）`).join('\n'),
    };
  },

  ask: async ({ opts, positional }, io) => {
    const options = typeof opts.options === 'string' ? opts.options.split('|').map(o => o.trim()).filter(Boolean) : [];
    const timeout = opts.timeout === undefined ? 0 : P.clampInt(opts.timeout, P.LIMITS.askCli, 'timeout');
    return {
      method: 'ask', params: { question: await bodyText(opts, positional, io), options, timeout },
      timeoutMs: timeout ? (timeout + 30) * 1000 : undefined,
      render: renderAsk,
    };
  },
};

/** ask 的结果：当场有人答了 / 还在等（回答之后粘回本会话）。 */
function renderAsk(r) {
  const q = r.question;
  if (q.status === 'answered') return `${q.answeredBy} 回答了 ${q.id}：${q.answer}`;
  const lead = r.status === 'timeout' ? `等到超时还没人回答 ${q.id}` : `已提问 ${q.id}`;
  return `${lead}，人在 Dashboard / 手机上回答后，回答会粘回本会话（不用轮询）。`;
}

function renderWait(r) {
  if (['tasks_done', 'task_done'].includes(r.status) && r.tasks) {
    return r.tasks.map(t => `${t.id} ${t.status}${t.result ? '：' + t.result : ''}`).join('\n');
  }
  if (r.task) {
    // 等任务（hare task wait / msg wait 带 tasks）：命中、看不到、或超时时附上各任务现状
    if (r.status === 'failed') return `任务 ${r.task.id} 不存在或无权访问`;
    return `${r.task.id} ${r.status === 'task_done' ? '已结束' : '有变化'}：${r.task.status}（版本 ${r.task.version}）${r.task.lastEvent ? `\n最近：${r.task.lastEvent.actor} ${r.task.lastEvent.kind}${r.task.lastEvent.text ? `：${r.task.lastEvent.text}` : ''}` : ''}`;
  }
  if (r.status === 'replied') {
    const reply = r.reply;
    return reply ? `收到回复（${reply.id}${reply.auto ? '，自动' : ''}）来自 ${reply.from}:\n${reply.text}` : `消息 ${r.message.id} 已回复`;
  }
  if (r.status === 'failed') return `消息 ${r.message.id} ${r.message.status}${r.message.reason ? `（${r.message.reason}）` : ''}`;
  if (r.status === 'state_changed') {
    return r.session ? `${r.session.ref} 状态: ${r.session.phase}` : `消息 ${r.message.id} 状态: ${r.message.status}`;
  }
  const waiting = [...(r.messages || []), ...(r.tasks || [])].map(m => `${m.id} ${m.status}`);
  return `超时，仍在等待：${waiting.join(', ') || '-'}`;
}

/**
 * @param {string[]} argv `msg` 之后的参数
 * @param {{ stdin?, stdout?, stderr?, request? }} io 测试可注入输出流
 * @returns {Promise<number>} 退出码
 */
async function run(argv, io = {}) {
  return execute({ commands: COMMANDS, usage: USAGE, argv, io });
}

const HELP = ['help', '--help', '-h'];

/**
 * 子命令表的通用执行：解析参数 → 子命令给出 { method, params, render, timeoutMs } → 调本机 socket → 打印。
 * `hare msg` / `task` / `machines` 共用（lib/messaging/task-cli.js）。
 * @param {{ commands: object, usage: string, argv: string[], io?: object, valueFlags?: Set<string>, defaultSub?: string }} spec
 *   defaultSub：没给子命令时用它（`hare machines` 没有子命令）
 */
async function execute({ commands, usage, argv, io = {}, valueFlags = VALUE_FLAGS, defaultSub = null }) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const send = io.request || request;
  let [sub, ...rest] = argv;
  if (defaultSub && (sub === undefined || sub.startsWith('-')) && !HELP.includes(sub)) {
    rest = argv;
    sub = defaultSub;
  }
  if (!sub || HELP.includes(sub) || !Object.hasOwn(commands, sub)) {
    (sub && !HELP.includes(sub) ? stderr : stdout).write(usage);
    return sub && !HELP.includes(sub) ? 1 : 0;
  }
  let json = false;
  try {
    const parsed = parseArgs(rest, valueFlags);
    json = !!parsed.opts.json;
    const cmd = await commands[sub](parsed, { stdin: io.stdin || process.stdin });
    const result = await send(cmd.method, cmd.params, cmd.timeoutMs ? { timeoutMs: cmd.timeoutMs } : {});
    stdout.write(`${json ? JSON.stringify(result, null, 2) : cmd.render(result)}\n`);
    return 0;
  } catch (e) {
    const err = e instanceof P.MessagingError ? e : new P.MessagingError('internal', e.message);
    if (json) stdout.write(`${JSON.stringify({ error: err.toJSON() }, null, 2)}\n`);
    else stderr.write(`错误[${err.code}]: ${err.message}${err.hint ? `\n提示: ${err.hint}` : ''}\n`);
    return 1;
  }
}

module.exports = { run, execute, parseArgs, bodyText, renderWait, USAGE, VALUE_FLAGS };

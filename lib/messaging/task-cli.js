// lib/messaging/task-cli.js
// 命令行入口 `hare task <子命令>` 与 `hare machines`（docs/agent-tasks.md 3.1、4.3 节）：
// 解析参数 → 调本机 socket（与 MCP 工具同一组方法）→ 打印。没有任何判定逻辑，判权与状态机全在 relay。
// 默认输出人读格式，--json 输出与 MCP 工具相同的 JSON。
const { execute, bodyText, renderWait, VALUE_FLAGS } = require('./cli');
const { requiredWorkerName } = require('./tasks');
const P = require('./protocol');

const TASK_USAGE = `用法: hare task <子命令> [选项] [--json]
（跨机器、跨 agent 的工作项看板；agent 自己拆步骤请继续用自己的任务清单）

  ls [--status S[,S…]] [--mine] [--query Q] [--all]
                                    列出任务（默认未结束的；--all 含已完成 / 已取消；--mine 只看我认领的）
  show <任务号>                      任务全文与最近 50 条事件
  new -t <标题> [-m <正文>] [--assign <机器/会话>|auto] [--review <机器/会话>|human|none]
      [--priority P0|P1|P2|P3] [--cwd 目录] [--agent claude|codex|opencode] [--machine M] [--gpu 空闲显存MB]
      [--parent 任务号] [--blocked-by 任务号,任务号]
                                    建任务；依赖完成后按 --assign 派发
  fanout (--parent 任务号 | -t 标题) [--children JSON]
                                    一次派发子任务。JSON 数组也可从 stdin 读。每项含 key、title，可给 assignTo 和 blockedBy
  links <任务号> [--parent 任务号|none] [--blocked-by 任务号,任务号|none]
                                    更改父任务或依赖
  spawn <任务号> --name "登录页修复"  分配空闲 worker 或新开会话。必填名字只用于新会话，请用几个字说明用途，避免编号或随机串
  claim <任务号> | claim --next [--query Q] [--allow-multiple]
                                    认领（--next：挑一个最合适的 todo 认领）
  note <任务号> -m <进展>            记一条进展
  done <任务号> [-m <结论>]          完成（任务需要 review 时请用 review）
  review <任务号> [--to <机器/会话>|human] [-m <说明>]
                                    提交 review（不给 --to 时用任务上的 reviewer，没有就交给人）
  handoff <任务号> --to <机器/会话> [-m <交接备注>]
                                    交接给另一个会话
  release <任务号> [-m <原因>]       做不了，放回 todo
  cancel <任务号> [-m <原因>]        取消（人或建任务的会话）
  approve <任务号> [-m <说明>]       作为 reviewer 通过
  reject <任务号> -m <意见>          作为 reviewer 打回修改
  suggest [<任务号>] [--cwd 目录] [--agent A] [--machine M] [--gpu MB]
                                    推荐接这个任务的会话与机器（不改任何状态）
  worker on|off                     把当前会话标为「接活」（自动指派只派给接活的空闲会话）
  wait <任务号>... [--until changed|any|all] [--timeout 秒]
                                    等任务有变化 / 结束（默认 ${P.LIMITS.waitCli.def} 秒，上限 ${P.LIMITS.waitCli.max}）
`;

const MACHINES_USAGE = `用法: hare machines [--suggest new|task|migrate] [--agent A] [--cwd 目录] [--machine M] [--gpu 空闲显存MB] [--json]

  不带 --suggest：每台在线机器的负载（CPU / 内存 / GPU / 磁盘）、你看得见的 agent 会话忙闲数、已装 agent 版本
  --suggest：按用途给机器排序并写出理由（不可用的排在最后，注明原因）
`;

const TASK_VALUE_FLAGS = new Set([...VALUE_FLAGS, 't', 'title', 'status', 'assign', 'review', 'priority', 'cwd', 'gpu', 'to', 'suggest', 'parent', 'blocked-by', 'children', 'name']);
const SUGGEST_PURPOSE = { new: 'new_session', task: 'task', migrate: 'migrate' };
const UNTIL_ALIAS = { changed: 'task_changed', any: 'task_done', done: 'task_done', all: 'tasks_done', task_changed: 'task_changed', task_done: 'task_done', tasks_done: 'tasks_done' };

const bad = (message, hint) => new P.MessagingError('bad_request', message, hint);
const pct = (v) => (v == null ? '—' : `${Math.round(v * 100)}%`);
const gb = (mb) => (mb == null ? '—' : (mb / 1024).toFixed(1));

function oneId(positional, sub) {
  if (positional.length !== 1) throw bad(`${sub} 需要且只需要一个任务号：hare task ${sub} <任务号>`);
  return positional[0];
}

/** -m / --text，或任务号之后的位置参数拼成的正文。 */
function inlineText(opts, rest) {
  const v = opts.m ?? opts.text ?? (rest.length ? rest.join(' ') : undefined);
  return typeof v === 'string' ? v : undefined;
}

/** 命令行的 --machine / --agent / --cwd / --gpu → requirements（没给任何一项时为 undefined）。 */
function requirementsFrom(opts) {
  const r = {};
  if (typeof opts.machine === 'string') r.machine = opts.machine;
  if (typeof opts.agent === 'string') r.agent = opts.agent;
  if (typeof opts.cwd === 'string') r.cwd = opts.cwd;
  if (opts.gpu !== undefined) {
    const mb = Number(opts.gpu);
    if (!Number.isFinite(mb) || mb < 0) throw bad(`--gpu 必须是非负数（MB）: ${opts.gpu}`);
    r.gpu = { minFreeMB: mb };
  }
  return Object.keys(r).length ? r : undefined;
}

const refText = (r) => (r && typeof r === 'object' ? `${r.machineId}/${r.sessionId}` : r);

function taskLine(t) {
  const who = t.assignee ? ` → ${refText(t.assignee)}` : (t.auto ? ' → 等自动指派' : '');
  return `${t.id.padEnd(6)} ${t.status.padEnd(11)} ${t.priority}  ${t.title}${who}`;
}

function renderTask(t) {
  const lines = [
    `${t.id}  ${t.title}`,
    `状态 ${t.status}  优先级 ${t.priority}  版本 ${t.version}  主人 ${t.owner}`,
    `认领 ${t.assignee ? refText(t.assignee) : '—'}  review ${t.reviewer === null ? '不需要' : t.reviewer === 'human' ? '人' : refText(t.reviewer)}`
      + `${t.auto ? '  自动指派' : ''}`,
  ];
  if (t.body) lines.push('', t.body);
  if (t.parentId) lines.push(`父任务：${t.parentId}`);
  if (t.blockedBy?.length) lines.push(`依赖：${t.blockedBy.join(', ')}`);
  if (t.progress?.total) lines.push(`子任务：${t.progress.done}/${t.progress.total}`);
  if (t.result) lines.push('', `结论：${t.result}`);
  if (t.events?.length) {
    lines.push('', '事件：');
    for (const e of t.events) lines.push(`  ${new Date(e.at).toISOString()} ${e.actor} ${e.kind}${e.text ? `：${e.text}` : ''}`);
  }
  return lines.join('\n');
}

const renderChanged = (r) => `${r.task.id} → ${r.task.status}（版本 ${r.task.version}）`;

function renderCandidates(list, label) {
  if (!list?.length) return `（没有候选${label}）`;
  return list.map((c, i) => {
    const who = c.sessionId ? `${c.machineId}/${c.sessionId}` : c.machineId;
    const why = c.reasons?.length ? `  ${c.reasons.join('、')}` : '';
    const no = c.blockers?.length ? `  [不可用：${c.blockers.join('、')}]` : '';
    return `${String(i + 1).padStart(2)}. ${who.padEnd(32)} ${String(Math.round(c.score)).padStart(3)} 分${why}${no}`;
  }).join('\n');
}

function renderMachine(m) {
  const head = `${m.machineId}${m.messaging === false ? '（daemon 太旧，不支持消息）' : ''}`;
  const l = m.load;
  if (!l || l.at == null) {
    const counts = l ? `  会话 ${l.agentSessions}（跑 ${l.running} / 闲 ${l.idle} / 等 ${l.waiting}）` : '';
    return `${head}  负载 —（没有上报）${counts}`;
  }
  const parts = [
    `CPU ${pct(l.cpu?.util)}${l.cpu ? `/${l.cpu.cores}核 load ${l.cpu.load1}` : ''}`,
    `内存可用 ${gb(l.mem?.availMB)}/${gb(l.mem?.totalMB)}GB`,
    `磁盘 ${(l.disk || []).map(d => `${d.path} ${d.freeGB}GB`).join(' ') || '—'}`,
    `会话 ${l.agentSessions}（跑 ${l.running} / 闲 ${l.idle} / 等 ${l.waiting}）`,
  ];
  const agents = m.agents && Object.keys(m.agents).length
    ? Object.entries(m.agents).map(([k, v]) => `${k} ${v}`).join(' · ') : 'agent —';
  const lines = [`${head}  ${parts.join('  ')}  ${agents}`];
  if (l.gpuError) lines.push(`  GPU 出错：${l.gpuError}`);
  for (const g of l.gpus || []) {
    const free = g.memTotalMB != null && g.memUsedMB != null ? g.memTotalMB - g.memUsedMB : null;
    lines.push(`  GPU ${g.index} ${g.name}（${g.busId}）空闲显存 ${gb(free)}/${gb(g.memTotalMB)}GB  利用率 ${pct(g.util)}`);
  }
  return lines.join('\n');
}

const update = (params, render = renderChanged) => ({ method: 'task_update', params, render });

/** 子命令 → { method, params, render, timeoutMs? } */
const TASK_COMMANDS = {
  ls: async ({ opts }) => ({
    method: 'task_list',
    params: { status: opts.status, mine: opts.mine === true ? true : undefined, query: opts.query, includeDone: opts.all === true ? true : undefined },
    render: r => (r.tasks.length ? r.tasks.map(taskLine).join('\n') : '（没有任务）') + (r.truncated ? '\n…（还有更多，用 --query 缩小范围）' : ''),
  }),
  show: async ({ positional }) => ({ method: 'task_get', params: { id: oneId(positional, 'show') }, render: r => renderTask(r.task) }),
  new: async ({ opts, positional }) => ({
    method: 'task_create',
    params: {
      title: opts.t ?? opts.title ?? (positional.length ? positional.join(' ') : undefined),
      body: opts.m ?? opts.text,
      assignTo: opts.assign, reviewer: opts.review, priority: opts.priority, requirements: requirementsFrom(opts),
      parentId: opts.parent, blockedBy: opts['blocked-by'],
    },
    render: r => `已建 ${taskLine(r.task)}`,
  }),
  links: async ({ opts, positional }) => {
    if (opts.parent === undefined && opts['blocked-by'] === undefined) throw bad('请指定 --parent 或 --blocked-by');
    return update({ id: oneId(positional, 'links'), parentId: opts.parent === 'none' ? null : opts.parent,
      blockedBy: opts['blocked-by'] === 'none' ? [] : opts['blocked-by'] });
  },
  spawn: async ({ opts, positional }) => ({
    method: 'spawn', params: { taskId: oneId(positional, 'spawn'), name: requiredWorkerName(opts.name) },
    render: r => `${r.task.id} → ${refText(r.worker)}`,
  }),
  fanout: async ({ opts }, io) => {
    const raw = opts.children ?? await bodyText({}, [], io);
    let children;
    try { children = JSON.parse(raw); }
    catch (e) { throw bad(`子任务 JSON 无效：${e.message}`); }
    return {
      method: 'task_fanout', params: { parentId: opts.parent, title: opts.title ?? opts.t, children },
      render: r => [taskLine(r.parent), ...r.tasks.map(t => '  ' + taskLine(t))].join('\n'),
    };
  },
  claim: async ({ opts, positional }) => ({
    method: 'task_claim',
    params: opts.next === true
      ? { next: true, query: opts.query, allowMultiple: opts['allow-multiple'] === true ? true : undefined }
      : { id: oneId(positional, 'claim'), allowMultiple: opts['allow-multiple'] === true ? true : undefined },
    render: r => (r.task ? `已认领 ${taskLine(r.task)}` : '（没有可认领的任务）'),
  }),
  note: async ({ opts, positional: [id, ...rest] }) => {
    const note = inlineText(opts, rest);
    if (!id || !note) throw bad('用法：hare task note <任务号> -m "<进展>"');
    return update({ id, note }, r => `已记到 ${r.task.id}`);
  },
  done: async ({ opts, positional: [id, ...rest] }) => update({ id, status: 'done', result: inlineText(opts, rest) }),
  review: async ({ opts, positional: [id, ...rest] }) => update({ id, status: 'in_review', reviewer: opts.to, note: inlineText(opts, rest) }),
  handoff: async ({ opts, positional: [id, ...rest] }) => {
    if (!opts.to) throw bad('handoff 要给 --to <机器/会话>');
    return update({ id, handoffTo: opts.to, note: inlineText(opts, rest) });
  },
  release: async ({ opts, positional: [id, ...rest] }) => update({ id, status: 'todo', note: inlineText(opts, rest) }),
  cancel: async ({ opts, positional: [id, ...rest] }) => update({ id, status: 'canceled', note: inlineText(opts, rest) }),
  approve: async ({ opts, positional: [id, ...rest] }) => ({
    method: 'task_review', params: { id, verdict: 'approve', note: inlineText(opts, rest) }, render: renderChanged,
  }),
  reject: async ({ opts, positional: [id, ...rest] }) => {
    const note = inlineText(opts, rest);
    if (!note) throw bad('reject 要写意见：hare task reject <任务号> -m "<意见>"');
    return { method: 'task_review', params: { id, verdict: 'changes', note }, render: renderChanged };
  },
  suggest: async ({ opts, positional }) => ({
    method: 'task_suggest',
    params: positional.length ? { id: oneId(positional, 'suggest') } : { requirements: requirementsFrom(opts) || {} },
    render: r => `候选会话：\n${renderCandidates(r.sessions, '会话')}\n候选机器：\n${renderCandidates(r.machines, '机器')}`,
  }),
  worker: async ({ positional }) => {
    if (positional.length !== 1 || !['on', 'off'].includes(positional[0])) throw bad('用法：hare task worker on|off');
    return {
      method: 'task_worker', params: { on: positional[0] === 'on' },
      render: r => `${r.machineId}/${r.sessionId} ${r.on ? '已标为「接活」' : '不再接活'}`,
    };
  },
  wait: async ({ opts, positional }) => {
    if (!positional.length) throw bad('wait 至少要一个任务号');
    if (opts.until !== undefined && !Object.hasOwn(UNTIL_ALIAS, opts.until)) throw bad('--until 只能是 changed / any（done）/ all');
    const timeout = P.clampInt(opts.timeout, P.LIMITS.waitCli, 'timeout');
    return {
      method: 'wait', params: { tasks: positional, until: UNTIL_ALIAS[opts.until] || 'task_changed', timeout },
      timeoutMs: (timeout + 30) * 1000, render: renderWait,
    };
  },
};

const MACHINES_COMMANDS = {
  machines: async ({ opts }) => {
    if (opts.suggest !== undefined) {
      const purpose = SUGGEST_PURPOSE[opts.suggest];
      if (!purpose) throw bad('--suggest 只能是 new / task / migrate');
      return {
        method: 'suggest_target', params: { purpose, requirements: requirementsFrom(opts) },
        render: r => [renderCandidates(r.machines, '机器'), ...(r.rebalanceSuggestions ?? []).map(s =>
          `迁移建议：${s.machineId}/${s.sessionId} → ${s.to}`)].join('\n'),
      };
    }
    return {
      method: 'list_sessions', params: { limit: 1 },
      render: r => (r.machines.length ? r.machines.map(renderMachine).join('\n') : '（没有在线机器）'),
    };
  },
};

/** @param {string[]} argv `task` 之后的参数 */
function runTask(argv, io = {}) {
  return execute({ commands: TASK_COMMANDS, usage: TASK_USAGE, argv, io, valueFlags: TASK_VALUE_FLAGS });
}

/** @param {string[]} argv `machines` 之后的参数 */
function runMachines(argv, io = {}) {
  return execute({ commands: MACHINES_COMMANDS, usage: MACHINES_USAGE, argv, io, valueFlags: TASK_VALUE_FLAGS, defaultSub: 'machines' });
}

module.exports = { runTask, runMachines, TASK_USAGE, MACHINES_USAGE, renderMachine, renderTask };

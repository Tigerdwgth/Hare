// lib/messaging/protocol.js
// 会话间消息（docs/session-messaging.md）在开发机这一侧的共用定义：
// 本机 socket 的方法名、限长、ref 的解析与格式化、错误类型、终端会话名 ↔ dashboard sessionId 的换算。
//
// 命令行入口、MCP 入口、daemon 三处都 require 这里，限值和错误码只有一份。
// relay（packages/server）不依赖 lib/，它那边的判定以 relay 为准 —— 入口里不做任何权限判定。

/** daemon 在 register 里声明、relay 在 relay_hello 里回应的能力名。 */
const CAPABILITY = 'messaging/1';
/** 任务看板（docs/agent-tasks.md 3.4 节）：relay_hello 里没有它时，本机 socket 的任务请求立即回 unsupported。 */
const TASKS_CAPABILITY = 'tasks/1';
/**
 * 回信与任务进展推送（docs/session-messaging.md 3.6 节）：daemon 在 register 里声明，relay 据此把回信、
 * 任务进展粘回发送会话（不声明的机器维持老行为：回信只进收件箱）。
 */
const PUSH_CAPABILITY = 'msg-push/1';
/** agent 对话迁移（docs/agent-tasks.md 第 5 节）：relay_hello 里没有它时，本机 socket 的 migrate 请求立即回 unsupported。 */
const MIGRATE_CAPABILITY = 'migrate/2';
/** 会话问自己在哪个项目里（docs/project-page.md）：relay_hello 里没有它时立即回 unsupported。 */
const PROJECT_CAPABILITY = 'project/1';
/** migrate 请求的动作。plan / wait 是长请求（relay 等规划完 / 状态变化才回，每次最多 50 秒）。 */
const MIGRATE_ACTIONS = ['plan', 'confirm', 'cancel', 'retry', 'get', 'list', 'wait'];

/** 正文上限（字符）。Claude hook 注入单段上限 10000 字，留余量。 */
const MAX_TEXT = 8000;
/** 一次 send 最多几个目标（小广播）。 */
const MAX_TARGETS = 10;

const LIMITS = {
  list: { def: 50, max: 200 },
  lines: { def: 80, max: 400 },
  inbox: { def: 20, max: 200 },
  // wait 的秒数：MCP 入口压在 Codex 默认 60s 工具超时之下；命令行可以等得久
  waitMcp: { def: 45, max: 50 },
  waitCli: { def: 300, max: 3600 },
  // ask 挂着等人回答的秒数：默认不等（问完就返回，人答了之后回答粘回会话）。等人往往要好几分钟，
  // 而 agent 的 Bash 工具默认 2 分钟就超时 —— 要等就显式给 --timeout
  askMcp: { def: 0, max: 50 },
  askCli: { def: 0, max: 3600 },
};
/** ask：问题与选项的限长（与 relay 的 agent-questions.js 同一份数）。 */
const ASK = { maxQuestion: 2000, maxOptions: 6, maxOption: 100 };

/** 任务看板的方法（要 relay 支持 tasks/1）。 */
const TASK_METHODS = [
  'task_list', 'task_get', 'task_create', 'task_claim', 'task_update', 'task_review', 'task_suggest', 'task_worker',
  'suggest_target', 'task_fanout', 'spawn',
];
/** 本机 socket 上的方法。入口只认这几个，daemon 也只转这几个。 */
const METHODS = ['annotation', 'show', 'docs', 'project', 'whoami', 'list_sessions', 'send', 'read_output', 'wait', 'inbox', 'reply', 'ask', ...TASK_METHODS, 'migrate'];

const PHASES = ['running', 'idle', 'waiting', 'unknown'];
const AGENTS = ['claude', 'codex', 'opencode', 'agy', 'shell', 'unknown'];
// 自动回复靠 Stop hook 的 last_assistant_message（设计 3.4 节）。OpenCode 的状态插件只报 session.status，
// 没有本轮回答，也不带 prompt（认不出这一轮在处理哪条消息），第一期只能显式回复（2026-11-20 真机实测）。
// agy 的 Stop hook 也不带本轮回答。
const NO_AUTO_REPLY_AGENTS = new Set(['opencode', 'agy']);

/** 目标 agent 能不能把本轮最后一段回答自动回给发送方。认不出是哪家时按能（Claude / Codex 都能）。 */
function supportsAutoReply(agent) {
  return !NO_AUTO_REPLY_AGENTS.has(agent);
}
const PANES = ['agent', 'active', 'all'];
const TASK_UNTIL = ['task_changed', 'task_done', 'tasks_done'];
const UNTIL = ['reply', 'idle', 'running', 'any', ...TASK_UNTIL];

// 任务看板的取值（与 relay 的 task-store / placement 同一份定义；判定仍以 relay 为准，这里只用于入口的帮助与 schema）
const TASK_STATUSES = ['todo', 'in_progress', 'in_review', 'done', 'canceled'];
const PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
const VERDICTS = ['approve', 'changes'];
const PURPOSES = ['new_session', 'task', 'migrate'];
const TASK_AGENTS = ['claude', 'codex', 'opencode'];
const MAX_TITLE = 200;

/** 带错误码的异常：两个入口都把它原样转成 `{ error: { code, message, hint } }`。 */
class MessagingError extends Error {
  /** @param extra relay 附在 error 上的字段（任务的 conflict 带 status / assignee / version，busy 带 tasks），原样带回入口 */
  constructor(code, message, hint, extra) {
    super(message || code);
    this.code = code;
    if (hint) this.hint = hint;
    if (extra && Object.keys(extra).length) this.extra = extra;
  }

  /** relay / daemon 回的 `{ code, message, hint?, ...extra }` → MessagingError */
  static fromWire(e) {
    const { code, message, hint, ...extra } = e || {};
    return new MessagingError(code || 'internal', message, hint, extra);
  }

  toJSON() {
    return { ...(this.extra || {}), code: this.code, message: this.message, ...(this.hint ? { hint: this.hint } : {}) };
  }
}

/**
 * 用户给的会话名 → Hare 会话名： . : 和空白换成 -，去掉首尾的 -。
 * 开发机改名（lib/pty-manager.js）与 relay 改名前的检查（packages/server/relay.js）共用这一份，两边算出来的名字才对得上。
 */
function sanitizeTmuxName(name) {
  return String(name || '').trim().replace(/[.:\s]+/g, '-').replace(/^-+|-+$/g, '');
}

/** Empty means the supplied name cannot identify a worker in a machine/session address. */
function workerSessionName(value) {
  if (typeof value !== 'string') return '';
  const name = sanitizeTmuxName(value);
  return /\p{Cc}/u.test(name) || /^\p{P}*$/u.test(name) ? '' : name;
}

function parseRequestEnvelope(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object' ||
      !(Number.isSafeInteger(value.id) || typeof value.id === 'string')) {
    throw new MessagingError('bad_request', '请求必须带有 id');
  }
  return value;
}

/**
 * Hare 会话名 → dashboard 的 sessionId。dashboard 自建的会话是 `cc-<id>`，去掉前缀；
 * 手动建的会话（main、Hare）就以名字本身为 id。会话列表也使用这条规则。
 */
function tmuxNameToSessionId(name) {
  const n = String(name || '').trim();
  return n.startsWith('cc-') ? n.slice(3) : n;
}

/**
 * 人和命令行用的地址 `machineId/sessionId`：按**第一个** `/` 切（machineId 由台账决定、不含 `/`，
 * sessionId 可以含）。线上协议一律用结构化的 { machineId, sessionId }，不拼串。
 */
function parseRef(ref) {
  if (typeof ref !== 'string') throw new MessagingError('bad_request', `地址必须是字符串: ${ref}`);
  const s = ref.trim();
  const i = s.indexOf('/');
  if (i <= 0 || i === s.length - 1) {
    throw new MessagingError('bad_request', `地址格式应为 机器/会话: ${ref}`, '用 `hare msg ls` 查看可用的地址');
  }
  return { machineId: s.slice(0, i), sessionId: s.slice(i + 1) };
}

function formatRef({ machineId, sessionId }) {
  return `${machineId}/${sessionId}`;
}

// Group membership belongs to the caller on the relay. Never resolve it on the daemon.
function parseSendTarget(target) {
  if (target === '@pinned' || (typeof target === 'string' && /^@folder:[^/]+\/[^/]+$/.test(target))) return target;
  if (typeof target === 'string' && target.startsWith('@folder:')) throw new MessagingError('bad_request', '文件夹地址应为 @folder:机器/文件夹');
  return parseRef(target);
}

/**
 * 指派 / 交接对象：`auto`（交给自动指派）或 `机器/会话`。
 * @returns {'auto' | {machineId, sessionId}}
 */
function parseAssignTarget(value) {
  return value === 'auto' ? 'auto' : parseRef(value);
}

/**
 * reviewer：`human`（人审）、`none`/null（不需要 review）、`机器/会话`；undefined 表示不改。
 * @returns {undefined | null | 'human' | {machineId, sessionId}}
 */
function parseReviewer(value) {
  if (value === undefined) return undefined;
  if (value === null || value === 'none') return null;
  if (value === 'human') return 'human';
  return parseRef(value);
}

/** 数值参数按 { def, max } 收口：没给用默认，超过上限截到上限，非法值报错。 */
function clampInt(value, { def, max }, name) {
  if (value === undefined || value === null || value === '') return def;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new MessagingError('bad_request', `${name} 必须是非负数: ${value}`);
  return Math.min(Math.floor(n), max);
}

/** 正文校验：非空字符串、不超长。 */
function checkText(text) {
  if (typeof text !== 'string' || !text.trim()) throw new MessagingError('bad_request', '消息正文不能为空');
  if (text.length > MAX_TEXT) throw new MessagingError('bad_request', `消息正文超过 ${MAX_TEXT} 字（当前 ${text.length}）`);
  return text;
}

/** 投递标记里的消息 id。hooks/status.js 从 UserPromptSubmit 的 prompt 里认它，daemon 据此关联自动回复。 */
const DELIVERY_TAG_RE = /<hare-message id="(m_[A-Za-z0-9_-]+)"/g;

function extractMessageIds(text) {
  const ids = [];
  for (const m of String(text || '').matchAll(DELIVERY_TAG_RE)) ids.push(m[1]);
  return ids;
}

/** XML 属性值里不能出现的字符转义（ref 里可能带引号之类，正文不转义：它是给 agent 读的原文）。 */
function attr(value) {
  return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

/**
 * 粘贴前清掉控制字符（保留换行和制表符）。正文来自另一个 agent，不可信：里面一个 `\x1b[201~`
 * 就能提前结束括号粘贴，后面的内容变成按键（与前端 terminal-io.formatTextBlock 去掉结束标记同一个理由）。
 * 去掉 ESC 本身就让任何控制序列都失效；\r\n 统一成 \n。
 */
function sanitizeForPaste(text) {
  // eslint-disable-next-line no-control-regex -- 要去掉的就是控制字符
  return String(text).replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
}

/** 投递标记的「来自」：agent 会话写 机器/会话，人在看板上派的活（from 为 null）写用户名。 */
function deliverySender(m) {
  return m.from ? formatRef(m.from) : (m.fromUser || 'unknown');
}

const isReply = (m) => !m.taskId && !m.questionId && !!m.replyTo;
const isAnswer = (m) => !m.taskId && !!m.questionId;

/**
 * 一条消息的 <hare-message> 外壳。任务消息多 task / kind 两个属性（任务进展的来源写 task-board），回信多 reply-to
 * 并在正文前引一段原消息开头；id 始终是第一个属性（DELIVERY_TAG_RE 靠它）。
 */
function deliveryBlock(m) {
  let attrs;
  let body = sanitizeForPaste(m.text);
  if (m.taskId) {
    const from = m.taskKind === 'status' ? 'task-board' : deliverySender(m);
    attrs = `id="${attr(m.id)}" task="${attr(m.taskId)}" kind="${attr(m.taskKind || '')}" from="${attr(from)}"`;
  } else if (m.questionId) {
    attrs = `id="${attr(m.id)}" from="${attr(deliverySender(m))}" question="${attr(m.questionId)}"`;
  } else if (isReply(m)) {
    attrs = `id="${attr(m.id)}" from="${attr(deliverySender(m))}" thread="${attr(m.threadId)}" reply-to="${attr(m.replyTo)}"${m.auto ? ' auto="true"' : ''}`;
    if (m.replyToText) body = `（回复你发的 ${m.replyTo}：「${sanitizeForPaste(m.replyToText).replace(/\s+/g, ' ').trim()}」）\n${body}`;
  } else {
    attrs = `id="${attr(m.id)}" from="${attr(deliverySender(m))}" thread="${attr(m.threadId)}"`;
  }
  return `<hare-message ${attrs}>\n${body}\n</hare-message>`;
}

/**
 * 任务消息（docs/agent-tasks.md 2.5 节）按 taskKind 的说明：这是什么、做完怎么报。
 * 对它的回复（显式或本轮最后一段回答）不会回给发送方，而是记成任务的汇报（report）事件。
 */
function taskHint(m, autoReply) {
  const id = m.taskId;
  if (m.taskKind === 'status') {
    return `这是你建的任务 ${id} 的进展，由 Hare 任务看板自动发来，不用回复；`
      + `详情运行 \`hare task show ${id}\`（或调用 hare_task_get）。`;
  }
  const finish = `做完后调用 hare_task_update（status=done 或 in_review，附 result）或运行 \`hare task done ${id} -m "<结论>"\``
    + `（要人或别的会话审就 \`hare task review ${id}\`）；做不了就 \`hare task release ${id} -m "<原因>"\`。`;
  const report = autoReply
    ? '本轮最后一段回答会记进任务的汇报事件。'
    : `这个会话的回答不会自动记进任务，进展请用 \`hare task note ${id} -m "<进展>"\` 记下。`;
  const lead = {
    assign: `这是 Hare 任务看板派给你的任务 ${id}，已记为「进行中」。${finish}`,
    handoff: `这是交接给你的任务 ${id}（上面附了交接备注与最近的事件），已记为「进行中」。${finish}`,
    review: `这是请你 review 的任务 ${id}。通过运行 \`hare task approve ${id} [-m "<说明>"]\`，要改运行`
      + ` \`hare task reject ${id} -m "<意见>"\`（或调用 hare_task_review，verdict=approve / changes）。`,
    changes: `任务 ${id} 的 review 被打回（意见见上），仍记为「进行中」。改完后运行 \`hare task review ${id}\``
      + '（或 hare_task_update status=in_review）再次提交。',
  }[m.taskKind] || `这是 Hare 任务看板关于任务 ${id} 的消息，用 \`hare task show ${id}\` 查看任务。`;
  return `${lead}这是跨机器、跨 agent 的工作项看板，你自己拆步骤请继续用你自己的任务清单。${report}`;
}

/**
 * 粘贴进目标窗格的正文。多条积压时合并成一次投递，逐条列出。
 * 措辞写成陈述句、注明来源（Claude 文档建议注入内容不要写成系统命令，否则可能触发提示注入防御）。
 * @param {{id, from:{machineId,sessionId}|null, fromUser?, threadId, text, expectReply, taskId?, taskKind?}[]} messages
 *   任务消息（带 taskId）换成按 taskKind 的说明文字，回复说明只给普通消息
 * @param {{ autoReply?: boolean }} opts autoReply：目标 agent 能不能自动回复（见 supportsAutoReply）。
 *   不能时不许承诺「会自动回给对方」—— 否则对方 agent 以为不用回，发送方的 wait 只能干等到超时。
 */
function formatDelivery(messages, { autoReply = true } = {}) {
  const blocks = messages.map(deliveryBlock);
  const hints = messages.filter(m => m.taskId).map(m => taskHint(m, autoReply));
  const replies = messages.filter(isReply);
  if (replies.length) {
    // 回信：发送方不用再挂着 wait 等，对方的回答到了就粘进来（msg-push/1）
    const ids = replies.map(m => m.id);
    hints.push(`${replies.length === 1 ? '这是你之前发出的消息收到的回复' : `这是你之前发出的消息收到的 ${replies.length} 条回复`}`
      + '（auto="true" 表示是对方那一轮最后一段回答自动回过来的），不用再回复；还要追问就运行'
      + ` \`hare msg reply ${ids.length === 1 ? ids[0] : '<id>'} -m "<内容>"\`（或调用 hare_reply）。`);
  }
  const answers = messages.filter(isAnswer);
  if (answers.length) {
    // 对 hare_ask / msg ask 的回答：人在 Dashboard / 手机上点的选项或写的话（msg-push/1）
    hints.push(`${answers.length === 1 ? `这是用户 ${deliverySender(answers[0])} 在 Hare 页面上对你提的问题 ${answers[0].questionId} 的回答`
      : `这是用户在 Hare 页面上对你提的 ${answers.length} 个问题的回答`}，不用回复，按回答继续。`);
  }
  const plain = messages.filter(m => !(m.fromUser && !m.from) && !m.taskId && !isReply(m) && !isAnswer(m));
  if (!plain.length) return `${blocks.join('\n')}\n${hints.join('\n')}`;
  const ids = plain.map(m => m.id);
  const replyHint = ids.length === 1
    ? `要回复时运行 \`hare msg reply ${ids[0]} -m "<内容>"\`（或调用 hare_reply）`
    : `要回复某一条时运行 \`hare msg reply <id> -m "<内容>"\`（或调用 hare_reply），id 见上面各条`;
  let auto = '。';
  if (plain.some(m => m.expectReply !== false)) {
    auto = autoReply
      ? '；不显式回复的话，本轮最后一段回答会自动回给对方。'
      : '；这个会话的回答不会自动回给对方，对方在等回复，请显式回复。';
  }
  const lead = ids.length === 1 ? '这是另一个 Hare 会话里的 agent 发来的消息。' : `这是另外的 Hare 会话里的 agent 发来的 ${ids.length} 条消息。`;
  return `${blocks.join('\n')}\n${[...hints, `${lead}${replyHint}${auto}`].join('\n')}`;
}

module.exports = {
  CAPABILITY, TASKS_CAPABILITY, PUSH_CAPABILITY, MIGRATE_CAPABILITY, PROJECT_CAPABILITY, MIGRATE_ACTIONS, MAX_TEXT, MAX_TITLE, MAX_TARGETS, LIMITS, ASK, METHODS, TASK_METHODS, PHASES, AGENTS, PANES,
  UNTIL, TASK_UNTIL, TASK_STATUSES, PRIORITIES, VERDICTS, PURPOSES, TASK_AGENTS,
  MessagingError, parseRequestEnvelope, tmuxNameToSessionId, sanitizeTmuxName, workerSessionName, parseRef, parseSendTarget, formatRef, parseAssignTarget, parseReviewer, clampInt, checkText,
  extractMessageIds, formatDelivery, sanitizeForPaste, supportsAutoReply,
};

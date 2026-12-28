// lib/messaging/mcp-server.js
// stdio MCP 服务：会话消息、任务看板与调度、迁移和文档批注。
// 用官方 @modelcontextprotocol/sdk（McpServer + StdioServerTransport）。
// 与命令行入口一样只做「参数 → 本机 socket → JSON」，判定全在 daemon 和 relay。
//
// Re-resolve the local zmx identity on every call so renames take effect.
// wait 每次最多等 50 秒（压在 Codex 默认 60 秒工具超时之下），返回 timeout 时让 agent 再调一次。
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const { request } = require('./client');
const P = require('./protocol');

const REF = z.string().describe('会话地址，格式「机器/会话」，例如 workbox/api-server（hare_list_sessions 返回的 ref）');
// 工具描述里写清边界，避免 agent 把它和自己的任务清单混用（设计 3.1 节）
const BOARD = '这是 Hare 的任务看板：跨机器、跨 agent 的工作项（人和多台机器上的 agent 共用，人在手机上也能看）。'
  + '你自己拆步骤请继续用你自己的任务清单，不要写到这里。';
const TASK_ID = z.string().describe('任务号，例如 T-42');
const REQUIREMENTS = z.object({
  machine: z.string().optional().describe('只在这台机器上'),
  agent: z.enum(P.TASK_AGENTS).optional(),
  cwd: z.string().optional().describe('工作目录（相同 / 互为上下级 / 最后一级同名的会话才合适）'),
  gpu: z.object({ minFreeMB: z.number().min(0) }).optional().describe('要一张空闲显存 ≥ minFreeMB 的卡'),
}).optional();
const REVIEWER = z.string().optional().describe('「机器/会话」、human（人审）或 none（不需要 review）');
const TASK_INPUT = {
  title: z.string().min(1).max(P.MAX_TITLE),
  body: z.string().max(P.MAX_TEXT).optional(),
  assignTo: z.string().optional().describe('机器/会话，或 auto 自动派发'),
  reviewer: REVIEWER,
  priority: z.enum(P.PRIORITIES).optional(),
  requirements: REQUIREMENTS,
  blockedBy: z.array(z.string()).optional().describe('前置任务号，fan-out 中也可引用同批子任务的 key'),
};

// Claude Code、Codex、OpenCode 都会在会话开始时把这段话交给模型。Codex 的文档建议前 512 个字符就能单独看懂，所以全部写在 512 以内。
const INSTRUCTIONS = 'Hare 把多台机器上的会话放在同一个面板里，按项目分组。开始做项目里的事之前，先调用 hare_project：'
  + '它返回你所在的项目、项目文档、没做完的事和谁在做什么；project 为 null 或者调用报错，就照常做，不用重试。'
  + '项目文档在你这台机器上（here 为 true）、里面又有「现状」一节时，做完一步就更新这一节：改之前重新读一遍，只改写你自己那件事的几行（做到哪了、接下来做什么、卡在哪），别的会话写的原样留着，也不要动别的部分。'
  + 'hare_task_* 只记交给别的会话或人做的事，不记你自己的步骤。需要人拿主意时用 hare_ask。';

const TOOLS = [
  {
    name: 'hare_project',
    method: 'project',
    description: '动手做事之前先调用一次，要做成什么样、已经定下什么，多半写在里面。返回你所在的项目：项目文档（在哪台机器的哪个路径，Markdown 和飞书文档带正文，最多 8000 字；飞书的 @人 和图片不在正文里）、没做完的任务和待办、项目里有哪些会话在做什么、项目目录。'
      + 'project 为 null 表示这个会话不在任何项目里。document 为 null 表示用户还没选项目文档。here 为 true 的文件在你这台机器上，直接用自己的工具读和改；'
      + '否则它在 machine 那台机器上，只看，不要改，也不要在本机另建一份。problem 是读不到正文的原因。'
      + 'sharedAccount 为 true 时，待办和别的机器上的内容没有给出，不代表没有。',
    inputSchema: {},
    readOnly: true,
  },
  {
    name: 'hare_show',
    method: 'show',
    description: '在自己的会话旁展示内容。用户说「打开 / 给我看 / 弹出看板、报告、文档」，或你刚生成用户要看的看板、报告时，直接调用。'
      + '可展示本机 HTML、Markdown、含 index.html 的目录、飞书 / Lark 文档和网页。同一份内容更新后面板会自动刷新，无需重复调用。'
      + 'displayed 为 true 表示已在浏览器显示，为 false 表示已记下，打开会话时显示。',
    inputSchema: {
      target: z.string().min(1).describe('本机绝对路径、相对当前工作目录的路径，或 http(s) 链接'),
      title: z.string().min(1).optional().describe('面板标题'),
    },
  },
  {
    name: 'hare_docs',
    method: 'docs',
    description: '维护挂在自己会话上的文档清单。用户说「把这份文档挂到会话上 / 记到会话文档里」，或你写出这个会话长期要对照的设计、计划、看板时，'
      + '用 action=attach 挂上：只记进清单，不弹出展示（要立刻给人看用 hare_show）。action=list 列出已挂的文档（上下文被压缩后可以用它找回），'
      + 'action=detach 取下（target 用 list 返回的值或原路径）。支持的目标与 hare_show 相同。',
    inputSchema: {
      action: z.enum(['list', 'attach', 'detach']),
      target: z.string().min(1).optional().describe('attach / detach 时：本机绝对路径、相对当前工作目录的路径，或 http(s) 链接'),
      title: z.string().min(1).optional().describe('attach 时：清单里显示的标题'),
    },
  },
  {
    name: 'hare_whoami',
    method: 'whoami',
    description: '返回调用方自己的会话地址（ref）、代理身份（会话主人）和所在窗格；页面上显示的是 agent 里的名字时带 title。用于排障，以及告诉别的 agent 怎么找到你。',
    inputSchema: {},
    readOnly: true,
  },
  {
    name: 'hare_list_sessions',
    method: 'list_sessions',
    description: '列出你能触达的 Hare 会话（只含你的主人自己的、以及共享给主人的会话），带 agent 类型、状态 phase（running 在干活 / idle 空闲 / waiting 等权限确认 / unknown）、工作目录；会话在页面上显示的是 agent 里的名字时带 title（只给人看，地址仍是 ref）。',
    inputSchema: {
      machine: z.string().optional().describe('只看某台机器'),
      agent: z.enum(P.AGENTS).optional(),
      phase: z.enum(['running', 'idle', 'waiting', 'unknown']).optional(),
      query: z.string().optional().describe('会话名 / 标题 / 目录子串'),
      limit: z.number().int().min(1).max(P.LIMITS.list.max).optional(),
    },
    readOnly: true,
  },
  {
    name: 'hare_send',
    method: 'send',
    description: `给 1–${P.MAX_TARGETS} 个会话发消息（多个即小广播）。消息先进 relay 收件箱，目标 agent 空闲时才被粘贴进它的终端；`
      + '对方忙、等权限确认或有人在打字时排队。普通 shell 会话永远不会被粘贴（返回 undeliverable）。'
      + '返回每条消息的 id 与状态；用 hare_wait 等回复。',
    inputSchema: {
      to: z.array(z.string()).min(1).max(P.MAX_TARGETS).describe('机器/会话、@pinned 或 @folder:机器/文件夹ID'),
      text: z.string().min(1).max(P.MAX_TEXT).describe(`正文，≤ ${P.MAX_TEXT} 字`),
      expectReply: z.boolean().optional().describe('默认 true；false 时对方本轮回答不会自动回给你'),
      wait: z.number().int().min(0).max(P.LIMITS.waitMcp.max).optional().describe('秒，>0 时发完直接等回复'),
    },
  },
  {
    name: 'hare_read_output',
    method: 'read_output',
    description: '读对方会话窗格最近的输出（纯文本）。在目标机上按「有识别前缀的凭据」脱敏后才返回 —— 脱敏是尽力而为，没有前缀的随机串识别不了。',
    inputSchema: {
      target: REF,
      lines: z.number().int().min(1).max(P.LIMITS.lines.max).optional().describe(`默认 ${P.LIMITS.lines.def}`),
      pane: z.enum(['agent', 'active', 'all']).optional().describe('默认 agent：agent 所在窗格；active：当前活动窗格；all：全部窗格依次拼上'),
    },
    readOnly: true,
  },
  {
    name: 'hare_wait',
    method: 'wait',
    description: `等你发出的消息的回复 / 失败，或等某会话状态变化，或等任务看板上的任务有变化 / 结束。每次最多等 ${P.LIMITS.waitMcp.max} 秒，返回 status=timeout 时可以再调一次。`
      + 'status ∈ replied | state_changed | task_changed | task_done | timeout | failed。',
    inputSchema: {
      messages: z.array(z.string()).optional().describe('hare_send 返回的消息 id'),
      session: REF.optional().describe('等这个会话的状态变化'),
      tasks: z.array(TASK_ID).optional().describe('task_done 等任一结束，tasks_done 等全部结束。返回各任务结果'),
      until: z.enum(P.UNTIL).optional().describe('默认：给了 messages 是 reply，只给 session 是 idle，只给 tasks 是 task_changed'),
      timeout: z.number().int().min(0).max(P.LIMITS.waitMcp.max).optional().describe(`秒，默认 ${P.LIMITS.waitMcp.def}`),
    },
    readOnly: true,
    timeout: (args) => P.clampInt(args.timeout, P.LIMITS.waitMcp, 'timeout'),
  },
  {
    name: 'hare_inbox',
    method: 'inbox',
    description: '列出发给你这个会话的消息、以及你发出的消息收到的回复。读取即标记已读；还没粘贴进来的消息被你在这里读走后就不会再粘贴。',
    inputSchema: {
      unread: z.boolean().optional().describe('默认 true：只看未读'),
      limit: z.number().int().min(1).max(P.LIMITS.inbox.max).optional(),
    },
  },
  {
    name: 'hare_reply',
    method: 'reply',
    description: '回复一条发给你的消息（消息里 <hare-message id="…"> 的 id）。回复直接进对方的收件箱，对方的 hare_wait 会拿到它。',
    inputSchema: {
      id: z.string().describe('要回复的消息 id'),
      text: z.string().min(1).max(P.MAX_TEXT),
    },
  },
  {
    name: 'hare_ask',
    method: 'ask',
    description: '向人（你的会话主人）提一个问题，可以给 2–6 个选项。Dashboard 与手机上显示成按钮，菜单栏状态灯变「等你回答」；'
      + '人点了选项或写了一句话后，回答会作为一条 <hare-message question="q_…"> 粘回你这个会话 —— 问完可以直接结束这一轮等回答，不用轮询。'
      + `timeout>0 时最多挂着等 ${P.LIMITS.askMcp.max} 秒，期间答了就直接返回 answer。`,
    inputSchema: {
      question: z.string().min(1).max(P.ASK.maxQuestion),
      options: z.array(z.string().min(1).max(P.ASK.maxOption)).min(2).max(P.ASK.maxOptions).optional()
        .describe('可选的选项；人也可以不选、自己写一句'),
      timeout: z.number().int().min(0).max(P.LIMITS.askMcp.max).optional().describe('秒，默认 0（不等）'),
    },
    timeout: (args) => P.clampInt(args.timeout, P.LIMITS.askMcp, 'timeout'),
  },
  {
    name: 'hare_annotation',
    method: 'annotation',
    description: '按开发机与文档绝对路径操作批注。list 列未解决的线程；read / reply / resolve 需要 thread，reply 还需要 text。',
    inputSchema: {
      action: z.enum(['list', 'read', 'reply', 'resolve']),
      machine: z.string().min(1),
      path: z.string().min(1),
      thread: z.string().optional(),
      text: z.string().optional(),
    },
  },
  // ── 任务看板 ──
  {
    name: 'hare_task_worker',
    method: 'task_worker',
    description: `${BOARD} 设置当前会话是否接受自动指派。on=true 接活，on=false 停止接活。`,
    inputSchema: { on: z.boolean() },
  },
  {
    name: 'hare_task_list',
    method: 'task_list',
    description: `${BOARD} 列出你的主人看板上的任务（默认未结束的），按优先级排序。`,
    inputSchema: {
      status: z.array(z.enum(P.TASK_STATUSES)).optional(),
      mine: z.boolean().optional().describe('只看认领者是你这个会话的'),
      query: z.string().optional().describe('任务号 / 标题 / 正文子串'),
      includeDone: z.boolean().optional().describe('含已完成 / 已取消'),
    },
    readOnly: true,
  },
  {
    name: 'hare_task_get',
    method: 'task_get',
    description: `${BOARD} 取一个任务的全文与最近 50 条事件（进展、汇报、review 意见）。`,
    inputSchema: { id: TASK_ID },
    readOnly: true,
  },
  {
    name: 'hare_task_create',
    method: 'task_create',
    description: `${BOARD} 建任务。给了 assignTo 就立即派活：任务以一条 <hare-message task=… kind="assign"> 消息粘进对方会话；`
      + 'assignTo=auto 在依赖满足后派给空闲接活会话，或按主人的配额启动 worker。',
    inputSchema: {
      ...TASK_INPUT,
      parentId: TASK_ID.optional(),
    },
  },
  {
    name: 'hare_task_fanout',
    method: 'task_fanout',
    description: `${BOARD} 用 title 新建协调任务，或给已有 parentId 一次创建并派发子任务。以返回的 tasks[].id 调用 hare_wait。`,
    inputSchema: {
      parentId: TASK_ID.optional(), title: z.string().optional(),
      children: z.array(z.object({ ...TASK_INPUT, key: z.string().min(1) })).min(1),
    },
  },
  {
    name: 'hare_spawn',
    method: 'spawn',
    description: '为待办任务分配空闲 worker，或按主人的配额新起会话。name 必填，只用于新会话；复用空闲 worker 时保留原名。'
      + '用主人一眼看得懂的几个字说明这个 worker 做什么，例如“登录页修复”，不要用编号或随机串。',
    inputSchema: { taskId: TASK_ID, name: z.string({ error: 'bad_request: 请提供 worker 会话名 name，例如“登录页修复”' }).describe('新会话的用途名称') },
  },
  {
    name: 'hare_task_claim',
    method: 'task_claim',
    description: `${BOARD} 认领一个 todo 任务（并发认领时只有一个成功，另一个拿到 conflict 与赢家）；next=true 时挑一个最合适的 todo 认领，`
      + '没有就返回 task: null。你已经有进行中的任务时默认拒绝（busy），allowMultiple 放开。',
    inputSchema: {
      id: TASK_ID.optional(),
      next: z.boolean().optional(),
      query: z.string().optional().describe('next 时只挑匹配的'),
      allowMultiple: z.boolean().optional(),
    },
  },
  {
    name: 'hare_task_update',
    method: 'task_update',
    description: `${BOARD} 更新任务：记进展（note）、完成（status=done + result）、提交 review（status=in_review，可给 reviewer）、`
      + '放回（status=todo）、取消（status=canceled）、交接（handoffTo）。不合法的迁移返回 bad_transition。',
    inputSchema: {
      id: TASK_ID,
      status: z.enum(P.TASK_STATUSES).optional(),
      parentId: TASK_ID.nullable().optional(),
      blockedBy: z.array(TASK_ID).optional(),
      note: z.string().max(P.MAX_TEXT).optional(),
      result: z.string().max(P.MAX_TEXT).optional().describe('结论'),
      reviewer: REVIEWER,
      handoffTo: REF.optional().describe('交接给这个会话（它会收到 kind="handoff" 的派活消息）'),
      ifVersion: z.number().int().optional().describe('只在任务还是这个版本时才改，否则 conflict'),
    },
  },
  {
    name: 'hare_task_review',
    method: 'task_review',
    description: `${BOARD} 作为任务的 reviewer 给结论：approve 通过（→ done），changes 打回（→ in_progress，意见以 kind="changes" 消息发给认领者）。`
      + '认领者不能审自己。',
    inputSchema: {
      id: TASK_ID,
      verdict: z.enum(P.VERDICTS),
      note: z.string().max(P.MAX_TEXT).optional().describe('说明 / 修改意见'),
    },
  },
  {
    name: 'hare_suggest_target',
    method: 'suggest_target',
    description: '推荐目标机器（按 CPU / 内存 / GPU 余量、在跑的 agent 会话数打分，每项理由写在 reasons，不满足硬条件的写在 blockers 并排在最后）。'
      + 'purpose=migrate 还返回持续过载时的会话迁移建议 rebalanceSuggestions。给了 taskId 时改为推荐接这个任务的会话与机器。',
    inputSchema: {
      purpose: z.enum(P.PURPOSES).optional().describe('默认 new_session'),
      requirements: REQUIREMENTS,
      taskId: TASK_ID.optional(),
    },
    readOnly: true,
    route: (args) => (args.taskId ? { method: 'task_suggest', params: { id: args.taskId } } : null),
  },
  // ── 对话迁移（docs/agent-tasks.md 第 5 节）──
  {
    name: 'hare_migrate',
    method: 'migrate',
    description: '把你的主人自己的一个空闲 agent 会话（claude / codex / opencode）的对话迁到另一台机器接着跑：'
      + '代码的未推送提交 / 未提交改动 / 未跟踪文件带过去，在目标机新开 worktree 还原；凭据与被 .gitignore 忽略的文件不带；'
      + '源对话文件归档、源会话关掉。主人须先在设置启用 agent 迁移。不能迁你自己所在的会话。先 action=plan 拿计划（要传的文件、目标目录、blockers），'
      + '把计划告诉人、得到同意后再 action=confirm；action=status 看进度（给 id 时等状态变化，最多 45 秒）。',
    inputSchema: {
      action: z.enum(['plan', 'confirm', 'status', 'cancel', 'retry']),
      session: z.string().optional().describe('plan 时：要迁的会话，「机器/会话」或本机会话名'),
      to: z.string().optional().describe('plan 时：目标机器；不给用推荐第一的那台'),
      id: z.string().optional().describe('confirm / status / cancel / retry 时：迁移 id（mg-…）'),
    },
    timeout: () => P.LIMITS.waitMcp.def,
    route: (args) => ({
      method: 'migrate',
      params: args.action === 'status'
        ? (args.id ? { action: 'wait', id: args.id } : { action: 'list' })
        : { action: args.action, session: args.session, to: args.to, id: args.id },
    }),
  },
];

function toolResult(payload, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
    ...(isError ? { isError: true } : {}),
  };
}

/** @param {{ socketPath?: string }} opts 不给就用 getMessagingSocketPath() 算出来的本机 socket */
function createServer({ socketPath } = {}) {
  const server = new McpServer({ name: 'hare', version: require('../../package.json').version }, { instructions: INSTRUCTIONS });
  for (const tool of TOOLS) {
    server.registerTool(tool.name, {
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: tool.readOnly ? { readOnlyHint: true } : undefined,
    }, async (args, extra) => {
      const routed = tool.route?.(args);
      const method = routed ? routed.method : tool.method;
      const params = routed ? routed.params : { ...args };
      let timeoutMs;
      if (tool.timeout) {
        params.timeout = tool.timeout(args);
        timeoutMs = (params.timeout + 15) * 1000;
      }
      if (tool.method === 'send' && args.wait) timeoutMs = (args.wait + 15) * 1000;
      try {
        return toolResult(await request(method, params, { signal: extra.signal, timeoutMs, socketPath }));
      } catch (e) {
        const err = e instanceof P.MessagingError ? e : new P.MessagingError('internal', e.message);
        return toolResult({ error: err.toJSON() }, true);
      }
    });
  }
  return server;
}

async function main() {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}

module.exports = { createServer, main, TOOLS, INSTRUCTIONS };

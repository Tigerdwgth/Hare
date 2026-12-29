// lib/messaging/mcp-server.js
// stdio MCP 服务：项目、会话消息、展示、迁移和文档批注。
// 用官方 @modelcontextprotocol/sdk（McpServer + StdioServerTransport）。
// 与命令行入口一样只做「参数 → 本机 socket → JSON」，判定全在 daemon 和 relay。
//
// Re-resolve the local zmx identity on every call so renames take effect.
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { z } = require('zod');
const { request } = require('./client');
const P = require('./protocol');

const REF = z.string().describe('会话地址，格式「机器/会话」，例如 workbox/api-server（hare_list_sessions 返回的 ref）');

// Claude Code、Codex、OpenCode 都会在会话开始时把这段话交给模型。Codex 的文档建议前 512 个字符就能单独看懂，所以全部写在 512 以内。
const INSTRUCTIONS = 'Hare 把多台机器上的会话放在同一个面板里，按项目分组。开始做项目里的事之前，先调用 hare_project：'
  + '它返回你所在的项目、项目文档、待办和谁在做什么；project 为 null 或者调用报错，就照常做，不用重试。'
  + '项目文档在你这台机器上（here 为 true）、里面又有「现状」一节时，做完一步就更新这一节：改之前重新读一遍，只改写你自己那件事的几行（做到哪了、接下来做什么、卡在哪），别的会话写的原样留着，也不要动别的部分。';

const TOOLS = [
  {
    name: 'hare_project',
    method: 'project',
    description: '动手做事之前先调用一次，要做成什么样、已经定下什么，多半写在里面。返回你所在的项目：项目文档（在哪台机器的哪个路径，Markdown 和飞书文档带正文，最多 8000 字；飞书的 @人 和图片不在正文里）、待办、项目里有哪些会话在做什么、项目目录。'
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
    description: `给 1–${P.MAX_TARGETS} 个会话发消息（多个即小广播）。目标 agent 空闲时消息才被粘贴进它的终端；`
      + '对方忙、等权限确认或有人在打字时排队。普通 shell 会话永远不会被粘贴（返回 undeliverable）。'
      + '返回每条消息的 id 与状态。对方的回复会作为一条 <hare-message reply-to="…"> 粘回你这个会话，发完可以直接结束这一轮，不用轮询。',
    inputSchema: {
      to: z.array(z.string()).min(1).max(P.MAX_TARGETS).describe('会话地址，格式「机器/会话」（hare_list_sessions 返回的 ref）'),
      text: z.string().min(1).max(P.MAX_TEXT).describe(`正文，≤ ${P.MAX_TEXT} 字`),
      expectReply: z.boolean().optional().describe('默认 true；false 时对方本轮回答不会自动回给你'),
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
    name: 'hare_reply',
    method: 'reply',
    description: '回复一条发给你的消息（消息里 <hare-message id="…"> 的 id）。回复会粘回对方的会话。',
    inputSchema: {
      id: z.string().describe('要回复的消息 id'),
      text: z.string().min(1).max(P.MAX_TEXT),
    },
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
  // ── 新开会话 ──
  {
    name: 'hare_spawn',
    method: 'spawn',
    description: '新开一个会话，把一件事交给它做。它归在你的项目里，默认和你在同一台机器、同一个目录、用主人设置的默认 agent。'
      + 'name 用主人一眼看得懂的几个字说明这个会话做什么，例如「登录页修复」，不要用编号或随机串。'
      + '它的 agent 一启动就拿到 text，作为你发的消息：它看不到你的上下文，目标、位置、做到什么算完都要写清楚。它的回答会粘回你这个会话。返回它的地址 ref，可以用 hare_read_output 看进展。',
    inputSchema: {
      name: z.string({ error: 'bad_request: 请提供会话名 name，例如「登录页修复」' }).describe('会话的用途名称'),
      text: z.string().min(1).max(P.MAX_TEXT).describe('要做的事'),
      machine: z.string().optional().describe('开在哪台机器上，默认你这台'),
      agent: z.enum(P.SPAWN_AGENTS).optional(),
      cwd: z.string().optional().describe('工作目录（绝对路径）'),
    },
  },
  // ── 对话迁移（docs/machine-load-and-migration.md 第 5 节）──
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
